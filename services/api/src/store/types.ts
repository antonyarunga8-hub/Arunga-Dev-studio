// Persistence boundary. Every database access in the API goes through this
// interface; there are two implementations (SQLite for local development and
// tests, MongoDB for hosted environments). Records keep the same snake_case
// field names in both stores so API responses are identical.

export type Row = Record<string, unknown>;

export interface UserRow {
  id: string; email: string; display_name: string; password_hash: string;
  platform_role: string | null; settings_json: string; status: string; created_at: string; updated_at: string;
}
export interface ProfileChanges { displayName?: string; settings?: Row }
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

/** Who asked for a change, and the roles that allowed it. */
export interface Caller {
  userId: string;
  platformRole?: string;
  org?: { id: string; role: string };
  project?: { id: string; role: string };
}

/**
 * Records saved in the same transaction as a change, and only if the change was
 * made: a change can never be stored without its audit entry.
 */
export interface Effects {
  /**
   * Checked first, in the same transaction: throws CallerChangedError, changing nothing, if the caller's
   * account is no longer active or any of these roles was changed or removed since they were read.
   */
  by?: Caller;
  audit?: AuditRow[];
  notify?: NotificationRow[];
  session?: SessionRow;
  /** The answer for retries: completes the claim made by `reserveIdempotency`. Throws ClaimLostError if it is gone. */
  replay?: IdempotencyRow;
}

/** Thrown by stores when a unique constraint is violated (mapped to HTTP 409). */
export class DuplicateKeyError extends Error {}

/** Thrown when a request's Idempotency-Key now belongs to another request. Nothing was changed. */
export class ClaimLostError extends Error {}

/** Thrown when `Effects.by` no longer holds (mapped to HTTP 404 if access was lost altogether, otherwise 409). */
export class CallerChangedError extends Error {
  lostAccess: boolean;
  constructor(lostAccess: boolean) {
    super('The caller no longer has the role the change was allowed for');
    this.lostAccess = lostAccess;
  }
}

/**
 * Result of changing or removing a membership. Nothing is written unless 'ok'.
 * - 'stale': the member no longer has the role the caller authorised against.
 * - 'last_owner': the change would leave the organization or project without an owner whose account is active.
 */
export type MembershipChange = 'ok' | 'stale' | 'last_owner';

export interface OrgRemoval {
  /** 'sole_project_owner': the member is the only owner of `projects`; nothing was changed. */
  result: MembershipChange | 'sole_project_owner';
  /** Projects the member was the only owner of. With 'ok', they were transferred. */
  projects: { id: string; name: string }[];
  revokedInvitations: number;
}

/** How long operational records are kept. */
export const RETENTION_DAYS = { requestLog: 30, idempotencyKeys: 2, auditEvents: 365 } as const;
export const retentionCutoff = (now: Date, kind: keyof typeof RETENTION_DAYS) =>
  new Date(now.getTime() - RETENTION_DAYS[kind] * 86_400_000).toISOString();
/** With at most `requestLogPerMinute` new entries between hourly purges, keeps the request log far below a small database's size. */
export const REQUEST_LOG_MAX_ROWS = 100_000;

export interface Store {
  readonly driver: 'sqlite' | 'mongodb';
  init(): Promise<void>;
  close(): Promise<void>;
  ping(): Promise<{ schemaVersion: number }>;

  // users
  getUserById(id: string): Promise<UserRow | null>;
  getUserByEmail(email: string): Promise<UserRow | null>;
  insertUser(u: UserRow, fx?: Effects): Promise<void>;
  /** Changes only the given fields, and only the given settings, so that overlapping updates are all kept. */
  updateUserProfile(id: string, changes: ProfileChanges, now: string, fx?: Effects): Promise<void>;
  /**
   * Sets the hash and revokes every other active session of the user, atomically. Returns false, changing
   * nothing, if the account is not active or its hash is no longer `verifiedHash`.
   */
  changePassword(userId: string, verifiedHash: string, hash: string, keepSessionId: string | null, now: string, fx?: Effects): Promise<boolean>;
  setPlatformRole(userId: string, role: string | null, now: string, fx?: Effects): Promise<void>;
  /** Changes the status if it is still `from`. Leaving 'active' also revokes every session and the pending invitations they sent. */
  setUserStatus(userId: string, from: string, to: string, now: string, fx?: Effects): Promise<boolean>;

  // sessions
  /**
   * Saves the session of someone who signed in. Returns false, changing nothing, if the account is not
   * active or its password hash is no longer `verifiedHash`, the one the password was checked against.
   */
  insertSession(s: SessionRow, verifiedHash: string, fx?: Effects): Promise<boolean>;
  findSessionByTokenHash(tokenHash: string): Promise<{ session: SessionRow; user: UserRow } | null>;
  touchSession(id: string, now: string): Promise<void>;
  revokeSession(id: string, now: string, fx?: Effects): Promise<void>;
  listActiveSessions(userId: string, now: string): Promise<SessionRow[]>;
  getActiveSessionOfUser(sessionId: string, userId: string): Promise<SessionRow | null>;

  // organizations
  listOrgsForUser(userId: string, activeOnly: boolean): Promise<(OrgRow & { my_role: string })[]>;
  getOrg(id: string): Promise<OrgRow | null>;
  orgSlugExists(slug: string): Promise<boolean>;
  createOrgWithOwner(org: OrgRow, ownerUserId: string, now: string, fx?: Effects): Promise<void>;
  updateOrgName(id: string, name: string, expectedVersion: number, now: string, fx?: Effects): Promise<boolean>;
  getOrgRole(orgId: string, userId: string): Promise<string | null>;
  listOrgMembers(orgId: string): Promise<MemberView[]>;
  /**
   * Checks the expected role and the last-owner rule atomically with the change. `revokeSent` also revokes
   * the member's pending invitations in that org that the new role may not send: all, or those for admins.
   */
  setOrgMemberRole(orgId: string, userId: string, expectedRole: string, role: string, fx?: Effects, revokeSent?: 'all' | 'admin'): Promise<MembershipChange>;
  /**
   * As setOrgMemberRole. In the same transaction it removes every project membership in that org and
   * revokes the pending invitations addressed to or sent by the member. If the member is the only owner
   * of a project, `transferTo` (who must be an organization owner) becomes its owner; without it nothing
   * is changed.
   */
  removeOrgMember(
    orgId: string, userId: string, expectedRole: string, opts: { now: string; transferTo?: string; by?: Caller },
    fx?: (removal: OrgRemoval) => Effects,
  ): Promise<OrgRemoval>;
  isEmailOrgMember(orgId: string, email: string): Promise<boolean>;

  // invitations
  /** Returns false, changing nothing, if the same invitation is already pending. */
  insertInvitation(i: InvitationRow, fx?: Effects): Promise<boolean>;
  getInvitation(id: string): Promise<InvitationRow | null>;
  getInvitationByTokenHash(hash: string): Promise<InvitationRow | null>;
  listOrgInvitations(orgId: string): Promise<InvitationRow[]>;
  revokePendingInvitation(id: string, orgId: string, fx?: Effects): Promise<boolean>;
  listPendingInvitationsForEmail(email: string, now: string): Promise<(InvitationRow & { org_name: string })[]>;
  /**
   * Adds memberships that do not exist yet (never changes existing roles) and marks accepted, atomically.
   * Returns false, changing nothing, if the invitation is no longer pending or has expired.
   */
  acceptInvitation(inv: InvitationRow, userId: string, now: string, fx?: Effects): Promise<boolean>;

  // projects
  listProjectsForUser(orgId: string, userId: string, orgWide: boolean, status: 'active' | 'archived' | 'all'): Promise<(ProjectRow & { my_role: string | null })[]>;
  getProject(id: string): Promise<ProjectRow | null>;
  projectSlugExists(orgId: string, slug: string): Promise<boolean>;
  /** Returns false, changing nothing, if the owner is not (or no longer) an organization member. */
  createProjectWithOwner(p: ProjectRow, ownerUserId: string, now: string, fx?: Effects): Promise<boolean>;
  updateProject(id: string, name: string, description: string, expectedVersion: number, now: string, fx?: Effects): Promise<boolean>;
  setProjectStatus(id: string, status: string, now: string, fx?: Effects): Promise<void>;
  getProjectRole(projectId: string, userId: string): Promise<string | null>;
  listProjectMembers(projectId: string): Promise<MemberView[]>;
  /** Returns false, changing nothing, if the user is not (or no longer) a member of the owning organization. */
  addProjectMember(orgId: string, projectId: string, userId: string, role: string, now: string, fx?: Effects): Promise<boolean>;
  /** Checks the expected role and the last-owner rule atomically with the change. */
  setProjectMemberRole(projectId: string, userId: string, expectedRole: string, role: string, fx?: Effects): Promise<MembershipChange>;
  removeProjectMember(projectId: string, userId: string, expectedRole: string, fx?: Effects): Promise<MembershipChange>;

  // audit
  insertAudit(e: AuditRow): Promise<void>;
  queryAudit(f: AuditFilter): Promise<(AuditRow & { actor_email: string | null })[]>;
  countAudit(f: { since: string; action?: string; outcome?: string }): Promise<number>;

  // notifications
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
  /**
   * Claims a key before the work starts (status 0 = in progress). Returns null when claimed, otherwise
   * the record that holds the key. An in-progress record created before `staleBefore` was left behind
   * by a stopped process and is taken over.
   */
  reserveIdempotency(r: IdempotencyRow, staleBefore: string): Promise<IdempotencyRow | null>;
  /** Gives the key back after a failed request. Does nothing if the claim was completed (`Effects.replay`). */
  releaseIdempotency(r: IdempotencyRow): Promise<void>;

  /**
   * Deletes records older than RETENTION_DAYS, and the oldest request-log entries above
   * `maxRequestLogRows` (default REQUEST_LOG_MAX_ROWS). Returns how many.
   */
  purgeExpired(now: Date, maxRequestLogRows?: number): Promise<Record<keyof typeof RETENTION_DAYS, number>>;

  // operational counts
  counts(now: string): Promise<{ users: number; organizations: number; projects: number; activeSessions: number }>;

  /** Test/migration support: equality-filtered read of a logical table. */
  debugFind(table: TableName, where?: Row): Promise<Row[]>;
  /** Migration support: number of records, and the records with the given ids (or key columns). */
  rawCount(table: TableName): Promise<number>;
  rawByKeys(table: TableName, keys: Row[]): Promise<Row[]>;
  /** Migration support: insert raw records into a logical table (used only by the SQLite→MongoDB migrator). */
  bulkInsertRaw(table: TableName, rows: Row[]): Promise<void>;
}

export const TABLES = [
  'users', 'sessions', 'organizations', 'org_members', 'projects', 'project_members',
  'invitations', 'audit_events', 'notifications', 'request_log', 'idempotency_keys',
] as const;
export type TableName = (typeof TABLES)[number];

/** Columns that identify a record. request_log has none: identical rows are allowed. */
export const KEYS: Record<Exclude<TableName, 'request_log'>, readonly string[]> = {
  users: ['id'], sessions: ['id'], organizations: ['id'], org_members: ['org_id', 'user_id'], projects: ['id'],
  project_members: ['project_id', 'user_id'], invitations: ['id'], audit_events: ['id'], notifications: ['id'],
  idempotency_keys: ['user_id', 'idem_key'],
};
