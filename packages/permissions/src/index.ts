// Shared RBAC definitions for Arunga Dev Studio (ADR-0005).
// Source: blueprint §3.1. Authorisation is always enforced server-side; clients
// use these only to decide which controls to show.

export const PERMISSIONS = [
  'org.read',
  'org.update',
  'org.member.manage',
  'org.invite',
  'project.read',
  'project.create',
  'project.update',
  'project.archive',
  'project.delete',
  'project.invite',
  'project.member.manage',
  'code.read',
  'code.write',
  'code.execute',
  'terminal.open',
  'terminal.execute',
  'ai.run',
  'ai.approve',
  'git.read',
  'git.commit',
  'git.push',
  'git.merge',
  'deployment.create',
  'deployment.approve',
  'billing.read',
  'billing.manage',
  'integration.manage',
  'audit.read',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const ORG_ROLES = ['owner', 'admin', 'member', 'billing', 'viewer'] as const;
export type OrgRole = (typeof ORG_ROLES)[number];

export const PROJECT_ROLES = ['owner', 'lead', 'developer', 'reviewer', 'stakeholder', 'partner'] as const;
export type ProjectRole = (typeof PROJECT_ROLES)[number];

export const PLATFORM_ROLES = ['platform_admin', 'support_engineer'] as const;
export type PlatformRole = (typeof PLATFORM_ROLES)[number];

const ALL_PROJECT: Permission[] = PERMISSIONS.filter((p) => !p.startsWith('org.') && !p.startsWith('billing.'));

/** Organisation-level permissions. */
export const ORG_ROLE_PERMISSIONS: Record<OrgRole, readonly Permission[]> = {
  owner: [...PERMISSIONS],
  admin: PERMISSIONS.filter((p) => p !== 'billing.manage'),
  member: ['org.read', 'project.create'],
  billing: ['org.read', 'billing.read', 'billing.manage'],
  viewer: ['org.read'],
};

/** Project-level permissions. Note: code.write never implies deployment.approve. */
export const PROJECT_ROLE_PERMISSIONS: Record<ProjectRole, readonly Permission[]> = {
  owner: ALL_PROJECT,
  lead: ALL_PROJECT.filter((p) => p !== 'project.delete'),
  developer: [
    'project.read', 'code.read', 'code.write', 'code.execute', 'terminal.open', 'terminal.execute',
    'ai.run', 'git.read', 'git.commit', 'git.push', 'deployment.create',
  ],
  reviewer: ['project.read', 'code.read', 'git.read', 'ai.approve'],
  stakeholder: ['project.read'],
  partner: ['project.read', 'code.read', 'code.write', 'git.read', 'git.commit', 'ai.run'],
};

/** Org roles whose permissions also apply to every project in the organisation. */
export const ORG_ROLES_WITH_PROJECT_AUTHORITY: readonly OrgRole[] = ['owner', 'admin'];

export function orgPermissions(role: OrgRole | null | undefined): Set<Permission> {
  return new Set(role ? ORG_ROLE_PERMISSIONS[role] : []);
}

export function projectPermissions(
  orgRole: OrgRole | null | undefined,
  projectRole: ProjectRole | null | undefined,
): Set<Permission> {
  const out = new Set<Permission>();
  if (projectRole) for (const p of PROJECT_ROLE_PERMISSIONS[projectRole]) out.add(p);
  if (orgRole && ORG_ROLES_WITH_PROJECT_AUTHORITY.includes(orgRole)) {
    for (const p of ORG_ROLE_PERMISSIONS[orgRole]) if (!p.startsWith('org.') && !p.startsWith('billing.')) out.add(p);
  }
  return out;
}

export function isOrgRole(v: unknown): v is OrgRole {
  return typeof v === 'string' && (ORG_ROLES as readonly string[]).includes(v);
}
export function isProjectRole(v: unknown): v is ProjectRole {
  return typeof v === 'string' && (PROJECT_ROLES as readonly string[]).includes(v);
}
