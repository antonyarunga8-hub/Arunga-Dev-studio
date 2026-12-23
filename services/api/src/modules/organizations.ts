import { Router } from 'express';
import { z } from 'zod';
import { ORG_ROLES, PROJECT_ROLES, isOrgRole, isProjectRole } from '@arunga/permissions';
import { all, one, run, tx } from '../db/database.ts';
import type { Services } from '../lib/context.ts';
import { newId, newToken, nowIso, sha256 } from '../lib/crypto.ts';
import { AppError, conflict, forbidden, invalid, notFound } from '../lib/errors.ts';
import { route } from '../lib/route.ts';
import { SLUG_RE, slugify } from '../lib/slug.ts';
import { requireOrg, requireProject } from './access.ts';
import { audit, auditRowToJson } from './audit.ts';
import { notify } from './users.ts';

const INVITE_TTL_DAYS = 7;

export function orgJson(o: Record<string, unknown>, role?: string) {
  return {
    id: o.id, name: o.name, slug: o.slug, status: o.status, createdBy: o.created_by,
    createdAt: o.created_at, updatedAt: o.updated_at, version: o.version, ...(role ? { myRole: role } : {}),
  };
}

function inviteJson(i: Record<string, unknown>) {
  const expired = i.status === 'pending' && String(i.expires_at) <= nowIso();
  return {
    id: i.id, orgId: i.org_id, projectId: i.project_id, email: i.email, orgRole: i.org_role, projectRole: i.project_role,
    status: expired ? 'expired' : i.status, invitedBy: i.invited_by, createdAt: i.created_at, expiresAt: i.expires_at, acceptedAt: i.accepted_at,
  };
}

export function organizationsRouter(s: Services): Router {
  const r = Router();
  const P = '/api/v1';
  const db = s.db;

  route(r, P, db, {
    method: 'get', path: '/organizations', tag: 'Organizations', auth: 'session',
    summary: 'Organizations I belong to',
    handler: (req, res) => {
      const rows = all(
        db,
        `SELECT o.*, m.role AS my_role FROM org_members m JOIN organizations o ON o.id = m.org_id WHERE m.user_id = ? ORDER BY o.name`,
        req.ctx.user!.id,
      );
      res.json({ organizations: rows.map((o) => orgJson(o, String(o.my_role))) });
    },
  });

  route(r, P, db, {
    method: 'post', path: '/organizations', tag: 'Organizations', auth: 'session', idempotent: true,
    summary: 'Create an organization (caller becomes owner)', audit: ['org.create'],
    body: z.object({ name: z.string().trim().min(2).max(80), slug: z.string().regex(SLUG_RE).optional() }).strict(),
    responses: { 201: 'Created', 409: 'Slug taken' },
    handler: (req, res, { body }) => {
      let slug = body.slug ?? slugify(body.name);
      if (one(db, 'SELECT id FROM organizations WHERE slug = ?', slug)) {
        if (body.slug) throw conflict('Organization slug is already taken', { field: 'slug' });
        slug = `${slug.slice(0, 40)}-${newToken(4).toLowerCase().replace(/[^a-z0-9]/g, 'x')}`;
      }
      const id = newId();
      const now = nowIso();
      tx(db, () => {
        run(db, 'INSERT INTO organizations (id, name, slug, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?)', id, body.name, slug, req.ctx.user!.id, now, now);
        run(db, 'INSERT INTO org_members (org_id, user_id, role, created_at) VALUES (?,?,?,?)', id, req.ctx.user!.id, 'owner', now);
      });
      audit(db, req, { action: 'org.create', orgId: id, targetType: 'organization', targetId: id, metadata: { name: body.name, slug } });
      res.status(201).json({ organization: orgJson(one(db, 'SELECT * FROM organizations WHERE id = ?', id)!, 'owner') });
    },
  });

  route(r, P, db, {
    method: 'get', path: '/organizations/:orgId', tag: 'Organizations', auth: 'session', permission: 'org.read',
    summary: 'Organization details',
    handler: (req, res) => {
      const a = requireOrg(db, req, String(req.params.orgId), 'org.read');
      res.json({ organization: orgJson(a.org, a.role), permissions: [...a.perms] });
    },
  });

  route(r, P, db, {
    method: 'patch', path: '/organizations/:orgId', tag: 'Organizations', auth: 'session', permission: 'org.update',
    summary: 'Rename an organization (optimistic concurrency via version)', audit: ['org.update'],
    body: z.object({ name: z.string().trim().min(2).max(80), version: z.number().int().positive() }).strict(),
    handler: (req, res, { body }) => {
      const a = requireOrg(db, req, String(req.params.orgId), 'org.update');
      const info = run(
        db, 'UPDATE organizations SET name = ?, version = version + 1, updated_at = ? WHERE id = ? AND version = ?',
        body.name, nowIso(), a.org.id, body.version,
      );
      if (Number(info.changes) === 0) throw new AppError(409, 'VERSION_CONFLICT', 'Organization was modified by someone else; reload and retry');
      audit(db, req, { action: 'org.update', orgId: String(a.org.id), targetType: 'organization', targetId: String(a.org.id), metadata: { name: body.name } });
      res.json({ organization: orgJson(one(db, 'SELECT * FROM organizations WHERE id = ?', a.org.id)!, a.role) });
    },
  });

  route(r, P, db, {
    method: 'get', path: '/organizations/:orgId/members', tag: 'Organizations', auth: 'session', permission: 'org.read',
    summary: 'Members of an organization',
    handler: (req, res) => {
      const a = requireOrg(db, req, String(req.params.orgId), 'org.read');
      const rows = all(
        db,
        `SELECT u.id, u.email, u.display_name, m.role, m.created_at FROM org_members m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? ORDER BY u.display_name`,
        a.org.id,
      );
      res.json({ members: rows.map((m) => ({ userId: m.id, email: m.email, displayName: m.display_name, role: m.role, joinedAt: m.created_at })) });
    },
  });

  route(r, P, db, {
    method: 'patch', path: '/organizations/:orgId/members/:userId', tag: 'Organizations', auth: 'session', permission: 'org.member.manage',
    summary: "Change a member's organization role", audit: ['org.member.role_change'],
    body: z.object({ role: z.enum(ORG_ROLES) }).strict(),
    handler: (req, res, { body }) => {
      const a = requireOrg(db, req, String(req.params.orgId), 'org.member.manage');
      const targetId = String(req.params.userId);
      const target = one<{ role: string }>(db, 'SELECT role FROM org_members WHERE org_id = ? AND user_id = ?', a.org.id, targetId);
      if (!target) throw notFound('Member');
      if ((body.role === 'owner' || target.role === 'owner') && a.role !== 'owner') throw forbidden('org.owner');
      if (target.role === 'owner' && body.role !== 'owner') assertNotLastOwner(String(a.org.id));
      run(db, 'UPDATE org_members SET role = ? WHERE org_id = ? AND user_id = ?', body.role, a.org.id, targetId);
      audit(db, req, { action: 'org.member.role_change', orgId: String(a.org.id), targetType: 'user', targetId, metadata: { from: target.role, to: body.role } });
      notify(db, targetId, { kind: 'org.role_changed', title: `Your role in ${a.org.name} is now ${body.role}`, orgId: String(a.org.id) });
      res.json({ userId: targetId, role: body.role });
    },
  });

  route(r, P, db, {
    method: 'delete', path: '/organizations/:orgId/members/:userId', tag: 'Organizations', auth: 'session', permission: 'org.member.manage',
    summary: 'Remove a member (also removes their project memberships in this org)', audit: ['org.member.remove'],
    handler: (req, res) => {
      const orgId = String(req.params.orgId);
      const targetId = String(req.params.userId);
      const isSelf = targetId === req.ctx.user!.id;
      const a = requireOrg(db, req, orgId, isSelf ? 'org.read' : 'org.member.manage');
      const target = one<{ role: string }>(db, 'SELECT role FROM org_members WHERE org_id = ? AND user_id = ?', orgId, targetId);
      if (!target) throw notFound('Member');
      if (target.role === 'owner') {
        if (!isSelf && a.role !== 'owner') throw forbidden('org.owner');
        assertNotLastOwner(orgId);
      }
      tx(db, () => {
        run(db, 'DELETE FROM project_members WHERE user_id = ? AND project_id IN (SELECT id FROM projects WHERE org_id = ?)', targetId, orgId);
        run(db, 'DELETE FROM org_members WHERE org_id = ? AND user_id = ?', orgId, targetId);
      });
      audit(db, req, { action: 'org.member.remove', orgId, targetType: 'user', targetId, metadata: { self: isSelf } });
      res.status(204).end();
    },
  });

  function assertNotLastOwner(orgId: string) {
    const c = one<{ c: number }>(db, "SELECT COUNT(*) AS c FROM org_members WHERE org_id = ? AND role = 'owner'", orgId)!;
    if (Number(c.c) <= 1) throw conflict('An organization must keep at least one owner');
  }

  // ---- Invitations ---------------------------------------------------------

  route(r, P, db, {
    method: 'post', path: '/organizations/:orgId/invitations', tag: 'Invitations', auth: 'session', permission: 'org.invite', idempotent: true,
    summary: 'Invite someone by email. Returns a one-time accept token (no email provider is configured).',
    audit: ['invitation.create'],
    body: z.object({
      email: z.email().max(254).transform((v) => v.toLowerCase()),
      orgRole: z.enum(['admin', 'member', 'billing', 'viewer']).default('member'),
      projectId: z.uuid().optional(),
      projectRole: z.enum(PROJECT_ROLES.filter((p) => p !== 'owner') as ['lead', 'developer', 'reviewer', 'stakeholder', 'partner']).optional(),
    }).strict(),
    handler: (req, res, { body }) => {
      const a = requireOrg(db, req, String(req.params.orgId), 'org.invite');
      const orgId = String(a.org.id);
      if (body.orgRole === 'admin' && a.role !== 'owner') throw forbidden('org.owner');
      if (!!body.projectId !== !!body.projectRole) throw invalid('projectId and projectRole must be provided together');
      if (body.projectId) {
        const p = requireProject(db, req, body.projectId, 'project.invite');
        if (p.project.org_id !== orgId) throw notFound('Project');
      }
      const existingMember = one(
        db, 'SELECT 1 FROM org_members m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? AND u.email = ?', orgId, body.email,
      );
      if (existingMember && !body.projectId) throw conflict('That person is already a member of this organization');
      if (one(db, "SELECT 1 FROM invitations WHERE org_id = ? AND email = ? AND status = 'pending' AND expires_at > ? AND COALESCE(project_id,'') = ?", orgId, body.email, nowIso(), body.projectId ?? '')) {
        throw conflict('A pending invitation already exists for this email');
      }
      const token = newToken();
      const id = newId();
      const now = new Date();
      run(
        db,
        `INSERT INTO invitations (id, org_id, project_id, email, org_role, project_role, token_hash, invited_by, created_at, expires_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
        id, orgId, body.projectId ?? null, body.email, body.orgRole, body.projectRole ?? null, sha256(token), req.ctx.user!.id,
        now.toISOString(), new Date(now.getTime() + INVITE_TTL_DAYS * 86_400_000).toISOString(),
      );
      const invitee = one<{ id: string }>(db, 'SELECT id FROM users WHERE email = ?', body.email);
      if (invitee) {
        notify(db, invitee.id, {
          kind: 'invitation.received', title: `You were invited to ${a.org.name}`,
          body: `Role: ${body.orgRole}${body.projectRole ? `, project role: ${body.projectRole}` : ''}`, orgId,
        });
      }
      audit(db, req, { action: 'invitation.create', orgId, projectId: body.projectId, targetType: 'invitation', targetId: id, metadata: { email: body.email, orgRole: body.orgRole, projectRole: body.projectRole } });
      res.status(201).json({
        invitation: inviteJson(one(db, 'SELECT * FROM invitations WHERE id = ?', id)!),
        acceptToken: token,
        delivery: 'manual', // No email provider configured; share the token/link yourself.
      });
    },
  });

  route(r, P, db, {
    method: 'get', path: '/organizations/:orgId/invitations', tag: 'Invitations', auth: 'session', permission: 'org.invite',
    summary: 'Invitations for an organization',
    handler: (req, res) => {
      const a = requireOrg(db, req, String(req.params.orgId), 'org.invite');
      res.json({ invitations: all(db, 'SELECT * FROM invitations WHERE org_id = ? ORDER BY created_at DESC', a.org.id).map(inviteJson) });
    },
  });

  route(r, P, db, {
    method: 'post', path: '/organizations/:orgId/invitations/:invitationId/revoke', tag: 'Invitations', auth: 'session', permission: 'org.invite',
    summary: 'Revoke a pending invitation', audit: ['invitation.revoke'],
    handler: (req, res) => {
      const a = requireOrg(db, req, String(req.params.orgId), 'org.invite');
      const info = run(db, "UPDATE invitations SET status = 'revoked' WHERE id = ? AND org_id = ? AND status = 'pending'", String(req.params.invitationId), a.org.id);
      if (Number(info.changes) === 0) throw notFound('Pending invitation');
      audit(db, req, { action: 'invitation.revoke', orgId: String(a.org.id), targetType: 'invitation', targetId: String(req.params.invitationId) });
      res.status(204).end();
    },
  });

  route(r, P, db, {
    method: 'get', path: '/invitations/mine', tag: 'Invitations', auth: 'session',
    summary: 'Pending invitations addressed to my email',
    handler: (req, res) => {
      const rows = all(
        db,
        `SELECT i.*, o.name AS org_name FROM invitations i JOIN organizations o ON o.id = i.org_id
         WHERE i.email = ? AND i.status = 'pending' AND i.expires_at > ? ORDER BY i.created_at DESC`,
        req.ctx.user!.email, nowIso(),
      );
      res.json({ invitations: rows.map((i) => ({ ...inviteJson(i), orgName: i.org_name })) });
    },
  });

  route(r, P, db, {
    method: 'post', path: '/invitations/accept', tag: 'Invitations', auth: 'session', rateLimit: 'auth',
    summary: 'Accept an invitation with its token (must be signed in as the invited email)', audit: ['invitation.accept'],
    body: z.object({ token: z.string().min(20).max(200) }).strict(),
    handler: (req, res, { body }) => {
      const inv = one<Record<string, string | null>>(db, 'SELECT * FROM invitations WHERE token_hash = ?', sha256(body.token));
      if (!inv || inv.status !== 'pending' || String(inv.expires_at) <= nowIso()) throw notFound('Valid invitation');
      const me = req.ctx.user!;
      if (String(inv.email).toLowerCase() !== me.email.toLowerCase()) {
        audit(db, req, { action: 'invitation.accept', outcome: 'denied', orgId: inv.org_id, targetType: 'invitation', targetId: inv.id, metadata: { reason: 'email_mismatch' } });
        throw new AppError(403, 'FORBIDDEN', 'This invitation was sent to a different email address');
      }
      const now = nowIso();
      tx(db, () => {
        const existing = one<{ role: string }>(db, 'SELECT role FROM org_members WHERE org_id = ? AND user_id = ?', inv.org_id, me.id);
        if (!existing && isOrgRole(inv.org_role)) {
          run(db, 'INSERT INTO org_members (org_id, user_id, role, created_at) VALUES (?,?,?,?)', inv.org_id, me.id, inv.org_role, now);
        }
        if (inv.project_id && isProjectRole(inv.project_role)) {
          // Never change an existing project role through an invitation (prevents
          // an owner being silently downgraded); role changes use the members API.
          run(db, 'INSERT OR IGNORE INTO project_members (project_id, user_id, role, created_at) VALUES (?,?,?,?)', inv.project_id, me.id, inv.project_role, now);
        }
        run(db, "UPDATE invitations SET status = 'accepted', accepted_by = ?, accepted_at = ? WHERE id = ?", me.id, now, inv.id);
      });
      audit(db, req, { action: 'invitation.accept', orgId: inv.org_id, projectId: inv.project_id, targetType: 'invitation', targetId: inv.id });
      notify(db, String(inv.invited_by), { kind: 'invitation.accepted', title: `${me.displayName} accepted your invitation`, orgId: inv.org_id, projectId: inv.project_id });
      res.json({ orgId: inv.org_id, projectId: inv.project_id });
    },
  });

  // ---- Organization audit trail -------------------------------------------

  route(r, P, db, {
    method: 'get', path: '/organizations/:orgId/audit', tag: 'Audit', auth: 'session', permission: 'audit.read',
    summary: 'Audit events for an organization',
    query: z.object({
      action: z.string().max(80).optional(),
      outcome: z.enum(['success', 'denied', 'failure']).optional(),
      projectId: z.uuid().optional(),
      before: z.iso.datetime().optional(),
      limit: z.coerce.number().int().min(1).max(500).default(100),
    }),
    handler: (req, res, { query }) => {
      const a = requireOrg(db, req, String(req.params.orgId), 'audit.read');
      const where = ['e.org_id = ?'];
      const params: unknown[] = [a.org.id];
      if (query.action) { where.push('e.action = ?'); params.push(query.action); }
      if (query.outcome) { where.push('e.outcome = ?'); params.push(query.outcome); }
      if (query.projectId) { where.push('e.project_id = ?'); params.push(query.projectId); }
      if (query.before) { where.push('e.occurred_at < ?'); params.push(query.before); }
      const rows = all(
        db,
        `SELECT e.*, u.email AS actor_email FROM audit_events e LEFT JOIN users u ON u.id = e.actor_user_id
         WHERE ${where.join(' AND ')} ORDER BY e.occurred_at DESC LIMIT ?`,
        ...params, query.limit,
      );
      res.json({ events: rows.map(auditRowToJson) });
    },
  });

  return r;
}
