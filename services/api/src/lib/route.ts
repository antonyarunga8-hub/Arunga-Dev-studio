import type { Request, Response, Router } from 'express';
import { z } from 'zod';
import { AppError } from './errors.ts';
import { one, run } from '../db/database.ts';
import type { Db } from '../db/database.ts';
import { sha256, nowIso } from './crypto.ts';

export type AuthMode = 'public' | 'session' | 'platform';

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
  db: Db,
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

    const idemKey = def.idempotent ? req.get('idempotency-key') : undefined;
    if (idemKey && ctx.user) {
      if (idemKey.length > 128) throw new AppError(422, 'VALIDATION_FAILED', 'Idempotency-Key too long');
      const reqHash = sha256(JSON.stringify(body ?? null));
      const prior = one<{ request_hash: string; status: number; response_json: string; method: string; path: string }>(
        db,
        'SELECT * FROM idempotency_keys WHERE user_id = ? AND idem_key = ?',
        ctx.user.id,
        idemKey,
      );
      if (prior) {
        if (prior.request_hash !== reqHash || prior.method !== req.method || prior.path !== req.path) {
          throw new AppError(422, 'IDEMPOTENCY_MISMATCH', 'Idempotency-Key was already used with a different request');
        }
        res.set('Idempotent-Replayed', 'true');
        res.status(Number(prior.status)).json(JSON.parse(prior.response_json));
        return;
      }
      const origJson = res.json.bind(res);
      res.json = (payload: unknown) => {
        if (res.statusCode < 500) {
          run(
            db,
            'INSERT OR IGNORE INTO idempotency_keys (user_id, idem_key, method, path, request_hash, status, response_json, created_at) VALUES (?,?,?,?,?,?,?,?)',
            ctx.user!.id, idemKey, req.method, req.path, reqHash, res.statusCode, JSON.stringify(payload), nowIso(),
          );
        }
        return origJson(payload);
      };
    }

    await def.handler(req, res, { body: body as z.infer<B>, query: query as z.infer<Q> });
  });
}
