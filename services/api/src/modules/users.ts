import { Router } from 'express';
import { z } from 'zod';
import type { NotificationRow } from '../store/types.ts';
import type { Services } from '../lib/context.ts';
import { newId, nowIso } from '../lib/crypto.ts';
import { notFound } from '../lib/errors.ts';
import { route } from '../lib/route.ts';
import { auditRow } from './audit.ts';
import { DEFAULT_SETTINGS, publicUser } from './auth.ts';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** An in-app notification, to be saved with the change it reports (see Effects). */
export function notificationRow(
  userId: string,
  n: { kind: string; title: string; body?: string; link?: string; orgId?: string | null; projectId?: string | null },
): NotificationRow {
  return {
    id: newId(), user_id: userId, kind: n.kind, title: n.title, body: n.body ?? '', link: n.link ?? null,
    org_id: n.orgId ?? null, project_id: n.projectId ?? null, created_at: nowIso(), read_at: null,
  };
}

export function usersRouter(s: Services): Router {
  const r = Router();

  route(r, '/api/v1', s.store, {
    method: 'get', path: '/users/me', tag: 'Users', auth: 'session',
    summary: 'My profile, settings and memberships',
    handler: async (req, res) => {
      const user = (await s.store.getUserById(req.ctx.user!.id))!;
      const orgs = (await s.store.listOrgsForUser(req.ctx.user!.id, true)).map((o) => ({ id: o.id, name: o.name, slug: o.slug, role: o.my_role }));
      res.json({ user: publicUser(user), organizations: orgs });
    },
  });

  route(r, '/api/v1', s.store, {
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
    handler: async (req, res, { body }) => {
      const user = (await s.store.getUserById(req.ctx.user!.id))!;
      const current = { ...DEFAULT_SETTINGS, ...JSON.parse(String(user.settings_json)) };
      const next = { ...current, ...(body.settings ?? {}) };
      await s.store.updateUserProfile(user.id, body.displayName ?? user.display_name, JSON.stringify(next), nowIso(), {
        audit: [auditRow(req, { action: 'user.update', targetType: 'user', targetId: user.id, metadata: { fields: Object.keys(body) } })],
      });
      res.json({ user: publicUser((await s.store.getUserById(user.id))!) });
    },
  });

  route(r, '/api/v1', s.store, {
    method: 'get', path: '/notifications', tag: 'Notifications', auth: 'session',
    summary: 'My notifications (newest first)',
    query: z.object({ unread: z.enum(['true', 'false']).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }),
    handler: async (req, res, { query }) => {
      const rows = await s.store.listNotifications(req.ctx.user!.id, query.unread === 'true', query.limit);
      const unread = await s.store.countUnreadNotifications(req.ctx.user!.id);
      res.json({
        unreadCount: unread,
        notifications: rows.map((n) => ({
          id: n.id, kind: n.kind, title: n.title, body: n.body, link: n.link, orgId: n.org_id, projectId: n.project_id,
          createdAt: n.created_at, readAt: n.read_at,
        })),
      });
    },
  });

  route(r, '/api/v1', s.store, {
    method: 'post', path: '/notifications/:notificationId/read', tag: 'Notifications', auth: 'session',
    summary: 'Mark one notification read',
    handler: async (req, res) => {
      const found = await s.store.markNotificationRead(String(req.params.notificationId), req.ctx.user!.id, nowIso());
      if (!found) throw notFound('Notification');
      res.status(204).end();
    },
  });

  route(r, '/api/v1', s.store, {
    method: 'post', path: '/notifications/read-all', tag: 'Notifications', auth: 'session',
    summary: 'Mark all my notifications read',
    handler: async (req, res) => {
      await s.store.markAllNotificationsRead(req.ctx.user!.id, nowIso());
      res.status(204).end();
    },
  });

  return r;
}
