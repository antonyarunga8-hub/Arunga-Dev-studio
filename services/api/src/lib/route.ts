import type { Request, Response, Router } from 'express';
import { z } from 'zod';
import { AppError } from './errors.ts';
import type { Store } from '../store/types.ts';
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
      const prior = await store.getIdempotency(ctx.user.id, idemKey);
      if (prior) {
        if (prior.request_hash !== reqHash || prior.method !== req.method || prior.path !== req.path) {
          throw new AppError(422, 'IDEMPOTENCY_MISMATCH', 'Idempotency-Key was already used with a different request');
        }
        res.set('Idempotent-Replayed', 'true');
        res.status(Number(prior.status)).json(JSON.parse(prior.response_json));
        return;
      }
      const origJson = res.json.bind(res);
      let pendingIdem: Promise<void> | null = null;
      res.on('finish', () => { pendingIdem?.catch(() => { /* replay record is best-effort */ }); });
      const omit = new Set(def.idempotentOmit);
      const storable = (payload: unknown) => (omit.size && payload && typeof payload === 'object'
        ? Object.fromEntries(Object.entries(payload).filter(([k]) => !omit.has(k)))
        : payload);
      res.json = (payload: unknown) => {
        if (res.statusCode < 500) {
          pendingIdem = store.putIdempotency({
            user_id: ctx.user!.id, idem_key: idemKey, method: req.method, path: req.path, request_hash: reqHash,
            status: res.statusCode, response_json: JSON.stringify(storable(payload)), created_at: nowIso(),
          });
        }
        return origJson(payload);
      };
    }

    await def.handler(req, res, { body: body as z.infer<B>, query: query as z.infer<Q> });
  });
}
