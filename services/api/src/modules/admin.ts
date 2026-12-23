// Platform administration (blueprint §22). Read-only, platform-role gated.
// Shows only metadata already stored without secrets or request bodies.
import { Router } from 'express';
import { z } from 'zod';
import { all, one } from '../db/database.ts';
import type { Services } from '../lib/context.ts';
import { nowIso } from '../lib/crypto.ts';
import { route } from '../lib/route.ts';
import { auditRowToJson } from './audit.ts';

const STARTED_AT = new Date().toISOString();

export function adminRouter(s: Services): Router {
  const r = Router();
  const P = '/api/v1';
  const db = s.db;

  route(r, P, db, {
    method: 'get', path: '/health/live', tag: 'Health', auth: 'public',
    summary: 'Liveness: the process is running',
    handler: (_req, res) => { res.json({ status: 'ok' }); },
  });

  route(r, P, db, {
    method: 'get', path: '/health/ready', tag: 'Health', auth: 'public',
    summary: 'Readiness: database reachable and migrated',
    handler: (_req, res) => {
      try {
        const m = one<{ v: number }>(db, 'SELECT MAX(id) AS v FROM schema_migrations');
        res.json({ status: 'ready', checks: { database: 'ok', schemaVersion: Number(m?.v ?? 0) } });
      } catch {
        res.status(503).json({ status: 'not_ready', checks: { database: 'failed' } });
      }
    },
  });

  route(r, P, db, {
    method: 'get', path: '/admin/health', tag: 'Admin', auth: 'platform',
    summary: 'Operational overview computed from live data',
    handler: (_req, res) => {
      const since = new Date(Date.now() - 3_600_000).toISOString();
      const count = (sql: string, ...p: unknown[]) => Number(one<{ c: number }>(db, sql, ...p)!.c);
      res.json({
        generatedAt: nowIso(),
        processStartedAt: STARTED_AT,
        uptimeSeconds: Math.round(process.uptime()),
        memoryRssMb: Math.round(process.memoryUsage().rss / 1048576),
        totals: {
          users: count('SELECT COUNT(*) AS c FROM users'),
          organizations: count('SELECT COUNT(*) AS c FROM organizations'),
          projects: count('SELECT COUNT(*) AS c FROM projects'),
          activeSessions: count('SELECT COUNT(*) AS c FROM sessions WHERE revoked_at IS NULL AND expires_at > ?', nowIso()),
        },
        lastHour: {
          requests: count('SELECT COUNT(*) AS c FROM request_log WHERE occurred_at > ?', since),
          serverErrors: count('SELECT COUNT(*) AS c FROM request_log WHERE occurred_at > ? AND status >= 500', since),
          clientErrors: count('SELECT COUNT(*) AS c FROM request_log WHERE occurred_at > ? AND status BETWEEN 400 AND 499', since),
          authFailures: count("SELECT COUNT(*) AS c FROM audit_events WHERE occurred_at > ? AND action = 'auth.login' AND outcome = 'failure'", since),
          permissionDenials: count("SELECT COUNT(*) AS c FROM audit_events WHERE occurred_at > ? AND outcome = 'denied'", since),
          rateLimited: count("SELECT COUNT(*) AS c FROM request_log WHERE occurred_at > ? AND error_code = 'RATE_LIMITED'", since),
          p95LatencyMs: p95(all<{ d: number }>(db, 'SELECT duration_ms AS d FROM request_log WHERE occurred_at > ? ORDER BY duration_ms', since).map((x) => Number(x.d))),
        },
        // Subsystems that do not exist yet are reported honestly rather than shown as healthy.
        subsystems: {
          api: 'operational',
          database: 'operational',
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
    summary: 'Search the request log (metadata only, no bodies)',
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
    handler: (_req, res, { query }) => {
      const where: string[] = [];
      const params: unknown[] = [];
      if (query.requestId) { where.push('r.request_id = ?'); params.push(query.requestId); }
      if (query.userId) { where.push('r.user_id = ?'); params.push(query.userId); }
      if (query.route) { where.push('r.route LIKE ?'); params.push(`%${query.route}%`); }
      if (query.method) { where.push('r.method = ?'); params.push(query.method); }
      if (query.statusClass) { const b = Number(query.statusClass[0]) * 100; where.push('r.status BETWEEN ? AND ?'); params.push(b, b + 99); }
      if (query.errorCode) { where.push('r.error_code = ?'); params.push(query.errorCode); }
      if (query.from) { where.push('r.occurred_at >= ?'); params.push(query.from); }
      if (query.to) { where.push('r.occurred_at <= ?'); params.push(query.to); }
      const rows = all(
        db,
        `SELECT r.*, u.email AS user_email FROM request_log r LEFT JOIN users u ON u.id = r.user_id
         ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY r.id DESC LIMIT ?`,
        ...params, query.limit,
      );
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
    summary: 'Full lifecycle of one request: log entry plus audit events it produced',
    handler: (req, res) => {
      const rid = String(req.params.requestId);
      const entries = all(db, 'SELECT * FROM request_log WHERE request_id = ? ORDER BY id', rid);
      const events = all(db, 'SELECT e.*, u.email AS actor_email FROM audit_events e LEFT JOIN users u ON u.id = e.actor_user_id WHERE e.request_id = ? ORDER BY e.occurred_at', rid);
      res.json({
        requestId: rid,
        found: entries.length > 0,
        entries: entries.map((x) => ({ occurredAt: x.occurred_at, method: x.method, route: x.route, status: x.status, durationMs: x.duration_ms, userId: x.user_id, errorCode: x.error_code })),
        auditEvents: events.map(auditRowToJson),
        troubleshooting: entries.map((x) => troubleshoot(String(x.error_code ?? ''), Number(x.status))),
      });
    },
  });

  route(r, P, db, {
    method: 'get', path: '/admin/audit', tag: 'Admin', auth: 'platform',
    summary: 'Platform-wide audit search',
    query: z.object({
      action: z.string().max(80).optional(),
      outcome: z.enum(['success', 'denied', 'failure']).optional(),
      orgId: z.uuid().optional(),
      actorUserId: z.uuid().optional(),
      limit: z.coerce.number().int().min(1).max(500).default(100),
    }),
    handler: (_req, res, { query }) => {
      const where: string[] = [];
      const params: unknown[] = [];
      if (query.action) { where.push('e.action = ?'); params.push(query.action); }
      if (query.outcome) { where.push('e.outcome = ?'); params.push(query.outcome); }
      if (query.orgId) { where.push('e.org_id = ?'); params.push(query.orgId); }
      if (query.actorUserId) { where.push('e.actor_user_id = ?'); params.push(query.actorUserId); }
      const rows = all(
        db,
        `SELECT e.*, u.email AS actor_email FROM audit_events e LEFT JOIN users u ON u.id = e.actor_user_id
         ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY e.occurred_at DESC LIMIT ?`,
        ...params, query.limit,
      );
      res.json({ events: rows.map(auditRowToJson) });
    },
  });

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
  INTERNAL: { classification: 'server', retryable: true, steps: ['Search server logs for this requestId', 'Check database readiness (/health/ready)', 'Open an incident if repeated'] },
};

function troubleshoot(code: string, status: number) {
  if (status < 400) return { classification: 'success', retryable: false, steps: [] };
  return { code, ...(GUIDE[code] ?? { classification: 'unknown', retryable: false, steps: ['No guide for this code yet'] }) };
}
