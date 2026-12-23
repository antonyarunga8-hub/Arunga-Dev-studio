import { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { all, one, run, tx } from '../db/database.ts';
import type { Services } from '../lib/context.ts';
import { AppError, conflict, notFound } from '../lib/errors.ts';
import { DUMMY_HASH_PROMISE, hashPassword, newId, newToken, nowIso, sha256, verifyPassword } from '../lib/crypto.ts';
import { route } from '../lib/route.ts';
import { SESSION_COOKIE } from '../middleware/core.ts';
import { audit } from './audit.ts';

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

export function publicUser(u: Record<string, unknown>) {
  return {
    id: u.id,
    email: u.email,
    displayName: u.display_name,
    platformRole: u.platform_role ?? null,
    settings: { ...DEFAULT_SETTINGS, ...JSON.parse(String(u.settings_json ?? '{}')) },
    createdAt: u.created_at,
  };
}

function startSession(s: Services, req: Request, res: Response, userId: string) {
  const token = newToken();
  const csrfToken = newToken(24);
  const now = new Date();
  const expires = new Date(now.getTime() + s.config.sessionTtlDays * 86_400_000);
  const sessionId = newId();
  run(
    s.db,
    'INSERT INTO sessions (id, user_id, token_hash, csrf_token, user_agent, ip, created_at, last_seen_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?)',
    sessionId, userId, sha256(token), csrfToken, (req.get('user-agent') ?? '').slice(0, 300), req.ctx.ip,
    now.toISOString(), now.toISOString(), expires.toISOString(),
  );
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: s.config.env === 'production',
    path: '/',
    expires,
  });
  return { sessionId, csrfToken, token, expiresAt: expires.toISOString() };
}

export function authRouter(s: Services): Router {
  const r = Router();
  const P = '/api/v1/auth';

  route(r, P, s.db, {
    method: 'post', path: '/register', tag: 'Auth', auth: 'public', rateLimit: 'auth',
    summary: 'Create an account and start a session',
    body: z.object({ email, password, displayName: z.string().trim().min(1).max(80) }),
    audit: ['auth.register'],
    responses: { 201: 'Account created', 409: 'Email already registered' },
    handler: async (req, res, { body }) => {
      if (one(s.db, 'SELECT id FROM users WHERE email = ?', body.email)) throw conflict('An account with this email already exists');
      const passwordHash = await hashPassword(body.password);
      const id = newId();
      const now = nowIso();
      const platformRole = s.config.platformAdminEmails.includes(body.email) ? 'platform_admin' : null;
      run(
        s.db,
        'INSERT INTO users (id, email, display_name, password_hash, platform_role, settings_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
        id, body.email, body.displayName, passwordHash, platformRole, '{}', now, now,
      );
      const sess = startSession(s, req, res, id);
      audit(s.db, req, { action: 'auth.register', actorUserId: id, targetType: 'user', targetId: id });
      const user = one(s.db, 'SELECT * FROM users WHERE id = ?', id)!;
      res.status(201).json({ user: publicUser(user), csrfToken: sess.csrfToken, expiresAt: sess.expiresAt });
    },
  });

  route(r, P, s.db, {
    method: 'post', path: '/login', tag: 'Auth', auth: 'public', rateLimit: 'auth',
    summary: 'Sign in with email and password',
    body: z.object({ email, password: z.string().min(1).max(256), client: z.enum(['web', 'mobile', 'desktop']).default('web') }),
    audit: ['auth.login'],
    responses: { 200: 'Signed in', 401: 'Invalid credentials' },
    handler: async (req, res, { body }) => {
      const user = one<Record<string, string>>(s.db, 'SELECT * FROM users WHERE email = ?', body.email);
      const ok = user
        ? await verifyPassword(body.password, user.password_hash)
        : (await verifyPassword(body.password, await DUMMY_HASH_PROMISE), false);
      if (!user || !ok || user.status !== 'active') {
        audit(s.db, req, { action: 'auth.login', outcome: 'failure', actorUserId: user?.id ?? null, metadata: { reason: 'invalid_credentials' } });
        throw new AppError(401, 'UNAUTHENTICATED', 'Invalid email or password');
      }
      const sess = startSession(s, req, res, user.id);
      audit(s.db, req, { action: 'auth.login', actorUserId: user.id, targetType: 'session', targetId: sess.sessionId, metadata: { client: body.client } });
      res.json({
        user: publicUser(user),
        csrfToken: sess.csrfToken,
        expiresAt: sess.expiresAt,
        // Native clients store this in OS secure storage and send it as a Bearer token.
        ...(body.client !== 'web' ? { accessToken: sess.token } : {}),
      });
    },
  });

  route(r, P, s.db, {
    method: 'get', path: '/session', tag: 'Auth', auth: 'session',
    summary: 'Current user and CSRF token',
    handler: (req, res) => {
      const user = one(s.db, 'SELECT * FROM users WHERE id = ?', req.ctx.user!.id)!;
      res.json({ user: publicUser(user), csrfToken: req.ctx.csrfToken });
    },
  });

  route(r, P, s.db, {
    method: 'post', path: '/logout', tag: 'Auth', auth: 'session',
    summary: 'Revoke the current session', audit: ['auth.logout'],
    handler: (req, res) => {
      run(s.db, 'UPDATE sessions SET revoked_at = ? WHERE id = ?', nowIso(), req.ctx.sessionId);
      audit(s.db, req, { action: 'auth.logout', targetType: 'session', targetId: req.ctx.sessionId });
      res.clearCookie(SESSION_COOKIE, { path: '/' });
      res.status(204).end();
    },
  });

  route(r, P, s.db, {
    method: 'get', path: '/sessions', tag: 'Auth', auth: 'session',
    summary: 'List my active sessions (device management)',
    handler: (req, res) => {
      const rows = all(
        s.db,
        'SELECT id, user_agent, ip, created_at, last_seen_at, expires_at FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY last_seen_at DESC',
        req.ctx.user!.id, nowIso(),
      );
      res.json({
        sessions: rows.map((x) => ({
          id: x.id, userAgent: x.user_agent, ip: x.ip, createdAt: x.created_at, lastSeenAt: x.last_seen_at,
          expiresAt: x.expires_at, current: x.id === req.ctx.sessionId,
        })),
      });
    },
  });

  route(r, P, s.db, {
    method: 'delete', path: '/sessions/:sessionId', tag: 'Auth', auth: 'session',
    summary: 'Revoke one of my sessions', audit: ['auth.session.revoke'],
    handler: (req, res) => {
      const sid = String(req.params.sessionId);
      const row = one(s.db, 'SELECT id FROM sessions WHERE id = ? AND user_id = ? AND revoked_at IS NULL', sid, req.ctx.user!.id);
      if (!row) throw notFound('Session');
      run(s.db, 'UPDATE sessions SET revoked_at = ? WHERE id = ?', nowIso(), sid);
      audit(s.db, req, { action: 'auth.session.revoke', targetType: 'session', targetId: sid });
      res.status(204).end();
    },
  });

  route(r, P, s.db, {
    method: 'post', path: '/password', tag: 'Auth', auth: 'session', rateLimit: 'auth',
    summary: 'Change password and revoke all other sessions', audit: ['auth.password.change'],
    body: z.object({ currentPassword: z.string().min(1).max(256), newPassword: password }),
    handler: async (req, res, { body }) => {
      const user = one<Record<string, string>>(s.db, 'SELECT * FROM users WHERE id = ?', req.ctx.user!.id)!;
      if (!(await verifyPassword(body.currentPassword, user.password_hash))) {
        audit(s.db, req, { action: 'auth.password.change', outcome: 'failure' });
        throw new AppError(401, 'UNAUTHENTICATED', 'Current password is incorrect');
      }
      const hash = await hashPassword(body.newPassword);
      tx(s.db, () => {
        run(s.db, 'UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', hash, nowIso(), user.id);
        run(s.db, 'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id != ? AND revoked_at IS NULL', nowIso(), user.id, req.ctx.sessionId);
      });
      audit(s.db, req, { action: 'auth.password.change', targetType: 'user', targetId: user.id });
      res.status(204).end();
    },
  });

  return r;
}
