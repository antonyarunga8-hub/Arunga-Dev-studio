// Server-side authorisation helpers (ADR-0005). Every protected route resolves the
// caller's role against the specific resource. Resources the caller cannot see
// return 404 (no tenant enumeration); visible resources lacking a permission return 403.
import type { Request } from 'express';
import { orgPermissions, projectPermissions, isOrgRole, isProjectRole } from '@arunga/permissions';
import type { OrgRole, Permission, ProjectRole } from '@arunga/permissions';
import type { Caller, OrgRow, ProjectRow, Store } from '../store/types.ts';
import { AppError, forbidden, notFound } from '../lib/errors.ts';
import { audit } from './audit.ts';

export async function orgRoleOf(store: Store, orgId: string, userId: string): Promise<OrgRole | null> {
  const r = await store.getOrgRole(orgId, userId);
  return isOrgRole(r) ? r : null;
}

export async function projectRoleOf(store: Store, projectId: string, userId: string): Promise<ProjectRole | null> {
  const r = await store.getProjectRole(projectId, userId);
  return isProjectRole(r) ? r : null;
}

function uid(req: Request): string {
  if (!req.ctx.user) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required');
  return req.ctx.user.id;
}

export interface OrgAccess {
  org: OrgRow;
  role: OrgRole;
  perms: Set<Permission>;
  /** For the `by` effect of every change this access allows. */
  by: Caller;
}

export async function requireOrg(store: Store, req: Request, orgId: string, perm: Permission): Promise<OrgAccess> {
  const userId = uid(req);
  const org = await store.getOrg(orgId);
  const role = org ? await orgRoleOf(store, orgId, userId) : null;
  if (!org || !role) throw notFound('Organization');
  const perms = orgPermissions(role);
  if (!perms.has(perm)) {
    await audit(store, req, { action: 'authz.denied', outcome: 'denied', orgId, targetType: 'organization', targetId: orgId, metadata: { permission: perm } });
    throw forbidden(perm);
  }
  return { org, role, perms, by: { userId, org: { id: orgId, role } } };
}

export interface ProjectAccess {
  project: ProjectRow;
  orgRole: OrgRole | null;
  projectRole: ProjectRole | null;
  perms: Set<Permission>;
  /** For the `by` effect of every change this access allows. */
  by: Caller;
}

export async function projectAccess(store: Store, req: Request, projectId: string): Promise<ProjectAccess> {
  const userId = uid(req);
  const project = await store.getProject(projectId);
  if (!project) throw notFound('Project');
  const orgRole = await orgRoleOf(store, project.org_id, userId);
  // Project roles only count while the user is still a member of the owning org.
  const projectRole = orgRole ? await projectRoleOf(store, projectId, userId) : null;
  const perms = projectPermissions(orgRole, projectRole);
  if (perms.size === 0) throw notFound('Project');
  const by: Caller = {
    userId,
    ...(orgRole ? { org: { id: project.org_id, role: orgRole } } : {}),
    ...(projectRole ? { project: { id: projectId, role: projectRole } } : {}),
  };
  return { project, orgRole, projectRole, perms, by };
}

export async function requireProject(store: Store, req: Request, projectId: string, perm: Permission): Promise<ProjectAccess> {
  const access = await projectAccess(store, req, projectId);
  if (!access.perms.has(perm)) {
    await audit(store, req, {
      action: 'authz.denied', outcome: 'denied', orgId: access.project.org_id, projectId,
      targetType: 'project', targetId: projectId, metadata: { permission: perm },
    });
    throw forbidden(perm);
  }
  return access;
}
