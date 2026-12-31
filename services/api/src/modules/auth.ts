import { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import type { Services } from '../lib/context.ts';
import { AppError, conflict, notFound } from '../lib/errors.ts';
import { DUMMY_HASH_PROMISE, hashPassword, newId, newToken, nowIso, sha256, verifyPassword } from '../lib/crypto.ts';
import { route } from '../lib/route.ts';
import { SESSION_COOKIE } from '../middleware/core.ts';
import { audit, auditRow } from './audit.ts';
import { DuplicateKeyError } from '../store/types.ts';
import type { SessionRow } from '../store/types.ts';

export const DEFAULT_SETTINGS = {
  theme: 'dark' as const,
  reducedMotion: false,
  soundEnabled: false, // off by default (blueprint §24)
  hapticsEnabled: false, // off by default
  quietHours: null as null | { start: string; end: string; timezone: string },
  editorFontSize: 14,
};

const email = z.email().max(254).transform((v) => v.toLowerCase());
const password = z.string().min(12, 'Password must be at least 12 characters').max(256);

export function publicUser(u: object) {
  return publicUserRow(u as Record<string, unknown>);
}
function publicUserRow(u: Record<string, unknown>) {
  return {
    id: u.id,
    email: u.email,
    displayName: u.display_name,
    platformRole: u.platform_role ?? null,
    settings: { ...DEFAULT_SETTINGS, ...JSON.parse(String(u.settings_json ?? '{}')) },
    createdAt: u.created_at,
  };
}

/** Creates a session record (not yet saved) and the function that hands it to the client. */
function newSession(s: Services, req: Request, res: Response, userId: string) {
  const token = newToken();
  const csrfToken = newToken(24);
  const now = new Date();
  const expires = new Date(now.getTime() + s.config.sessionTtlDays * 86_400_000);
  const sessionId = newId();
  const row: SessionRow = {
    id: sessionId, user_id: userId, token_hash: sha256(token), csrf_token: csrfToken,
    user_agent: (req.get('user-agent') ?? '').slice(0, 300), ip: req.ctx.ip,
    created_at: now.toISOString(), last_seen_at: now.toISOString(), expires_at: expires.toISOString(), revoked_at: null,
  };
  const setCookie = () => res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: s.config.env === 'production',
    path: '/',
    expires,
  });
  return { row, setCookie, csrfToken, token, expiresAt: expires.toISOString() };
}

export function authRouter(s: Services): Router {
  const r = Router();
  const P = '/api/v1/auth';

  route(r, P, s.store, {
    method: 'post', path: '/register', tag: 'Auth', auth: 'public', rateLimit: 'auth',
    summary: 'Create an account and start a session',
    body: z.object({ email, password, displayName: z.string().trim().min(1).max(80) }),
    audit: ['auth.register'],
    responses: { 201: 'Account created', 409: 'Email already registered' },
    handler: async (req, res, { body }) => {
      if (await s.store.getUserByEmail(body.email)) throw conflict('An account with this email already exists');
      const passwordHash = await hashPassword(body.password);
      const id = newId();
      const now = nowIso();
      const sess = newSession(s, req, res, id);
      const platformRole = s.config.platformAdminEmails.includes(body.email) ? 'platform_admin' : null;
      try {
        await s.store.insertUser({
          id, email: body.email, display_name: body.displayName, password_hash: passwordHash, platform_role: platformRole,
          settings_json: '{}', status: 'active', created_at: now, updated_at: now,
        }, { session: sess.row, audit: [auditRow(req, { action: 'auth.register', actorUserId: id, targetType: 'user', targetId: id })] });
      } catch (err) {
        if (err instanceof DuplicateKeyError) throw conflict('An account with this email already exists');
        throw err;
      }
      sess.setCookie();
      const user = (await s.store.getUserById(id))!;
      res.status(201).json({ user: publicUser(user), csrfToken: sess.csrfToken, expiresAt: sess.expiresAt });
    },
  });

  route(r, P, s.store, {
    method: 'post', path: '/login', tag: 'Auth', auth: 'public', rateLimit: 'auth',
    summary: 'Sign in with email and password',
    body: z.object({ email, password: z.string().min(1).max(256), client: z.enum(['web', 'mobile', 'desktop']).default('web') }),
    audit: ['auth.login'],
    responses: { 200: 'Signed in', 401: 'Invalid credentials' },
    handler: async (req, res, { body }) => {
      const user = await s.store.getUserByEmail(body.email);
      const ok = user
        ? await verifyPassword(body.password, user.password_hash)
        : (await verifyPassword(body.password, await DUMMY_HASH_PROMISE), false);
      const refuse = async () => {
        await audit(s.store, req, { action: 'auth.login', outcome: 'failure', actorUserId: user?.id ?? null, metadata: { reason: 'invalid_credentials' } });
        return new AppError(401, 'UNAUTHENTICATED', 'Invalid email or password');
      };
      if (!user || !ok || user.status !== 'active') throw await refuse();
      const sess = newSession(s, req, res, user.id);
      const signedIn = await s.store.insertSession(sess.row, user.password_hash, {
        audit: [auditRow(req, { action: 'auth.login', actorUserId: user.id, targetType: 'session', targetId: sess.row.id, metadata: { client: body.client } })],
      });
      if (!signedIn) throw await refuse(); // the password or status changed while it was being checked
      sess.setCookie();
      res.json({
        user: publicUser(user),
        csrfToken: sess.csrfToken,
        expiresAt: sess.expiresAt,
        // Native clients store this in OS secure storage and send it as a Bearer token.
        ...(body.client !== 'web' ? { accessToken: sess.token } : {}),
      });
    },
  });

  route(r, P, s.store, {
    method: 'get', path: '/session', tag: 'Auth', auth: 'session',
    summary: 'Current user and CSRF token',
    handler: async (req, res) => {
      const user = (await s.store.getUserById(req.ctx.user!.id))!;
      res.json({ user: publicUser(user), csrfToken: req.ctx.csrfToken });
    },
  });

  route(r, P, s.store, {
    method: 'post', path: '/logout', tag: 'Auth', auth: 'session',
    summary: 'Revoke the current session', audit: ['auth.logout'],
    handler: async (req, res) => {
      await s.store.revokeSession(req.ctx.sessionId!, nowIso(), { audit: [auditRow(req, { action: 'auth.logout', targetType: 'session', targetId: req.ctx.sessionId })] });
      res.clearCookie(SESSION_COOKIE, { path: '/' });
      res.status(204).end();
    },
  });

  route(r, P, s.store, {
    method: 'get', path: '/sessions', tag: 'Auth', auth: 'session',
    summary: 'List my active sessions (device management)',
    handler: async (req, res) => {
      const rows = await s.store.listActiveSessions(req.ctx.user!.id, nowIso());
      res.json({
        sessions: rows.map((x) => ({
          id: x.id, userAgent: x.user_agent, ip: x.ip, createdAt: x.created_at, lastSeenAt: x.last_seen_at,
          expiresAt: x.expires_at, current: x.id === req.ctx.sessionId,
        })),
      });
    },
  });

  route(r, P, s.store, {
    method: 'delete', path: '/sessions/:sessionId', tag: 'Auth', auth: 'session',
    summary: 'Revoke one of my sessions', audit: ['auth.session.revoke'],
    handler: async (req, res) => {
      const sid = String(req.params.sessionId);
      const row = await s.store.getActiveSessionOfUser(sid, req.ctx.user!.id);
      if (!row) throw notFound('Session');
      await s.store.revokeSession(sid, nowIso(), { audit: [auditRow(req, { action: 'auth.session.revoke', targetType: 'session', targetId: sid })] });
      res.status(204).end();
    },
  });

  route(r, P, s.store, {
    method: 'post', path: '/password', tag: 'Auth', auth: 'session', rateLimit: 'auth',
    summary: 'Change password and revoke all other sessions', audit: ['auth.password.change'],
    body: z.object({ currentPassword: z.string().min(1).max(256), newPassword: password }),
    handler: async (req, res, { body }) => {
      const user = (await s.store.getUserById(req.ctx.user!.id))!;
      const refuse = async () => {
        await audit(s.store, req, { action: 'auth.password.change', outcome: 'failure' });
        return new AppError(401, 'UNAUTHENTICATED', 'Current password is incorrect');
      };
      if (!(await verifyPassword(body.currentPassword, user.password_hash))) throw await refuse();
      const hash = await hashPassword(body.newPassword);
      const changed = await s.store.changePassword(user.id, user.password_hash, hash, req.ctx.sessionId, nowIso(), { audit: [auditRow(req, { action: 'auth.password.change', targetType: 'user', targetId: user.id })] });
      if (!changed) throw await refuse(); // changed by another request meanwhile
      res.status(204).end();
    },
  });

  return r;
}
