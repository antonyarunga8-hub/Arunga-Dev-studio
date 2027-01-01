import { Router } from 'express';
import { z } from 'zod';
import { ORG_ROLES, PROJECT_ROLES, orgPermissions } from '@arunga/permissions';
import { DuplicateKeyError } from '../store/types.ts';
import type { Services } from '../lib/context.ts';
import { newId, newToken, nowIso, sha256 } from '../lib/crypto.ts';
import { AppError, assertMembershipChanged, conflict, forbidden, invalid, notFound } from '../lib/errors.ts';
import { replayOf, route } from '../lib/route.ts';
import { SLUG_RE, slugify } from '../lib/slug.ts';
import { requireOrg, requireProject } from './access.ts';
import { audit, auditRow, auditRowToJson } from './audit.ts';
import { notificationRow } from './users.ts';

const INVITE_TTL_DAYS = 7;

export function orgJson(o: object, role?: string) {
  return orgJsonRow(o as Record<string, unknown>, role);
}
function orgJsonRow(o: Record<string, unknown>, role?: string) {
  return {
    id: o.id, name: o.name, slug: o.slug, status: o.status, createdBy: o.created_by,
    createdAt: o.created_at, updatedAt: o.updated_at, version: o.version, ...(role ? { myRole: role } : {}),
  };
}

function inviteJson(x: object) {
  const i = x as Record<string, unknown>;
  const expired = i.status === 'pending' && String(i.expires_at) <= nowIso();
  return {
    id: i.id, orgId: i.org_id, projectId: i.project_id, email: i.email, orgRole: i.org_role, projectRole: i.project_role,
    status: expired ? 'expired' : i.status, invitedBy: i.invited_by, createdAt: i.created_at, expiresAt: i.expires_at, acceptedAt: i.accepted_at,
  };
}

export function organizationsRouter(s: Services): Router {
  const r = Router();
  const P = '/api/v1';
  const db = s.store;

  route(r, P, db, {
    method: 'get', path: '/organizations', tag: 'Organizations', auth: 'session',
    summary: 'Organizations I belong to',
    handler: async (req, res) => {
      const rows = await db.listOrgsForUser(req.ctx.user!.id, false);
      res.json({ organizations: rows.map((o) => orgJson(o, String(o.my_role))) });
    },
  });

  route(r, P, db, {
    method: 'post', path: '/organizations', tag: 'Organizations', auth: 'session', idempotent: true,
    summary: 'Create an organization (caller becomes owner)', audit: ['org.create'],
    body: z.object({ name: z.string().trim().min(2).max(80), slug: z.string().regex(SLUG_RE).optional() }).strict(),
    responses: { 201: 'Created', 409: 'Slug taken' },
    handler: async (req, res, { body }) => {
      let slug = body.slug ?? slugify(body.name);
      if (await db.orgSlugExists(slug)) {
        if (body.slug) throw conflict('Organization slug is already taken', { field: 'slug' });
        slug = `${slug.slice(0, 40)}-${newToken(4).toLowerCase().replace(/[^a-z0-9]/g, 'x')}`;
      }
      const id = newId();
      const now = nowIso();
      const org = { id, name: body.name, slug, status: 'active', created_by: req.ctx.user!.id, created_at: now, updated_at: now, version: 1 };
      const payload = { organization: orgJson(org, 'owner') };
      try {
        await db.createOrgWithOwner(
          org, req.ctx.user!.id, now,
          { replay: replayOf(res, 201, payload), audit: [auditRow(req, { action: 'org.create', orgId: id, targetType: 'organization', targetId: id, metadata: { name: body.name, slug } })] },
        );
      } catch (err) {
        if (err instanceof DuplicateKeyError) throw conflict('Organization slug is already taken', { field: 'slug' });
        throw err;
      }
      res.status(201).json(payload);
    },
  });

  route(r, P, db, {
    method: 'get', path: '/organizations/:orgId', tag: 'Organizations', auth: 'session', permission: 'org.read',
    summary: 'Organization details',
    handler: async (req, res) => {
      const a = await requireOrg(db, req, String(req.params.orgId), 'org.read');
      res.json({ organization: orgJson(a.org, a.role), permissions: [...a.perms] });
    },
  });

  route(r, P, db, {
    method: 'patch', path: '/organizations/:orgId', tag: 'Organizations', auth: 'session', permission: 'org.update',
    summary: 'Rename an organization (optimistic concurrency via version)', audit: ['org.update'],
    body: z.object({ name: z.string().trim().min(2).max(80), version: z.number().int().positive() }).strict(),
    handler: async (req, res, { body }) => {
      const a = await requireOrg(db, req, String(req.params.orgId), 'org.update');
      const changed = await db.updateOrgName(a.org.id, body.name, body.version, nowIso(), {
        by: a.by,
        audit: [auditRow(req, { action: 'org.update', orgId: a.org.id, targetType: 'organization', targetId: a.org.id, metadata: { name: body.name } })],
      });
      if (!changed) throw new AppError(409, 'VERSION_CONFLICT', 'Organization was modified by someone else; reload and retry');
      res.json({ organization: orgJson((await db.getOrg(a.org.id))!, a.role) });
    },
  });

  route(r, P, db, {
    method: 'get', path: '/organizations/:orgId/members', tag: 'Organizations', auth: 'session', permission: 'org.read',
    summary: 'Members of an organization',
    handler: async (req, res) => {
      const a = await requireOrg(db, req, String(req.params.orgId), 'org.read');
      const rows = await db.listOrgMembers(a.org.id);
      res.json({ members: rows.map((m) => ({ userId: m.user_id, email: m.email, displayName: m.display_name, role: m.role, joinedAt: m.created_at })) });
    },
  });

  route(r, P, db, {
    method: 'patch', path: '/organizations/:orgId/members/:userId', tag: 'Organizations', auth: 'session', permission: 'org.member.manage',
    summary: "Change a member's organization role. Withdraws the pending invitations they sent that the new role may not send", audit: ['org.member.role_change'],
    body: z.object({ role: z.enum(ORG_ROLES) }).strict(),
    handler: async (req, res, { body }) => {
      const a = await requireOrg(db, req, String(req.params.orgId), 'org.member.manage');
      const targetId = String(req.params.userId);
      const targetRole = await db.getOrgRole(a.org.id, targetId);
      if (!targetRole) throw notFound('Member');
      if ((body.role === 'owner' || targetRole === 'owner') && a.role !== 'owner') throw forbidden('org.owner');
      // Invitations they sent must not outlive the right to send them (see POST /invitations).
      const revokeSent = !orgPermissions(body.role).has('org.invite') ? 'all' as const : body.role !== 'owner' ? 'admin' as const : undefined;
      assertMembershipChanged(await db.setOrgMemberRole(a.org.id, targetId, targetRole, body.role, {
        by: a.by,
        audit: [auditRow(req, { action: 'org.member.role_change', orgId: a.org.id, targetType: 'user', targetId, metadata: { from: targetRole, to: body.role, revokesInvitations: revokeSent } })],
        notify: [notificationRow(targetId, { kind: 'org.role_changed', title: `Your role in ${a.org.name} is now ${body.role}`, orgId: a.org.id })],
      }, revokeSent), 'An organization');
      res.json({ userId: targetId, role: body.role });
    },
  });

  route(r, P, db, {
    method: 'delete', path: '/organizations/:orgId/members/:userId', tag: 'Organizations', auth: 'session', permission: 'org.member.manage',
    summary: 'Remove a member, their project memberships and their pending invitations. Refused while they are the only owner of a project, unless an organization owner takes those projects over with transferProjects=true',
    audit: ['org.member.remove', 'project.ownership.transfer'],
    query: z.object({ transferProjects: z.enum(['true', 'false']).default('false') }),
    responses: { 204: 'Removed', 409: 'Last owner, only owner of a project, or changed meanwhile' },
    handler: async (req, res, { query }) => {
      const orgId = String(req.params.orgId);
      const targetId = String(req.params.userId);
      const isSelf = targetId === req.ctx.user!.id;
      const a = await requireOrg(db, req, orgId, isSelf ? 'org.read' : 'org.member.manage');
      const targetRole = await db.getOrgRole(orgId, targetId);
      if (!targetRole) throw notFound('Member');
      if (targetRole === 'owner' && !isSelf && a.role !== 'owner') throw forbidden('org.owner');
      const transfer = query.transferProjects === 'true';
      if (transfer && isSelf) throw invalid('Transfer ownership on each project before leaving the organization');
      if (transfer && a.role !== 'owner') throw forbidden('org.owner');
      const me = req.ctx.user!.id;
      const removal = await db.removeOrgMember(orgId, targetId, targetRole, { now: nowIso(), transferTo: transfer ? me : undefined, by: a.by }, (done) => ({
        audit: [
          auditRow(req, { action: 'org.member.remove', orgId, targetType: 'user', targetId, metadata: { self: isSelf, revokedInvitations: done.revokedInvitations } }),
          ...done.projects.map((p) => auditRow(req, {
            action: 'project.ownership.transfer', orgId, projectId: p.id, targetType: 'project', targetId: p.id, metadata: { from: targetId, to: me, reason: 'org_member_removed' },
          })),
        ],
      }));
      if (removal.result === 'sole_project_owner') {
        const names = removal.projects.slice(0, 5).map((p) => p.name).join(', ') + (removal.projects.length > 5 ? ` and ${removal.projects.length - 5} more` : '');
        throw conflict(`This member is the only owner of: ${names}. Transfer ownership first`, { reason: 'sole_project_owner', projects: removal.projects });
      }
      assertMembershipChanged(removal.result, 'An organization');
      res.status(204).end();
    },
  });

  // ---- Invitations ---------------------------------------------------------

  route(r, P, db, {
    method: 'post', path: '/organizations/:orgId/invitations', tag: 'Invitations', auth: 'session', permission: 'org.invite', idempotent: true, idempotentOmit: ['acceptToken'],
    summary: 'Invite someone by email. Returns a one-time accept token (no email provider is configured).',
    audit: ['invitation.create'],
    body: z.object({
      email: z.email().max(254).transform((v) => v.toLowerCase()),
      orgRole: z.enum(['admin', 'member', 'billing', 'viewer']).default('member'),
      projectId: z.uuid().optional(),
      projectRole: z.enum(PROJECT_ROLES.filter((p) => p !== 'owner') as ['lead', 'developer', 'reviewer', 'stakeholder', 'partner']).optional(),
    }).strict(),
    handler: async (req, res, { body }) => {
      const a = await requireOrg(db, req, String(req.params.orgId), 'org.invite');
      const orgId = a.org.id;
      if (body.orgRole === 'admin' && a.role !== 'owner') throw forbidden('org.owner');
      if (!!body.projectId !== !!body.projectRole) throw invalid('projectId and projectRole must be provided together');
      let by = a.by;
      if (body.projectId) {
        const p = await requireProject(db, req, body.projectId, 'project.invite');
        if (p.project.org_id !== orgId) throw notFound('Project');
        by = { ...p.by, ...a.by };
      }
      const existingMember = await db.isEmailOrgMember(orgId, body.email);
      if (existingMember && !body.projectId) throw conflict('That person is already a member of this organization');
      const token = newToken();
      const id = newId();
      const now = new Date();
      const invitee = await db.getUserByEmail(body.email);
      const invitation = {
        id, org_id: orgId, project_id: body.projectId ?? null, email: body.email, org_role: body.orgRole,
        project_role: body.projectRole ?? null, token_hash: sha256(token), status: 'pending', invited_by: req.ctx.user!.id,
        created_at: now.toISOString(), expires_at: new Date(now.getTime() + INVITE_TTL_DAYS * 86_400_000).toISOString(),
        accepted_by: null, accepted_at: null,
      };
      const payload = {
        invitation: inviteJson(invitation),
        acceptToken: token,
        delivery: 'manual', // No email provider configured; share the token/link yourself.
      };
      const created = await db.insertInvitation(invitation, {
        by,
        replay: replayOf(res, 201, payload),
        audit: [auditRow(req, { action: 'invitation.create', orgId, projectId: body.projectId, targetType: 'invitation', targetId: id, metadata: { email: body.email, orgRole: body.orgRole, projectRole: body.projectRole } })],
        notify: invitee ? [notificationRow(invitee.id, {
          kind: 'invitation.received', title: `You were invited to ${a.org.name}`,
          body: `Role: ${body.orgRole}${body.projectRole ? `, project role: ${body.projectRole}` : ''}`, orgId,
        })] : [],
      });
      if (!created) throw conflict('A pending invitation already exists for this email');
      res.status(201).json(payload);
    },
  });

  route(r, P, db, {
    method: 'get', path: '/organizations/:orgId/invitations', tag: 'Invitations', auth: 'session', permission: 'org.invite',
    summary: 'Invitations for an organization',
    handler: async (req, res) => {
      const a = await requireOrg(db, req, String(req.params.orgId), 'org.invite');
      res.json({ invitations: (await db.listOrgInvitations(a.org.id)).map(inviteJson) });
    },
  });

  route(r, P, db, {
    method: 'post', path: '/organizations/:orgId/invitations/:invitationId/revoke', tag: 'Invitations', auth: 'session', permission: 'org.invite',
    summary: 'Revoke a pending invitation', audit: ['invitation.revoke'],
    handler: async (req, res) => {
      const a = await requireOrg(db, req, String(req.params.orgId), 'org.invite');
      const revoked = await db.revokePendingInvitation(String(req.params.invitationId), a.org.id, {
        by: a.by,
        audit: [auditRow(req, { action: 'invitation.revoke', orgId: a.org.id, targetType: 'invitation', targetId: String(req.params.invitationId) })],
      });
      if (!revoked) throw notFound('Pending invitation');
      res.status(204).end();
    },
  });

  route(r, P, db, {
    method: 'get', path: '/invitations/mine', tag: 'Invitations', auth: 'session',
    summary: 'Pending invitations addressed to my email',
    handler: async (req, res) => {
      const rows = await db.listPendingInvitationsForEmail(req.ctx.user!.email, nowIso());
      res.json({ invitations: rows.map((i) => ({ ...inviteJson(i), orgName: i.org_name })) });
    },
  });

  route(r, P, db, {
    method: 'post', path: '/invitations/accept', tag: 'Invitations', auth: 'session', rateLimit: 'auth',
    summary: 'Accept an invitation with its token (must be signed in as the invited email)', audit: ['invitation.accept'],
    body: z.object({ token: z.string().min(20).max(200) }).strict(),
    handler: async (req, res, { body }) => {
      const inv = await db.getInvitationByTokenHash(sha256(body.token));
      if (!inv || inv.status !== 'pending' || String(inv.expires_at) <= nowIso()) throw notFound('Valid invitation');
      const me = req.ctx.user!;
      if (String(inv.email).toLowerCase() !== me.email.toLowerCase()) {
        await audit(db, req, { action: 'invitation.accept', outcome: 'denied', orgId: inv.org_id, targetType: 'invitation', targetId: inv.id, metadata: { reason: 'email_mismatch' } });
        throw new AppError(403, 'FORBIDDEN', 'This invitation was sent to a different email address');
      }
      // Adds only memberships that do not exist yet: an invitation never changes an
      // existing org or project role (prevents an owner being silently downgraded).
      const accepted = await db.acceptInvitation(inv, me.id, nowIso(), {
        audit: [auditRow(req, { action: 'invitation.accept', orgId: inv.org_id, projectId: inv.project_id, targetType: 'invitation', targetId: inv.id })],
        notify: [notificationRow(inv.invited_by, { kind: 'invitation.accepted', title: `${me.displayName} accepted your invitation`, orgId: inv.org_id, projectId: inv.project_id })],
      });
      if (!accepted) throw notFound('Valid invitation');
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
    handler: async (req, res, { query }) => {
      const a = await requireOrg(db, req, String(req.params.orgId), 'audit.read');
      const rows = await db.queryAudit({
        orgId: a.org.id, action: query.action, outcome: query.outcome, projectId: query.projectId, before: query.before, limit: query.limit,
      });
      res.json({ events: rows.map(auditRowToJson) });
    },
  });

  return r;
}
