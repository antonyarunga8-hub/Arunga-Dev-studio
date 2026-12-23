import { Router } from 'express';
import { z } from 'zod';
import { all, one, run } from '../db/database.ts';
import type { Db } from '../db/database.ts';
import type { Services } from '../lib/context.ts';
import { newId, nowIso } from '../lib/crypto.ts';
import { notFound } from '../lib/errors.ts';
import { route } from '../lib/route.ts';
import { audit } from './audit.ts';
import { DEFAULT_SETTINGS, publicUser } from './auth.ts';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export function notify(
  db: Db,
  userId: string,
  n: { kind: string; title: string; body?: string; link?: string; orgId?: string | null; projectId?: string | null },
) {
  run(
    db,
    'INSERT INTO notifications (id, user_id, kind, title, body, link, org_id, project_id, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    newId(), userId, n.kind, n.title, n.body ?? '', n.link ?? null, n.orgId ?? null, n.projectId ?? null, nowIso(),
  );
}

export function usersRouter(s: Services): Router {
  const r = Router();

  route(r, '/api/v1', s.db, {
    method: 'get', path: '/users/me', tag: 'Users', auth: 'session',
    summary: 'My profile, settings and memberships',
    handler: (req, res) => {
      const user = one(s.db, 'SELECT * FROM users WHERE id = ?', req.ctx.user!.id)!;
      const orgs = all(
        s.db,
        `SELECT o.id, o.name, o.slug, m.role FROM org_members m JOIN organizations o ON o.id = m.org_id
         WHERE m.user_id = ? AND o.status = 'active' ORDER BY o.name`,
        req.ctx.user!.id,
      );
      res.json({ user: publicUser(user), organizations: orgs });
    },
  });

  route(r, '/api/v1', s.db, {
    method: 'patch', path: '/users/me', tag: 'Users', auth: 'session',
    summary: 'Update my display name and settings', audit: ['user.update'],
    body: z.object({
      displayName: z.string().trim().min(1).max(80).optional(),
      settings: z
        .object({
          theme: z.enum(['dark', 'light']).optional(),
          reducedMotion: z.boolean().optional(),
          soundEnabled: z.boolean().optional(),
          hapticsEnabled: z.boolean().optional(),
          quietHours: z
            .object({ start: z.string().regex(HHMM), end: z.string().regex(HHMM), timezone: z.string().min(1).max(64) })
            .nullable()
            .optional(),
          editorFontSize: z.number().int().min(10).max(32).optional(),
        })
        .strict()
        .optional(),
    }).strict(),
    handler: (req, res, { body }) => {
      const user = one(s.db, 'SELECT * FROM users WHERE id = ?', req.ctx.user!.id)!;
      const current = { ...DEFAULT_SETTINGS, ...JSON.parse(String(user.settings_json)) };
      const next = { ...current, ...(body.settings ?? {}) };
      run(
        s.db,
        'UPDATE users SET display_name = ?, settings_json = ?, updated_at = ? WHERE id = ?',
        body.displayName ?? user.display_name, JSON.stringify(next), nowIso(), user.id,
      );
      audit(s.db, req, { action: 'user.update', targetType: 'user', targetId: String(user.id), metadata: { fields: Object.keys(body) } });
      res.json({ user: publicUser(one(s.db, 'SELECT * FROM users WHERE id = ?', user.id)!) });
    },
  });

  route(r, '/api/v1', s.db, {
    method: 'get', path: '/notifications', tag: 'Notifications', auth: 'session',
    summary: 'My notifications (newest first)',
    query: z.object({ unread: z.enum(['true', 'false']).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }),
    handler: (req, res, { query }) => {
      const rows = all(
        s.db,
        `SELECT * FROM notifications WHERE user_id = ? ${query.unread === 'true' ? 'AND read_at IS NULL' : ''} ORDER BY created_at DESC LIMIT ?`,
        req.ctx.user!.id, query.limit,
      );
      const unread = one<{ c: number }>(s.db, 'SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND read_at IS NULL', req.ctx.user!.id)!;
      res.json({
        unreadCount: Number(unread.c),
        notifications: rows.map((n) => ({
          id: n.id, kind: n.kind, title: n.title, body: n.body, link: n.link, orgId: n.org_id, projectId: n.project_id,
          createdAt: n.created_at, readAt: n.read_at,
        })),
      });
    },
  });

  route(r, '/api/v1', s.db, {
    method: 'post', path: '/notifications/:notificationId/read', tag: 'Notifications', auth: 'session',
    summary: 'Mark one notification read',
    handler: (req, res) => {
      const info = run(
        s.db, 'UPDATE notifications SET read_at = COALESCE(read_at, ?) WHERE id = ? AND user_id = ?',
        nowIso(), String(req.params.notificationId), req.ctx.user!.id,
      );
      if (Number(info.changes) === 0) throw notFound('Notification');
      res.status(204).end();
    },
  });

  route(r, '/api/v1', s.db, {
    method: 'post', path: '/notifications/read-all', tag: 'Notifications', auth: 'session',
    summary: 'Mark all my notifications read',
    handler: (req, res) => {
      run(s.db, 'UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL', nowIso(), req.ctx.user!.id);
      res.status(204).end();
    },
  });

  return r;
}
