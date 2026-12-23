import { Router } from 'express';
import { z } from 'zod';
import { PROJECT_ROLES } from '@arunga/permissions';
import { all, one, run, tx } from '../db/database.ts';
import type { Services } from '../lib/context.ts';
import { newId, nowIso } from '../lib/crypto.ts';
import { AppError, conflict, forbidden, invalid, notFound } from '../lib/errors.ts';
import { route } from '../lib/route.ts';
import { SLUG_RE, slugify } from '../lib/slug.ts';
import { orgRoleOf, projectAccess, requireOrg, requireProject } from './access.ts';
import { audit } from './audit.ts';
import { notify } from './users.ts';

function projectJson(p: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    id: p.id, orgId: p.org_id, name: p.name, slug: p.slug, description: p.description, status: p.status,
    createdBy: p.created_by, createdAt: p.created_at, updatedAt: p.updated_at, version: p.version, ...extra,
  };
}

export function projectsRouter(s: Services): Router {
  const r = Router();
  const P = '/api/v1';
  const db = s.db;

  route(r, P, db, {
    method: 'get', path: '/projects', tag: 'Projects', auth: 'session',
    summary: 'Projects in an organization that I can access',
    query: z.object({ orgId: z.uuid(), status: z.enum(['active', 'archived', 'all']).default('active') }),
    handler: (req, res, { query }) => {
      const a = requireOrg(db, req, query.orgId, 'org.read');
      const orgWide = a.role === 'owner' || a.role === 'admin';
      const statusSql = query.status === 'all' ? '' : 'AND p.status = ?';
      const statusParams = query.status === 'all' ? [] : [query.status];
      const rows = orgWide
        ? all(db, `SELECT p.*, pm.role AS my_role FROM projects p LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ? WHERE p.org_id = ? ${statusSql} ORDER BY p.updated_at DESC`, req.ctx.user!.id, query.orgId, ...statusParams)
        : all(db, `SELECT p.*, pm.role AS my_role FROM projects p JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ? WHERE p.org_id = ? ${statusSql} ORDER BY p.updated_at DESC`, req.ctx.user!.id, query.orgId, ...statusParams);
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
    handler: (req, res, { body }) => {
      requireOrg(db, req, body.orgId, 'project.create');
      const slug = body.slug ?? slugify(body.name);
      if (one(db, 'SELECT id FROM projects WHERE org_id = ? AND slug = ?', body.orgId, slug)) {
        throw conflict('A project with this slug already exists in the organization', { field: 'slug' });
      }
      const id = newId();
      const now = nowIso();
      tx(db, () => {
        run(db, 'INSERT INTO projects (id, org_id, name, slug, description, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
          id, body.orgId, body.name, slug, body.description, req.ctx.user!.id, now, now);
        run(db, 'INSERT INTO project_members (project_id, user_id, role, created_at) VALUES (?,?,?,?)', id, req.ctx.user!.id, 'owner', now);
      });
      audit(db, req, { action: 'project.create', orgId: body.orgId, projectId: id, targetType: 'project', targetId: id, metadata: { name: body.name, slug } });
      res.status(201).json({ project: projectJson(one(db, 'SELECT * FROM projects WHERE id = ?', id)!, { myRole: 'owner' }) });
    },
  });

  route(r, P, db, {
    method: 'get', path: '/projects/:projectId', tag: 'Projects', auth: 'session', permission: 'project.read',
    summary: 'Project details and my effective permissions',
    handler: (req, res) => {
      const a = requireProject(db, req, String(req.params.projectId), 'project.read');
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
    handler: (req, res, { body }) => {
      const a = requireProject(db, req, String(req.params.projectId), 'project.update');
      if (a.project.status === 'archived') throw conflict('Archived projects are read-only; unarchive first');
      const info = run(
        db,
        'UPDATE projects SET name = ?, description = ?, version = version + 1, updated_at = ? WHERE id = ? AND version = ?',
        body.name ?? a.project.name, body.description ?? a.project.description, nowIso(), a.project.id, body.version,
      );
      if (Number(info.changes) === 0) throw new AppError(409, 'VERSION_CONFLICT', 'Project was modified by someone else; reload and retry');
      audit(db, req, { action: 'project.update', orgId: String(a.project.org_id), projectId: String(a.project.id), targetType: 'project', targetId: String(a.project.id), metadata: { fields: Object.keys(body).filter((k) => k !== 'version') } });
      res.json({ project: projectJson(one(db, 'SELECT * FROM projects WHERE id = ?', a.project.id)!, { myRole: a.projectRole }) });
    },
  });

  for (const [action, status] of [['archive', 'archived'], ['unarchive', 'active']] as const) {
    route(r, P, db, {
      method: 'post', path: `/projects/:projectId/${action}`, tag: 'Projects', auth: 'session', permission: 'project.archive',
      summary: `${action === 'archive' ? 'Archive' : 'Restore'} a project`, audit: [`project.${action}`],
      handler: (req, res) => {
        const a = requireProject(db, req, String(req.params.projectId), 'project.archive');
        run(db, 'UPDATE projects SET status = ?, version = version + 1, updated_at = ? WHERE id = ?', status, nowIso(), a.project.id);
        audit(db, req, { action: `project.${action}`, orgId: String(a.project.org_id), projectId: String(a.project.id), targetType: 'project', targetId: String(a.project.id) });
        res.json({ project: projectJson(one(db, 'SELECT * FROM projects WHERE id = ?', a.project.id)!, { myRole: a.projectRole }) });
      },
    });
  }

  route(r, P, db, {
    method: 'get', path: '/projects/:projectId/members', tag: 'Projects', auth: 'session', permission: 'project.read',
    summary: 'Project members',
    handler: (req, res) => {
      const a = requireProject(db, req, String(req.params.projectId), 'project.read');
      const rows = all(db, 'SELECT u.id, u.email, u.display_name, pm.role, pm.created_at FROM project_members pm JOIN users u ON u.id = pm.user_id WHERE pm.project_id = ? ORDER BY u.display_name', a.project.id);
      res.json({ members: rows.map((m) => ({ userId: m.id, email: m.email, displayName: m.display_name, role: m.role, addedAt: m.created_at })) });
    },
  });

  route(r, P, db, {
    method: 'post', path: '/projects/:projectId/members', tag: 'Projects', auth: 'session', permission: 'project.member.manage',
    summary: 'Add an existing organization member to the project', audit: ['project.member.add'],
    body: z.object({ userId: z.uuid(), role: z.enum(PROJECT_ROLES) }).strict(),
    handler: (req, res, { body }) => {
      const a = requireProject(db, req, String(req.params.projectId), 'project.member.manage');
      const orgId = String(a.project.org_id);
      // Tenant boundary: only members of the owning organization can be added directly.
      if (!orgRoleOf(db, orgId, body.userId)) throw invalid('User is not a member of this organization; send an invitation instead');
      if (body.role === 'owner' && a.projectRole !== 'owner' && a.orgRole !== 'owner') throw forbidden('project.owner');
      if (one(db, 'SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ?', a.project.id, body.userId)) throw conflict('User is already a project member');
      run(db, 'INSERT INTO project_members (project_id, user_id, role, created_at) VALUES (?,?,?,?)', a.project.id, body.userId, body.role, nowIso());
      audit(db, req, { action: 'project.member.add', orgId, projectId: String(a.project.id), targetType: 'user', targetId: body.userId, metadata: { role: body.role } });
      notify(db, body.userId, { kind: 'project.member_added', title: `You were added to ${a.project.name} as ${body.role}`, orgId, projectId: String(a.project.id) });
      res.status(201).json({ userId: body.userId, role: body.role });
    },
  });

  route(r, P, db, {
    method: 'patch', path: '/projects/:projectId/members/:userId', tag: 'Projects', auth: 'session', permission: 'project.member.manage',
    summary: "Change a member's project role", audit: ['project.member.role_change'],
    body: z.object({ role: z.enum(PROJECT_ROLES) }).strict(),
    handler: (req, res, { body }) => {
      const a = requireProject(db, req, String(req.params.projectId), 'project.member.manage');
      const targetId = String(req.params.userId);
      const cur = one<{ role: string }>(db, 'SELECT role FROM project_members WHERE project_id = ? AND user_id = ?', a.project.id, targetId);
      if (!cur) throw notFound('Project member');
      const callerIsOwner = a.projectRole === 'owner' || a.orgRole === 'owner';
      if ((body.role === 'owner' || cur.role === 'owner') && !callerIsOwner) throw forbidden('project.owner');
      if (cur.role === 'owner' && body.role !== 'owner') assertNotLastProjectOwner(String(a.project.id));
      run(db, 'UPDATE project_members SET role = ? WHERE project_id = ? AND user_id = ?', body.role, a.project.id, targetId);
      audit(db, req, { action: 'project.member.role_change', orgId: String(a.project.org_id), projectId: String(a.project.id), targetType: 'user', targetId, metadata: { from: cur.role, to: body.role } });
      res.json({ userId: targetId, role: body.role });
    },
  });

  route(r, P, db, {
    method: 'delete', path: '/projects/:projectId/members/:userId', tag: 'Projects', auth: 'session', permission: 'project.member.manage',
    summary: 'Remove a project member', audit: ['project.member.remove'],
    handler: (req, res) => {
      const projectId = String(req.params.projectId);
      const targetId = String(req.params.userId);
      const isSelf = targetId === req.ctx.user!.id;
      const a = isSelf ? projectAccess(db, req, projectId) : requireProject(db, req, projectId, 'project.member.manage');
      const cur = one<{ role: string }>(db, 'SELECT role FROM project_members WHERE project_id = ? AND user_id = ?', projectId, targetId);
      if (!cur) throw notFound('Project member');
      if (cur.role === 'owner') {
        if (!isSelf && a.projectRole !== 'owner' && a.orgRole !== 'owner') throw forbidden('project.owner');
        assertNotLastProjectOwner(projectId);
      }
      run(db, 'DELETE FROM project_members WHERE project_id = ? AND user_id = ?', projectId, targetId);
      audit(db, req, { action: 'project.member.remove', orgId: String(a.project.org_id), projectId, targetType: 'user', targetId, metadata: { self: isSelf } });
      res.status(204).end();
    },
  });

  function assertNotLastProjectOwner(projectId: string) {
    const c = one<{ c: number }>(db, "SELECT COUNT(*) AS c FROM project_members WHERE project_id = ? AND role = 'owner'", projectId)!;
    if (Number(c.c) <= 1) throw conflict('A project must keep at least one owner');
  }

  return r;
}
