import type { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { AppError } from '../lib/errors.ts';
import { one, run } from '../db/database.ts';
import type { Services } from '../lib/context.ts';
import { sha256, nowIso } from '../lib/crypto.ts';
import { isPlatformRole } from './roles.ts';

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{8,64}$/;

/** Assigns a request ID (accepting a well-formed inbound one for correlation). */
export function requestContext(req: Request, res: Response, next: NextFunction) {
  const inbound = req.get('x-request-id');
  const requestId = inbound && REQUEST_ID_RE.test(inbound) ? inbound : randomUUID();
  req.ctx = { requestId, ip: req.ip ?? 'unknown', user: null, sessionId: null, csrfToken: null, authVia: null };
  res.set('X-Request-Id', requestId);
  next();
}

export const SESSION_COOKIE = 'ads_session';

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    try {
      out[k] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      /* ignore malformed cookie */
    }
  }
  return out;
}

/** Resolves the session from the HttpOnly cookie or a bearer token. Never throws for missing auth. */
export function loadSession({ db }: Services) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const auth = req.get('authorization');
    let token: string | undefined;
    let via: 'cookie' | 'bearer' | null = null;
    if (auth?.startsWith('Bearer ')) {
      token = auth.slice(7).trim();
      via = 'bearer';
    } else {
      token = parseCookies(req.get('cookie'))[SESSION_COOKIE];
      via = token ? 'cookie' : null;
    }
    if (!token) return next();
    const row = one<Record<string, string | null>>(
      db,
      `SELECT s.id AS sid, s.csrf_token, s.expires_at, s.revoked_at, u.id, u.email, u.display_name, u.platform_role, u.status
       FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`,
      sha256(token),
    );
    if (!row || row.revoked_at || String(row.expires_at) <= nowIso() || row.status !== 'active') return next();
    req.ctx.user = {
      id: String(row.id),
      email: String(row.email),
      displayName: String(row.display_name),
      platformRole: isPlatformRole(row.platform_role) ? row.platform_role : null,
    };
    req.ctx.sessionId = String(row.sid);
    req.ctx.csrfToken = String(row.csrf_token);
    req.ctx.authVia = via;
    run(db, 'UPDATE sessions SET last_seen_at = ? WHERE id = ?', nowIso(), row.sid);
    next();
  };
}

/** Rejects state-changing browser requests from origins that are not allow-listed. */
export function originGuard({ config }: Services) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const origin = req.get('origin');
    if (origin && !config.allowedOrigins.includes(origin)) {
      return next(new AppError(403, 'ORIGIN_REJECTED', 'Origin not allowed'));
    }
    next();
  };
}

/** Fixed-window in-memory limiter. Per-process only — see COST_AND_DEPENDENCY_REGISTER (Redis/Valkey). */
export function rateLimiter(limitPerMinute: number, bucket: string) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    const key = `${bucket}:${req.ctx.ip}`;
    let h = hits.get(key);
    if (!h || h.resetAt <= now) {
      h = { count: 0, resetAt: now + 60_000 };
      hits.set(key, h);
      if (hits.size > 10_000) for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    }
    h.count++;
    res.set('RateLimit-Limit', String(limitPerMinute));
    res.set('RateLimit-Remaining', String(Math.max(0, limitPerMinute - h.count)));
    if (h.count > limitPerMinute) {
      res.set('Retry-After', String(Math.ceil((h.resetAt - now) / 1000)));
      return next(new AppError(429, 'RATE_LIMITED', 'Too many requests; retry later'));
    }
    next();
  };
}

/** Persists one metadata row per request for admin troubleshooting. Bodies are never stored. */
export function requestLog({ db, log }: Services) {
  return (req: Request, res: Response, next: NextFunction) => {
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
      const routePath = (res.locals.route as string | undefined) ?? '(unmatched)';
      const errorCode = (res.locals.errorCode as string | undefined) ?? null;
      try {
        run(
          db,
          'INSERT INTO request_log (request_id, occurred_at, method, route, path, status, duration_ms, user_id, error_code, ip) VALUES (?,?,?,?,?,?,?,?,?,?)',
          req.ctx.requestId, nowIso(), req.method, routePath, req.path, res.statusCode, Math.round(durationMs * 100) / 100,
          req.ctx.user?.id ?? null, errorCode, req.ctx.ip,
        );
      } catch (err) {
        log.error('request_log_write_failed', { requestId: req.ctx.requestId, err: String(err) });
      }
      log.info('request', {
        requestId: req.ctx.requestId, method: req.method, route: routePath, status: res.statusCode,
        durationMs: Math.round(durationMs), userId: req.ctx.user?.id, errorCode,
      });
    });
    next();
  };
}

/** Consistent error envelope: { error: { code, message, requestId, details? } }. */
export function errorHandler({ log }: Services) {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  return (err: unknown, req: Request, res: Response, _next: NextFunction) => {
    let e: AppError;
    if (err instanceof AppError) e = err;
    else if (isBodyParserError(err)) {
      e = err.type === 'entity.too.large'
        ? new AppError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large')
        : new AppError(400, 'VALIDATION_FAILED', 'Malformed JSON body');
    } else {
      log.error('unhandled_error', { requestId: req.ctx?.requestId, err: err instanceof Error ? err.stack : String(err) });
      e = new AppError(500, 'INTERNAL', 'Internal server error');
    }
    res.locals.errorCode = e.code;
    res.status(e.status).json({
      error: { code: e.code, message: e.message, requestId: req.ctx?.requestId, ...(e.details !== undefined ? { details: e.details } : {}) },
    });
  };
}

function isBodyParserError(err: unknown): err is { type: string } {
  return typeof err === 'object' && err !== null && 'type' in err && typeof (err as { type: unknown }).type === 'string';
}
