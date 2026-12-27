// Persistence boundary. Every database access in the API goes through this
// interface; there are two implementations (SQLite for local development and
// tests, MongoDB for hosted environments). Records keep the same snake_case
// field names in both stores so API responses are identical.

export type Row = Record<string, unknown>;

export interface UserRow {
  id: string; email: string; display_name: string; password_hash: string;
  platform_role: string | null; settings_json: string; status: string; created_at: string; updated_at: string;
}
export interface SessionRow {
  id: string; user_id: string; token_hash: string; csrf_token: string; user_agent: string | null; ip: string | null;
  created_at: string; last_seen_at: string; expires_at: string; revoked_at: string | null;
}
export interface OrgRow { id: string; name: string; slug: string; status: string; created_by: string; created_at: string; updated_at: string; version: number }
export interface ProjectRow {
  id: string; org_id: string; name: string; slug: string; description: string; status: string;
  created_by: string; created_at: string; updated_at: string; version: number;
}
export interface InvitationRow {
  id: string; org_id: string; project_id: string | null; email: string; org_role: string; project_role: string | null;
  token_hash: string; status: string; invited_by: string; created_at: string; expires_at: string;
  accepted_by: string | null; accepted_at: string | null;
}
export interface AuditRow {
  id: string; occurred_at: string; actor_user_id: string | null; org_id: string | null; project_id: string | null;
  action: string; target_type: string | null; target_id: string | null; outcome: string; request_id: string | null;
  ip: string | null; metadata_json: string;
}
export interface NotificationRow {
  id: string; user_id: string; kind: string; title: string; body: string; link: string | null;
  org_id: string | null; project_id: string | null; created_at: string; read_at: string | null;
}
export interface RequestLogRow {
  request_id: string; occurred_at: string; method: string; route: string; path: string; status: number;
  duration_ms: number; user_id: string | null; error_code: string | null; ip: string | null;
}
export interface IdempotencyRow {
  user_id: string; idem_key: string; method: string; path: string; request_hash: string; status: number; response_json: string; created_at: string;
}
export interface MemberView { user_id: string; email: string; display_name: string; role: string; created_at: string }

export interface AuditFilter {
  orgId?: string; projectId?: string; action?: string; outcome?: string; actorUserId?: string;
  requestId?: string; before?: string; limit: number; ascending?: boolean;
}
export interface RequestLogFilter {
  requestId?: string; userId?: string; routeContains?: string; method?: string;
  statusMin?: number; statusMax?: number; errorCode?: string; from?: string; to?: string; limit: number;
}

/** Thrown by stores when a unique constraint is violated (mapped to HTTP 409). */
export class DuplicateKeyError extends Error {}

/**
 * Result of changing or removing a membership. Nothing is written unless 'ok'.
 * - 'stale': the member no longer has the role the caller authorised against.
 * - 'last_owner': the change would leave the organization or project without an owner.
 */
export type MembershipChange = 'ok' | 'stale' | 'last_owner';

export interface Store {
  readonly driver: 'sqlite' | 'mongodb';
  init(): Promise<void>;
  close(): Promise<void>;
  ping(): Promise<{ schemaVersion: number }>;

  // users
  getUserById(id: string): Promise<UserRow | null>;
  getUserByEmail(email: string): Promise<UserRow | null>;
  insertUser(u: UserRow): Promise<void>;
  updateUserProfile(id: string, displayName: string, settingsJson: string, now: string): Promise<void>;
  /** Sets the hash and revokes every other active session of the user, atomically. */
  changePassword(userId: string, hash: string, keepSessionId: string | null, now: string): Promise<void>;
  setPlatformRole(userId: string, role: string | null, now: string): Promise<void>;

  // sessions
  insertSession(s: SessionRow): Promise<void>;
  findSessionByTokenHash(tokenHash: string): Promise<{ session: SessionRow; user: UserRow } | null>;
  touchSession(id: string, now: string): Promise<void>;
  revokeSession(id: string, now: string): Promise<void>;
  listActiveSessions(userId: string, now: string): Promise<SessionRow[]>;
  getActiveSessionOfUser(sessionId: string, userId: string): Promise<SessionRow | null>;

  // organizations
  listOrgsForUser(userId: string, activeOnly: boolean): Promise<(OrgRow & { my_role: string })[]>;
  getOrg(id: string): Promise<OrgRow | null>;
  orgSlugExists(slug: string): Promise<boolean>;
  createOrgWithOwner(org: OrgRow, ownerUserId: string, now: string): Promise<void>;
  updateOrgName(id: string, name: string, expectedVersion: number, now: string): Promise<boolean>;
  getOrgRole(orgId: string, userId: string): Promise<string | null>;
  listOrgMembers(orgId: string): Promise<MemberView[]>;
  /** Checks the expected role and the last-owner rule atomically with the change. */
  setOrgMemberRole(orgId: string, userId: string, expectedRole: string, role: string): Promise<MembershipChange>;
  /** As setOrgMemberRole; also removes every project membership in that org. */
  removeOrgMember(orgId: string, userId: string, expectedRole: string): Promise<MembershipChange>;
  isEmailOrgMember(orgId: string, email: string): Promise<boolean>;

  // invitations
  pendingInvitationExists(orgId: string, email: string, projectId: string | null, now: string): Promise<boolean>;
  insertInvitation(i: InvitationRow): Promise<void>;
  getInvitation(id: string): Promise<InvitationRow | null>;
  getInvitationByTokenHash(hash: string): Promise<InvitationRow | null>;
  listOrgInvitations(orgId: string): Promise<InvitationRow[]>;
  revokePendingInvitation(id: string, orgId: string): Promise<boolean>;
  listPendingInvitationsForEmail(email: string, now: string): Promise<(InvitationRow & { org_name: string })[]>;
  /**
   * Adds memberships that do not exist yet (never changes existing roles) and marks accepted, atomically.
   * Returns false, changing nothing, if the invitation is no longer pending or has expired.
   */
  acceptInvitation(inv: InvitationRow, userId: string, now: string): Promise<boolean>;

  // projects
  listProjectsForUser(orgId: string, userId: string, orgWide: boolean, status: 'active' | 'archived' | 'all'): Promise<(ProjectRow & { my_role: string | null })[]>;
  getProject(id: string): Promise<ProjectRow | null>;
  projectSlugExists(orgId: string, slug: string): Promise<boolean>;
  createProjectWithOwner(p: ProjectRow, ownerUserId: string, now: string): Promise<void>;
  updateProject(id: string, name: string, description: string, expectedVersion: number, now: string): Promise<boolean>;
  setProjectStatus(id: string, status: string, now: string): Promise<void>;
  getProjectRole(projectId: string, userId: string): Promise<string | null>;
  listProjectMembers(projectId: string): Promise<MemberView[]>;
  addProjectMember(projectId: string, userId: string, role: string, now: string): Promise<void>;
  /** Checks the expected role and the last-owner rule atomically with the change. */
  setProjectMemberRole(projectId: string, userId: string, expectedRole: string, role: string): Promise<MembershipChange>;
  removeProjectMember(projectId: string, userId: string, expectedRole: string): Promise<MembershipChange>;

  // audit
  insertAudit(e: AuditRow): Promise<void>;
  queryAudit(f: AuditFilter): Promise<(AuditRow & { actor_email: string | null })[]>;
  countAudit(f: { since: string; action?: string; outcome?: string }): Promise<number>;

  // notifications
  insertNotification(n: NotificationRow): Promise<void>;
  listNotifications(userId: string, unreadOnly: boolean, limit: number): Promise<NotificationRow[]>;
  countUnreadNotifications(userId: string): Promise<number>;
  markNotificationRead(id: string, userId: string, now: string): Promise<boolean>;
  markAllNotificationsRead(userId: string, now: string): Promise<void>;

  // request log
  insertRequestLog(r: RequestLogRow): Promise<void>;
  queryRequestLog(f: RequestLogFilter): Promise<(RequestLogRow & { user_email: string | null })[]>;
  requestLogDurationsSince(since: string): Promise<{ status: number; duration_ms: number; error_code: string | null }[]>;

  // idempotency
  getIdempotency(userId: string, key: string): Promise<IdempotencyRow | null>;
  putIdempotency(r: IdempotencyRow): Promise<void>;

  // operational counts
  counts(now: string): Promise<{ users: number; organizations: number; projects: number; activeSessions: number }>;

  /** Test/migration support: equality-filtered read of a logical table. */
  debugFind(table: TableName, where?: Row): Promise<Row[]>;
  /** Migration support: insert raw records into a logical table (used only by the SQLite→MongoDB migrator). */
  bulkInsertRaw(table: TableName, rows: Row[]): Promise<void>;
}

export const TABLES = [
  'users', 'sessions', 'organizations', 'org_members', 'projects', 'project_members',
  'invitations', 'audit_events', 'notifications', 'request_log', 'idempotency_keys',
] as const;
export type TableName = (typeof TABLES)[number];
