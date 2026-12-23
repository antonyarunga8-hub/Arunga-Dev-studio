// Server-side authorisation helpers (ADR-0005). Every protected route resolves the
// caller's role against the specific resource. Resources the caller cannot see
// return 404 (no tenant enumeration); visible resources lacking a permission return 403.
import type { Request } from 'express';
import { orgPermissions, projectPermissions, isOrgRole, isProjectRole } from '@arunga/permissions';
import type { OrgRole, Permission, ProjectRole } from '@arunga/permissions';
import { one } from '../db/database.ts';
import type { Db, Row } from '../db/database.ts';
import { AppError, forbidden, notFound } from '../lib/errors.ts';
import { audit } from './audit.ts';

export function orgRoleOf(db: Db, orgId: string, userId: string): OrgRole | null {
  const r = one<{ role: string }>(db, 'SELECT role FROM org_members WHERE org_id = ? AND user_id = ?', orgId, userId);
  return r && isOrgRole(r.role) ? r.role : null;
}

export function projectRoleOf(db: Db, projectId: string, userId: string): ProjectRole | null {
  const r = one<{ role: string }>(db, 'SELECT role FROM project_members WHERE project_id = ? AND user_id = ?', projectId, userId);
  return r && isProjectRole(r.role) ? r.role : null;
}

function uid(req: Request): string {
  if (!req.ctx.user) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required');
  return req.ctx.user.id;
}

export interface OrgAccess {
  org: Row;
  role: OrgRole;
  perms: Set<Permission>;
}

export function requireOrg(db: Db, req: Request, orgId: string, perm: Permission): OrgAccess {
  const userId = uid(req);
  const org = one(db, 'SELECT * FROM organizations WHERE id = ?', orgId);
  const role = org ? orgRoleOf(db, orgId, userId) : null;
  if (!org || !role) throw notFound('Organization');
  const perms = orgPermissions(role);
  if (!perms.has(perm)) {
    audit(db, req, { action: 'authz.denied', outcome: 'denied', orgId, targetType: 'organization', targetId: orgId, metadata: { permission: perm } });
    throw forbidden(perm);
  }
  return { org, role, perms };
}

export interface ProjectAccess {
  project: Row;
  orgRole: OrgRole | null;
  projectRole: ProjectRole | null;
  perms: Set<Permission>;
}

export function projectAccess(db: Db, req: Request, projectId: string): ProjectAccess {
  const userId = uid(req);
  const project = one(db, 'SELECT * FROM projects WHERE id = ?', projectId);
  if (!project) throw notFound('Project');
  const orgRole = orgRoleOf(db, String(project.org_id), userId);
  // Project roles only count while the user is still a member of the owning org.
  const projectRole = orgRole ? projectRoleOf(db, projectId, userId) : null;
  const perms = projectPermissions(orgRole, projectRole);
  if (perms.size === 0) throw notFound('Project');
  return { project, orgRole, projectRole, perms };
}

export function requireProject(db: Db, req: Request, projectId: string, perm: Permission): ProjectAccess {
  const access = projectAccess(db, req, projectId);
  if (!access.perms.has(perm)) {
    audit(db, req, {
      action: 'authz.denied', outcome: 'denied', orgId: String(access.project.org_id), projectId,
      targetType: 'project', targetId: projectId, metadata: { permission: perm },
    });
    throw forbidden(perm);
  }
  return access;
}
