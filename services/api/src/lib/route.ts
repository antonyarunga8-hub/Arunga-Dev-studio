import type { Request, Response, Router } from 'express';
import { z } from 'zod';
import { AppError } from './errors.ts';
import type { Store } from '../store/types.ts';
import { sha256, nowIso } from './crypto.ts';
import type { Logger } from './logger.ts';

/** 'platform': any platform role. 'platform_admin': administrators only. */
export type AuthMode = 'public' | 'session' | 'platform' | 'platform_admin';

export interface RouteDef<B extends z.ZodType, Q extends z.ZodType> {
  method: 'get' | 'post' | 'patch' | 'delete';
  path: string;
  summary: string;
  tag: string;
  auth: AuthMode;
  /** Documented permission (enforced inside the handler against the resource). */
  permission?: string;
  body?: B;
  query?: Q;
  /** Accepts an Idempotency-Key header and replays the first response. */
  idempotent?: boolean;
  /** Top-level response fields (one-time secrets) left out of the stored replay. */
  idempotentOmit?: string[];
  /** Audit actions this route can emit. */
  audit?: string[];
  rateLimit?: 'auth' | 'general';
  responses?: Record<number, string>;
  handler: (req: Request, res: Response, input: { body: z.infer<B>; query: z.infer<Q> }) => unknown;
}

export interface RegisteredRoute {
  method: string;
  path: string;
  summary: string;
  tag: string;
  auth: AuthMode;
  permission?: string;
  body?: z.ZodType;
  query?: z.ZodType;
  idempotent?: boolean;
  audit?: string[];
  rateLimit?: string;
  responses?: Record<number, string>;
}

export const REGISTRY: RegisteredRoute[] = [];

const UNSAFE = new Set(['post', 'patch', 'put', 'delete']);

export function zodIssues(err: z.ZodError) {
  return err.issues.map((i) => ({ path: i.path.join('.'), message: i.message, code: i.code }));
}

export function route<B extends z.ZodType = z.ZodUnknown, Q extends z.ZodType = z.ZodUnknown>(
  router: Router,
  prefix: string,
  store: Store,
  def: RouteDef<B, Q>,
): void {
  const fullPath = prefix + def.path;
  if (!REGISTRY.some((r) => r.method === def.method && r.path === fullPath)) {
    REGISTRY.push({ ...def, path: fullPath, handler: undefined } as RegisteredRoute);
  }

  router[def.method](fullPath, async (req: Request, res: Response) => {
    res.locals.route = fullPath;
    const ctx = req.ctx;
    if (def.auth !== 'public' && !ctx.user) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required');
    if (def.auth === 'platform' && !ctx.user?.platformRole) throw new AppError(403, 'FORBIDDEN', 'Platform role required');
    if (def.auth === 'platform_admin' && ctx.user?.platformRole !== 'platform_admin') throw new AppError(403, 'FORBIDDEN', 'Platform administrator role required');
    if (def.auth !== 'public' && UNSAFE.has(def.method) && ctx.authVia === 'cookie') {
      const sent = req.get('x-csrf-token');
      if (!sent || sent !== ctx.csrfToken) throw new AppError(403, 'CSRF_FAILED', 'Missing or invalid CSRF token');
    }

    let body: unknown = undefined;
    if (def.body) {
      const parsed = def.body.safeParse(req.body ?? {});
      if (!parsed.success) throw new AppError(422, 'VALIDATION_FAILED', 'Request body is invalid', zodIssues(parsed.error));
      body = parsed.data;
    }
    let query: unknown = undefined;
    if (def.query) {
      const parsed = def.query.safeParse(req.query ?? {});
      if (!parsed.success) throw new AppError(422, 'VALIDATION_FAILED', 'Query parameters are invalid', zodIssues(parsed.error));
      query = parsed.data;
    }

    const input = { body: body as z.infer<B>, query: query as z.infer<Q> };
    const idemKey = def.idempotent ? req.get('idempotency-key') : undefined;
    if (idemKey && ctx.user) await runOnce(store, req, res, idemKey, sha256(JSON.stringify(body ?? null)), def.idempotentOmit ?? [], () => def.handler(req, res, input));
    else await def.handler(req, res, input);
  });
}

/** A request still marked in progress after this long was cut off by a stopped process. */
const ABANDONED_AFTER_MS = 5 * 60_000;

/**
 * Runs a handler at most once per Idempotency-Key. The key is claimed before the
 * work starts, so an overlapping retry cannot repeat it, and is given back if the
 * request is refused.
 */
async function runOnce(store: Store, req: Request, res: Response, key: string, requestHash: string, omit: string[], handler: () => unknown): Promise<void> {
  if (key.length > 128) throw new AppError(422, 'VALIDATION_FAILED', 'Idempotency-Key too long');
  const claim = {
    user_id: req.ctx.user!.id, idem_key: key, method: req.method, path: req.path, request_hash: requestHash,
    status: 0, response_json: '', created_at: nowIso(),
  };
  const prior = await store.reserveIdempotency(claim, new Date(Date.now() - ABANDONED_AFTER_MS).toISOString());
  if (prior) {
    if (prior.request_hash !== requestHash || prior.method !== req.method || prior.path !== req.path) {
      throw new AppError(422, 'IDEMPOTENCY_MISMATCH', 'Idempotency-Key was already used with a different request');
    }
    if (Number(prior.status) === 0) {
      res.set('Retry-After', '1');
      throw new AppError(409, 'CONFLICT', 'The first request with this Idempotency-Key is still running; retry shortly');
    }
    res.set('Idempotent-Replayed', 'true');
    res.status(Number(prior.status)).json(JSON.parse(prior.response_json));
    return;
  }

  // Hold the response back until its replay record is stored.
  const send = res.json.bind(res);
  let payload: unknown;
  res.json = (value: unknown) => { payload = value; return res; };
  const logFailure = (err: unknown) => (req.app.locals.log as Logger).error('idempotency_write_failed', { requestId: req.ctx.requestId, err: String(err) });
  try {
    await handler();
  } catch (err) {
    res.json = send; // the error handler answers
    await store.releaseIdempotency(claim).catch(logFailure);
    throw err;
  }
  res.json = send;
  const storable = payload && typeof payload === 'object' ? Object.fromEntries(Object.entries(payload).filter(([k]) => !omit.includes(k))) : payload;
  // The work is done, so a failure here must not turn the answer into an error.
  await store.finishIdempotency(claim, res.statusCode, JSON.stringify(storable)).catch(logFailure);
  send(payload);
}
