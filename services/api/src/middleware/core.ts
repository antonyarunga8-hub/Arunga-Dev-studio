import type { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { AppError, notFound } from '../lib/errors.ts';
import { isDatabaseUnavailable } from '../store/index.ts';
import { CallerChangedError } from '../store/types.ts';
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

const isApi = (req: Request) => /^\/api(\/|$)/i.test(req.path);

/** Resolves the session from the HttpOnly cookie or a bearer token. Never throws for missing auth. */
export function loadSession({ store }: Services) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    // The web app and health checks must be served even when the database is unreachable.
    if (!isApi(req) || req.path.startsWith('/api/v1/health/')) return next();
    try {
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
    const found = await store.findSessionByTokenHash(sha256(token));
    if (!found) return next();
    const { session, user } = found;
    if (session.revoked_at || session.expires_at <= nowIso() || user.status !== 'active') return next();
    req.ctx.user = {
      id: user.id,
      email: user.email,
      displayName: user.display_name,
      platformRole: isPlatformRole(user.platform_role) ? user.platform_role : null,
    };
    req.ctx.sessionId = session.id;
    req.ctx.csrfToken = session.csrf_token;
    req.ctx.authVia = via;
    await store.touchSession(session.id, nowIso());
    next();
    } catch (err) {
      next(err);
    }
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
      // One request-log entry per client and minute shows the refusals; the rest add nothing.
      if (h.count > limitPerMinute + 1) res.locals.skipRequestLog = true;
      res.set('Retry-After', String(Math.ceil((h.resetAt - now) / 1000)));
      return next(new AppError(429, 'RATE_LIMITED', 'Too many requests; retry later'));
    }
    next();
  };
}

const LOGGED_PATH_LENGTH = 300;
const LOGGED_IP_LENGTH = 64;

/**
 * Persists metadata of API requests for admin troubleshooting. Bodies are never stored.
 * Anyone can send requests, so what is saved is bounded: short fields, one entry per
 * minute for a rate-limited client, and a maximum per minute for all clients together.
 * So that nobody can keep the others out of the log, one client (an account, or an
 * address without one) gets a tenth of that maximum, and requests without an account
 * get half of it, except those that failed on the server. The console log still has every request.
 */
export function requestLog({ store, log, config }: Services) {
  const max = config.requestLogPerMinute;
  const maxPerClient = Math.max(1, Math.floor(max / 10));
  const maxAnonymous = Math.ceil(max / 2);
  let saved = 0;
  let savedAnonymous = 0;
  let reported = false;
  let resetAt = 0;
  const savedByClient = new Map<string, number>(); // no larger than `max`: only saved entries count
  const withinLimit = (req: Request, status: number) => {
    const now = Date.now();
    if (resetAt <= now) {
      saved = 0;
      savedAnonymous = 0;
      reported = false;
      savedByClient.clear();
      resetAt = now + 60_000;
    }
    const userId = req.ctx.user?.id;
    const client = userId ? `user:${userId}` : `ip:${req.ctx.ip}`;
    const byClient = savedByClient.get(client) ?? 0;
    if (saved >= max || byClient >= maxPerClient || (!userId && status < 500 && savedAnonymous >= maxAnonymous)) {
      if (!reported) log.error('request_log_limited', { perMinute: max, perClient: maxPerClient });
      reported = true;
      return false;
    }
    saved++;
    if (!userId) savedAnonymous++;
    savedByClient.set(client, byClient + 1);
    return true;
  };
  return (req: Request, res: Response, next: NextFunction) => {
    const start = process.hrtime.bigint();
    const api = isApi(req);
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
      const routePath = (res.locals.route as string | undefined) ?? '(unmatched)';
      const errorCode = (res.locals.errorCode as string | undefined) ?? null;
      if (api && !res.locals.skipRequestLog && withinLimit(req, res.statusCode)) store.insertRequestLog({
        request_id: req.ctx.requestId, occurred_at: nowIso(), method: req.method, route: routePath, path: req.path.slice(0, LOGGED_PATH_LENGTH),
        status: res.statusCode, duration_ms: Math.round(durationMs * 100) / 100,
        user_id: req.ctx.user?.id ?? null, error_code: errorCode, ip: req.ctx.ip.slice(0, LOGGED_IP_LENGTH),
      }).catch((err) => log.error('request_log_write_failed', { requestId: req.ctx.requestId, err: String(err) }));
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
    else if (err instanceof CallerChangedError) e = err.lostAccess ? notFound() : new AppError(409, 'VERSION_CONFLICT', 'Your role was changed; reload and retry');
    else if (isBodyParserError(err)) {
      e = err.type === 'entity.too.large'
        ? new AppError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large')
        : new AppError(400, 'VALIDATION_FAILED', 'Malformed JSON body');
    } else {
      log.error('unhandled_error', { requestId: req.ctx?.requestId, err: err instanceof Error ? err.stack : String(err) });
      if (isDatabaseUnavailable(err)) {
        res.set('Retry-After', '5');
        e = new AppError(503, 'UNAVAILABLE', 'The service is temporarily unavailable; try again shortly');
      } else e = new AppError(500, 'INTERNAL', 'Internal server error');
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
