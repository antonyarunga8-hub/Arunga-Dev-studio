// Platform administration (blueprint §22), platform-role gated. Shows only
// metadata already stored without secrets or request bodies. Support engineers
// can see health and the request log; audit events and accounts are for
// administrators. Every read of user activity is audited.
import { Router } from 'express';
import { z } from 'zod';
import type { Services } from '../lib/context.ts';
import type { UserRow } from '../store/types.ts';
import { nowIso } from '../lib/crypto.ts';
import { conflict, notFound } from '../lib/errors.ts';
import { route } from '../lib/route.ts';
import { audit, auditRow, auditRowToJson } from './audit.ts';

const STARTED_AT = new Date().toISOString();

export function adminRouter(s: Services): Router {
  const r = Router();
  const P = '/api/v1';
  const db = s.store;

  route(r, P, db, {
    method: 'get', path: '/health/live', tag: 'Health', auth: 'public',
    summary: 'Liveness: the process is running',
    handler: (_req, res) => { res.json({ status: 'ok' }); },
  });

  route(r, P, db, {
    method: 'get', path: '/health/ready', tag: 'Health', auth: 'public',
    summary: 'Readiness: database reachable and migrated',
    handler: async (_req, res) => {
      try {
        const { schemaVersion } = await db.ping();
        res.json({ status: 'ready', checks: { database: 'ok', driver: db.driver, schemaVersion } });
      } catch {
        res.status(503).json({ status: 'not_ready', checks: { database: 'failed', driver: db.driver } });
      }
    },
  });

  route(r, P, db, {
    method: 'get', path: '/admin/health', tag: 'Admin', auth: 'platform',
    summary: 'Operational overview computed from live data',
    handler: async (_req, res) => {
      const since = new Date(Date.now() - 3_600_000).toISOString();
      const [totals, recent, authFailures, permissionDenials] = await Promise.all([
        db.counts(nowIso()),
        db.requestLogDurationsSince(since),
        db.countAudit({ since, action: 'auth.login', outcome: 'failure' }),
        db.countAudit({ since, outcome: 'denied' }),
      ]);
      res.json({
        generatedAt: nowIso(),
        processStartedAt: STARTED_AT,
        uptimeSeconds: Math.round(process.uptime()),
        memoryRssMb: Math.round(process.memoryUsage().rss / 1048576),
        totals,
        lastHour: {
          requests: recent.length,
          serverErrors: recent.filter((x) => Number(x.status) >= 500).length,
          clientErrors: recent.filter((x) => Number(x.status) >= 400 && Number(x.status) <= 499).length,
          authFailures,
          permissionDenials,
          rateLimited: recent.filter((x) => x.error_code === 'RATE_LIMITED').length,
          p95LatencyMs: p95(recent.map((x) => Number(x.duration_ms)).sort((a, b) => a - b)),
        },
        // Subsystems that do not exist yet are reported honestly rather than shown as healthy.
        subsystems: {
          api: 'operational',
          database: 'operational',
          databaseDriver: db.driver,
          aiOrchestrator: 'not_implemented',
          executionBroker: 'not_implemented',
          collaboration: 'not_implemented',
          github: 'not_implemented',
          email: 'not_configured',
          payments: 'disabled',
        },
      });
    },
  });

  route(r, P, db, {
    method: 'get', path: '/admin/requests', tag: 'Admin', auth: 'platform',
    summary: 'Search the request log (metadata only, no bodies)', audit: ['admin.requests.read'],
    query: z.object({
      requestId: z.string().max(64).optional(),
      userId: z.uuid().optional(),
      route: z.string().max(200).optional(),
      method: z.enum(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']).optional(),
      statusClass: z.enum(['2xx', '3xx', '4xx', '5xx']).optional(),
      errorCode: z.string().max(40).optional(),
      from: z.iso.datetime().optional(),
      to: z.iso.datetime().optional(),
      limit: z.coerce.number().int().min(1).max(500).default(100),
    }),
    handler: async (req, res, { query }) => {
      await audit(db, req, { action: 'admin.requests.read', metadata: { filters: query } });
      const b = query.statusClass ? Number(query.statusClass[0]) * 100 : undefined;
      const rows = await db.queryRequestLog({
        requestId: query.requestId, userId: query.userId, routeContains: query.route, method: query.method,
        statusMin: b, statusMax: b !== undefined ? b + 99 : undefined, errorCode: query.errorCode,
        from: query.from, to: query.to, limit: query.limit,
      });
      res.json({
        requests: rows.map((x) => ({
          requestId: x.request_id, occurredAt: x.occurred_at, method: x.method, route: x.route, path: x.path,
          status: x.status, durationMs: x.duration_ms, userId: x.user_id, userEmail: x.user_email, errorCode: x.error_code,
        })),
      });
    },
  });

  route(r, P, db, {
    method: 'get', path: '/admin/requests/:requestId', tag: 'Admin', auth: 'platform',
    summary: 'Full lifecycle of one request: log entry plus, for administrators, the audit events it produced', audit: ['admin.request.read'],
    handler: async (req, res) => {
      const rid = String(req.params.requestId);
      const entries = (await db.queryRequestLog({ requestId: rid, limit: 50 })).reverse();
      const canSeeAudit = req.ctx.user!.platformRole === 'platform_admin';
      const events = canSeeAudit ? await db.queryAudit({ requestId: rid, limit: 500, ascending: true }) : [];
      await audit(db, req, { action: 'admin.request.read', targetType: 'request', targetId: rid.slice(0, 64) });
      res.json({
        requestId: rid,
        found: entries.length > 0,
        entries: entries.map((x) => ({ occurredAt: x.occurred_at, method: x.method, route: x.route, status: x.status, durationMs: x.duration_ms, userId: x.user_id, errorCode: x.error_code })),
        auditEvents: events.map(auditRowToJson),
        auditEventsHidden: !canSeeAudit,
        troubleshooting: entries.map((x) => troubleshoot(String(x.error_code ?? ''), Number(x.status))),
      });
    },
  });

  route(r, P, db, {
    method: 'get', path: '/admin/audit', tag: 'Admin', auth: 'platform_admin',
    summary: 'Platform-wide audit search', audit: ['admin.audit.read'],
    query: z.object({
      action: z.string().max(80).optional(),
      outcome: z.enum(['success', 'denied', 'failure']).optional(),
      orgId: z.uuid().optional(),
      actorUserId: z.uuid().optional(),
      limit: z.coerce.number().int().min(1).max(500).default(100),
    }),
    handler: async (req, res, { query }) => {
      await audit(db, req, { action: 'admin.audit.read', metadata: { filters: query } });
      const rows = await db.queryAudit({ action: query.action, outcome: query.outcome, orgId: query.orgId, actorUserId: query.actorUserId, limit: query.limit });
      res.json({ events: rows.map(auditRowToJson) });
    },
  });

  const accountJson = (u: UserRow) => ({ id: u.id, email: u.email, displayName: u.display_name, status: u.status, platformRole: u.platform_role, createdAt: u.created_at });

  route(r, P, db, {
    // POST, so that the email address does not end up in URLs and access logs.
    method: 'post', path: '/admin/users/lookup', tag: 'Admin', auth: 'platform_admin',
    summary: 'Find an account by its exact email address', audit: ['admin.user.read'],
    body: z.object({ email: z.email().max(254).transform((v) => v.toLowerCase()) }).strict(),
    handler: async (req, res, { body }) => {
      const user = await db.getUserByEmail(body.email);
      await audit(db, req, { action: 'admin.user.read', targetType: 'user', targetId: user?.id ?? null });
      if (!user) throw notFound('Account');
      res.json({ user: accountJson(user) });
    },
  });

  for (const [action, from, to] of [['suspend', 'active', 'suspended'], ['reinstate', 'suspended', 'active']] as const) {
    route(r, P, db, {
      method: 'post', path: `/admin/users/:userId/${action}`, tag: 'Admin', auth: 'platform_admin',
      summary: action === 'suspend' ? 'Suspend an account: blocks sign-in, revokes every session and withdraws the pending invitations it sent' : 'Reinstate a suspended account',
      audit: [`admin.user.${action}`],
      body: z.object({ reason: z.string().trim().min(3).max(500) }).strict(),
      responses: { 200: 'Changed', 409: `The account is not ${from}, is your own, or has a platform role` },
      handler: async (req, res, { body }) => {
        const user = await db.getUserById(String(req.params.userId));
        if (!user) throw notFound('Account');
        if (user.id === req.ctx.user!.id) throw conflict('You cannot change the status of your own account');
        if (user.platform_role) throw conflict('Remove the platform role first (grant-role script)');
        const changed = await db.setUserStatus(user.id, from, to, nowIso(), {
          by: { userId: req.ctx.user!.id, platformRole: 'platform_admin' },
          audit: [auditRow(req, { action: `admin.user.${action}`, targetType: 'user', targetId: user.id, metadata: { reason: body.reason } })],
        });
        if (!changed) throw conflict(`This account is not ${from}`);
        res.json({ user: accountJson((await db.getUserById(user.id))!) });
      },
    });
  }

  return r;
}

function p95(sorted: number[]): number | null {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
}

const GUIDE: Record<string, { classification: string; steps: string[]; retryable: boolean }> = {
  UNAUTHENTICATED: { classification: 'client/auth', retryable: false, steps: ['Confirm the session cookie or bearer token was sent', 'Check whether the session expired or was revoked (Auth > Sessions)', 'Ask the user to sign in again'] },
  CSRF_FAILED: { classification: 'client/security', retryable: true, steps: ['Client must send X-CSRF-Token from GET /auth/session', 'Reload the web app to refresh the token'] },
  ORIGIN_REJECTED: { classification: 'client/security', retryable: false, steps: ['Verify the calling origin is listed in ALLOWED_ORIGINS'] },
  FORBIDDEN: { classification: 'authorization', retryable: false, steps: ['Check the audit event for the missing permission', "Review the user's org and project roles"] },
  NOT_FOUND: { classification: 'client/not_found', retryable: false, steps: ['Resource may not exist or the caller is not a member of its organization'] },
  VALIDATION_FAILED: { classification: 'client/validation', retryable: false, steps: ['Inspect error details returned to the client', 'Compare request against the OpenAPI schema'] },
  VERSION_CONFLICT: { classification: 'concurrency', retryable: true, steps: ['Reload the resource and reapply the change'] },
  RATE_LIMITED: { classification: 'rate_limit', retryable: true, steps: ['Wait for Retry-After', 'Investigate abusive IPs if repeated'] },
  UNAVAILABLE: { classification: 'server/database', retryable: true, steps: ['Check database readiness (/health/ready)', 'Check the database provider status and network access list'] },
  INTERNAL: { classification: 'server', retryable: true, steps: ['Search server logs for this requestId', 'Check database readiness (/health/ready)', 'Open an incident if repeated'] },
};

function troubleshoot(code: string, status: number) {
  if (status < 400) return { classification: 'success', retryable: false, steps: [] };
  return { code, ...(GUIDE[code] ?? { classification: 'unknown', retryable: false, steps: ['No guide for this code yet'] }) };
}
