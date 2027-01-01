import { Router } from 'express';
import { z } from 'zod';
import { PROJECT_ROLES } from '@arunga/permissions';
import { DuplicateKeyError } from '../store/types.ts';
import type { Services } from '../lib/context.ts';
import { newId, nowIso } from '../lib/crypto.ts';
import { AppError, assertMembershipChanged, conflict, forbidden, invalid, notFound } from '../lib/errors.ts';
import { replayOf, route } from '../lib/route.ts';
import { SLUG_RE, slugify } from '../lib/slug.ts';
import { orgRoleOf, projectAccess, requireOrg, requireProject } from './access.ts';
import { auditRow } from './audit.ts';
import { notificationRow } from './users.ts';

function projectJson(x: object, extra: Record<string, unknown> = {}) {
  const p = x as Record<string, unknown>;
  return {
    id: p.id, orgId: p.org_id, name: p.name, slug: p.slug, description: p.description, status: p.status,
    createdBy: p.created_by, createdAt: p.created_at, updatedAt: p.updated_at, version: p.version, ...extra,
  };
}

export function projectsRouter(s: Services): Router {
  const r = Router();
  const P = '/api/v1';
  const db = s.store;

  route(r, P, db, {
    method: 'get', path: '/projects', tag: 'Projects', auth: 'session',
    summary: 'Projects in an organization that I can access',
    query: z.object({ orgId: z.uuid(), status: z.enum(['active', 'archived', 'all']).default('active') }),
    handler: async (req, res, { query }) => {
      const a = await requireOrg(db, req, query.orgId, 'org.read');
      const orgWide = a.role === 'owner' || a.role === 'admin';
      const rows = await db.listProjectsForUser(query.orgId, req.ctx.user!.id, orgWide, query.status);
      res.json({ projects: rows.map((p) => projectJson(p, { myRole: p.my_role ?? null })) });
    },
  });

  route(r, P, db, {
    method: 'post', path: '/projects', tag: 'Projects', auth: 'session', permission: 'project.create', idempotent: true,
    summary: 'Create a project (caller becomes project owner)', audit: ['project.create'],
    body: z.object({
      orgId: z.uuid(),
      name: z.string().trim().min(2).max(100),
      slug: z.string().regex(SLUG_RE).optional(),
      description: z.string().trim().max(2000).default(''),
    }).strict(),
    handler: async (req, res, { body }) => {
      const a = await requireOrg(db, req, body.orgId, 'project.create');
      const slug = body.slug ?? slugify(body.name);
      if (await db.projectSlugExists(body.orgId, slug)) {
        throw conflict('A project with this slug already exists in the organization', { field: 'slug' });
      }
      const id = newId();
      const now = nowIso();
      const project = {
        id, org_id: body.orgId, name: body.name, slug, description: body.description, status: 'active',
        created_by: req.ctx.user!.id, created_at: now, updated_at: now, version: 1,
      };
      const payload = { project: projectJson(project, { myRole: 'owner' }) };
      let created: boolean;
      try {
        created = await db.createProjectWithOwner(project, req.ctx.user!.id, now, {
          by: a.by,
          replay: replayOf(res, 201, payload),
          audit: [auditRow(req, { action: 'project.create', orgId: body.orgId, projectId: id, targetType: 'project', targetId: id, metadata: { name: body.name, slug } })],
        });
      } catch (err) {
        if (err instanceof DuplicateKeyError) throw conflict('A project with this slug already exists in the organization', { field: 'slug' });
        throw err;
      }
      if (!created) throw notFound('Organization');
      res.status(201).json(payload);
    },
  });

  route(r, P, db, {
    method: 'get', path: '/projects/:projectId', tag: 'Projects', auth: 'session', permission: 'project.read',
    summary: 'Project details and my effective permissions',
    handler: async (req, res) => {
      const a = await requireProject(db, req, String(req.params.projectId), 'project.read');
      res.json({ project: projectJson(a.project, { myRole: a.projectRole }), orgRole: a.orgRole, permissions: [...a.perms].sort() });
    },
  });

  route(r, P, db, {
    method: 'patch', path: '/projects/:projectId', tag: 'Projects', auth: 'session', permission: 'project.update',
    summary: 'Update project name/description (optimistic concurrency via version)', audit: ['project.update'],
    body: z.object({
      name: z.string().trim().min(2).max(100).optional(),
      description: z.string().trim().max(2000).optional(),
      version: z.number().int().positive(),
    }).strict(),
    handler: async (req, res, { body }) => {
      const a = await requireProject(db, req, String(req.params.projectId), 'project.update');
      if (a.project.status === 'archived') throw conflict('Archived projects are read-only; unarchive first');
      const changed = await db.updateProject(a.project.id, body.name ?? a.project.name, body.description ?? a.project.description, body.version, nowIso(), {
        by: a.by,
        audit: [auditRow(req, { action: 'project.update', orgId: a.project.org_id, projectId: a.project.id, targetType: 'project', targetId: a.project.id, metadata: { fields: Object.keys(body).filter((k) => k !== 'version') } })],
      });
      if (!changed) throw new AppError(409, 'VERSION_CONFLICT', 'Project was modified by someone else; reload and retry');
      res.json({ project: projectJson((await db.getProject(a.project.id))!, { myRole: a.projectRole }) });
    },
  });

  for (const [action, status] of [['archive', 'archived'], ['unarchive', 'active']] as const) {
    route(r, P, db, {
      method: 'post', path: `/projects/:projectId/${action}`, tag: 'Projects', auth: 'session', permission: 'project.archive',
      summary: `${action === 'archive' ? 'Archive' : 'Restore'} a project`, audit: [`project.${action}`],
      handler: async (req, res) => {
        const a = await requireProject(db, req, String(req.params.projectId), 'project.archive');
        await db.setProjectStatus(a.project.id, status, nowIso(), {
          by: a.by,
          audit: [auditRow(req, { action: `project.${action}`, orgId: a.project.org_id, projectId: a.project.id, targetType: 'project', targetId: a.project.id })],
        });
        res.json({ project: projectJson((await db.getProject(a.project.id))!, { myRole: a.projectRole }) });
      },
    });
  }

  route(r, P, db, {
    method: 'get', path: '/projects/:projectId/members', tag: 'Projects', auth: 'session', permission: 'project.read',
    summary: 'Project members',
    handler: async (req, res) => {
      const a = await requireProject(db, req, String(req.params.projectId), 'project.read');
      const rows = await db.listProjectMembers(a.project.id);
      res.json({ members: rows.map((m) => ({ userId: m.user_id, email: m.email, displayName: m.display_name, role: m.role, addedAt: m.created_at })) });
    },
  });

  route(r, P, db, {
    method: 'post', path: '/projects/:projectId/members', tag: 'Projects', auth: 'session', permission: 'project.member.manage',
    summary: 'Add an existing organization member to the project', audit: ['project.member.add'],
    body: z.object({ userId: z.uuid(), role: z.enum(PROJECT_ROLES) }).strict(),
    handler: async (req, res, { body }) => {
      const a = await requireProject(db, req, String(req.params.projectId), 'project.member.manage');
      const orgId = a.project.org_id;
      // Tenant boundary: only members of the owning organization can be added directly.
      const outsider = () => invalid('User is not a member of this organization; send an invitation instead');
      if (!(await orgRoleOf(db, orgId, body.userId))) throw outsider();
      if (body.role === 'owner' && a.projectRole !== 'owner' && a.orgRole !== 'owner') throw forbidden('project.owner');
      if (await db.getProjectRole(a.project.id, body.userId)) throw conflict('User is already a project member');
      let added: boolean;
      try {
        added = await db.addProjectMember(orgId, a.project.id, body.userId, body.role, nowIso(), {
          by: a.by,
          audit: [auditRow(req, { action: 'project.member.add', orgId, projectId: a.project.id, targetType: 'user', targetId: body.userId, metadata: { role: body.role } })],
          notify: [notificationRow(body.userId, { kind: 'project.member_added', title: `You were added to ${a.project.name} as ${body.role}`, orgId, projectId: a.project.id })],
        });
      } catch (err) {
        if (err instanceof DuplicateKeyError) throw conflict('User is already a project member');
        throw err;
      }
      if (!added) throw outsider();
      res.status(201).json({ userId: body.userId, role: body.role });
    },
  });

  route(r, P, db, {
    method: 'patch', path: '/projects/:projectId/members/:userId', tag: 'Projects', auth: 'session', permission: 'project.member.manage',
    summary: "Change a member's project role", audit: ['project.member.role_change'],
    body: z.object({ role: z.enum(PROJECT_ROLES) }).strict(),
    handler: async (req, res, { body }) => {
      const a = await requireProject(db, req, String(req.params.projectId), 'project.member.manage');
      const targetId = String(req.params.userId);
      const curRole = await db.getProjectRole(a.project.id, targetId);
      if (!curRole) throw notFound('Project member');
      const callerIsOwner = a.projectRole === 'owner' || a.orgRole === 'owner';
      if ((body.role === 'owner' || curRole === 'owner') && !callerIsOwner) throw forbidden('project.owner');
      assertMembershipChanged(await db.setProjectMemberRole(a.project.id, targetId, curRole, body.role, {
        by: a.by,
        audit: [auditRow(req, { action: 'project.member.role_change', orgId: a.project.org_id, projectId: a.project.id, targetType: 'user', targetId, metadata: { from: curRole, to: body.role } })],
      }), 'A project');
      res.json({ userId: targetId, role: body.role });
    },
  });

  route(r, P, db, {
    method: 'delete', path: '/projects/:projectId/members/:userId', tag: 'Projects', auth: 'session', permission: 'project.member.manage',
    summary: 'Remove a project member', audit: ['project.member.remove'],
    handler: async (req, res) => {
      const projectId = String(req.params.projectId);
      const targetId = String(req.params.userId);
      const isSelf = targetId === req.ctx.user!.id;
      const a = isSelf ? await projectAccess(db, req, projectId) : await requireProject(db, req, projectId, 'project.member.manage');
      const curRole = await db.getProjectRole(projectId, targetId);
      if (!curRole) throw notFound('Project member');
      if (curRole === 'owner' && !isSelf && a.projectRole !== 'owner' && a.orgRole !== 'owner') throw forbidden('project.owner');
      assertMembershipChanged(await db.removeProjectMember(projectId, targetId, curRole, {
        by: a.by,
        audit: [auditRow(req, { action: 'project.member.remove', orgId: a.project.org_id, projectId, targetType: 'user', targetId, metadata: { self: isSelf } })],
      }), 'A project');
      res.status(204).end();
    },
  });

  return r;
}
