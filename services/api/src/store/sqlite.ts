// SQLite implementation of Store (local development and tests). Uses the
// existing migration-managed schema in src/db; the on-disk file is untouched
// apart from normal application writes.
import { all, one, openDatabase, run, tx } from '../db/database.ts';
import type { Db } from '../db/database.ts';
import { DuplicateKeyError, TABLES } from './types.ts';
import type {
  AuditFilter, AuditRow, IdempotencyRow, InvitationRow, MembershipChange, MemberView, NotificationRow, OrgRow, ProjectRow,
  RequestLogFilter, RequestLogRow, Row, SessionRow, Store, TableName, UserRow,
} from './types.ts';

function wrap<T>(fn: () => T): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (err) {
    if (err instanceof Error && /UNIQUE constraint failed/.test(err.message)) return Promise.reject(new DuplicateKeyError(err.message));
    return Promise.reject(err);
  }
}

const cols = (r: Row) => Object.keys(r);
function insert(db: Db, table: string, r: Row, orIgnore = false) {
  const c = cols(r);
  run(db, `INSERT ${orIgnore ? 'OR IGNORE ' : ''}INTO ${table} (${c.join(', ')}) VALUES (${c.map(() => '?').join(', ')})`, ...c.map((k) => r[k]));
}

export class SqliteStore implements Store {
  readonly driver = 'sqlite' as const;
  db: Db;
  constructor(path: string) {
    this.db = openDatabase(path);
  }
  async init() { /* migrations run in openDatabase */ }
  async close() { this.db.close(); }
  ping() {
    return wrap(() => ({ schemaVersion: Number(one<{ v: number }>(this.db, 'SELECT MAX(id) AS v FROM schema_migrations')?.v ?? 0) }));
  }

  /** Runs `apply` in one transaction with the expected-role and last-owner checks. */
  private changeMembership(
    scope: { table: 'org_members'; key: 'org_id' } | { table: 'project_members'; key: 'project_id' },
    scopeId: string, userId: string, expectedRole: string, nextRole: string | null, apply: () => void,
  ): Promise<MembershipChange> {
    return wrap(() => tx(this.db, () => {
      const current = one<{ role: string }>(this.db, `SELECT role FROM ${scope.table} WHERE ${scope.key} = ? AND user_id = ?`, scopeId, userId);
      if (current?.role !== expectedRole) return 'stale';
      if (expectedRole === 'owner' && nextRole !== 'owner') {
        const owners = Number(one<{ c: number }>(this.db, `SELECT COUNT(*) AS c FROM ${scope.table} WHERE ${scope.key} = ? AND role = 'owner'`, scopeId)!.c);
        if (owners <= 1) return 'last_owner';
      }
      apply();
      return 'ok';
    }));
  }

  // ---- users
  getUserById(id: string) { return wrap(() => one<UserRow>(this.db, 'SELECT * FROM users WHERE id = ?', id) ?? null); }
  getUserByEmail(email: string) { return wrap(() => one<UserRow>(this.db, 'SELECT * FROM users WHERE email = ?', email) ?? null); }
  insertUser(u: UserRow) { return wrap(() => insert(this.db, 'users', { ...u })); }
  updateUserProfile(id: string, displayName: string, settingsJson: string, now: string) {
    return wrap(() => { run(this.db, 'UPDATE users SET display_name = ?, settings_json = ?, updated_at = ? WHERE id = ?', displayName, settingsJson, now, id); });
  }
  changePassword(userId: string, hash: string, keepSessionId: string | null, now: string) {
    return wrap(() => tx(this.db, () => {
      run(this.db, 'UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', hash, now, userId);
      run(this.db, 'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id IS NOT ? AND revoked_at IS NULL', now, userId, keepSessionId);
    }));
  }
  setPlatformRole(userId: string, role: string | null, now: string) {
    return wrap(() => { run(this.db, 'UPDATE users SET platform_role = ?, updated_at = ? WHERE id = ?', role, now, userId); });
  }

  // ---- sessions
  insertSession(s: SessionRow) { return wrap(() => insert(this.db, 'sessions', { ...s })); }
  findSessionByTokenHash(tokenHash: string) {
    return wrap(() => {
      const session = one<SessionRow>(this.db, 'SELECT * FROM sessions WHERE token_hash = ?', tokenHash);
      if (!session) return null;
      const user = one<UserRow>(this.db, 'SELECT * FROM users WHERE id = ?', session.user_id);
      return user ? { session, user } : null;
    });
  }
  touchSession(id: string, now: string) { return wrap(() => { run(this.db, 'UPDATE sessions SET last_seen_at = ? WHERE id = ?', now, id); }); }
  revokeSession(id: string, now: string) { return wrap(() => { run(this.db, 'UPDATE sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?', now, id); }); }
  listActiveSessions(userId: string, now: string) {
    return wrap(() => all<SessionRow>(this.db, 'SELECT * FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY last_seen_at DESC', userId, now));
  }
  getActiveSessionOfUser(sessionId: string, userId: string) {
    return wrap(() => one<SessionRow>(this.db, 'SELECT * FROM sessions WHERE id = ? AND user_id = ? AND revoked_at IS NULL', sessionId, userId) ?? null);
  }

  // ---- organizations
  listOrgsForUser(userId: string, activeOnly: boolean) {
    return wrap(() => all<OrgRow & { my_role: string }>(
      this.db,
      `SELECT o.*, m.role AS my_role FROM org_members m JOIN organizations o ON o.id = m.org_id
       WHERE m.user_id = ? ${activeOnly ? "AND o.status = 'active'" : ''} ORDER BY o.name`,
      userId,
    ));
  }
  getOrg(id: string) { return wrap(() => one<OrgRow>(this.db, 'SELECT * FROM organizations WHERE id = ?', id) ?? null); }
  orgSlugExists(slug: string) { return wrap(() => !!one(this.db, 'SELECT 1 FROM organizations WHERE slug = ?', slug)); }
  createOrgWithOwner(org: OrgRow, ownerUserId: string, now: string) {
    return wrap(() => tx(this.db, () => {
      insert(this.db, 'organizations', { ...org });
      insert(this.db, 'org_members', { org_id: org.id, user_id: ownerUserId, role: 'owner', created_at: now });
    }));
  }
  updateOrgName(id: string, name: string, expectedVersion: number, now: string) {
    return wrap(() => Number(run(this.db, 'UPDATE organizations SET name = ?, version = version + 1, updated_at = ? WHERE id = ? AND version = ?', name, now, id, expectedVersion).changes) > 0);
  }
  getOrgRole(orgId: string, userId: string) {
    return wrap(() => one<{ role: string }>(this.db, 'SELECT role FROM org_members WHERE org_id = ? AND user_id = ?', orgId, userId)?.role ?? null);
  }
  listOrgMembers(orgId: string) {
    return wrap(() => all<MemberView>(this.db, 'SELECT u.id AS user_id, u.email, u.display_name, m.role, m.created_at FROM org_members m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? ORDER BY u.display_name', orgId));
  }
  setOrgMemberRole(orgId: string, userId: string, expectedRole: string, role: string) {
    return this.changeMembership({ table: 'org_members', key: 'org_id' }, orgId, userId, expectedRole, role, () => {
      run(this.db, 'UPDATE org_members SET role = ? WHERE org_id = ? AND user_id = ?', role, orgId, userId);
    });
  }
  removeOrgMember(orgId: string, userId: string, expectedRole: string) {
    return this.changeMembership({ table: 'org_members', key: 'org_id' }, orgId, userId, expectedRole, null, () => {
      run(this.db, 'DELETE FROM project_members WHERE user_id = ? AND project_id IN (SELECT id FROM projects WHERE org_id = ?)', userId, orgId);
      run(this.db, 'DELETE FROM org_members WHERE org_id = ? AND user_id = ?', orgId, userId);
    });
  }
  isEmailOrgMember(orgId: string, email: string) {
    return wrap(() => !!one(this.db, 'SELECT 1 FROM org_members m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? AND u.email = ?', orgId, email));
  }

  // ---- invitations
  pendingInvitationExists(orgId: string, email: string, projectId: string | null, now: string) {
    return wrap(() => !!one(this.db, "SELECT 1 FROM invitations WHERE org_id = ? AND email = ? AND status = 'pending' AND expires_at > ? AND COALESCE(project_id,'') = ?", orgId, email, now, projectId ?? ''));
  }
  insertInvitation(i: InvitationRow) { return wrap(() => insert(this.db, 'invitations', { ...i })); }
  getInvitation(id: string) { return wrap(() => one<InvitationRow>(this.db, 'SELECT * FROM invitations WHERE id = ?', id) ?? null); }
  getInvitationByTokenHash(hash: string) { return wrap(() => one<InvitationRow>(this.db, 'SELECT * FROM invitations WHERE token_hash = ?', hash) ?? null); }
  listOrgInvitations(orgId: string) { return wrap(() => all<InvitationRow>(this.db, 'SELECT * FROM invitations WHERE org_id = ? ORDER BY created_at DESC', orgId)); }
  revokePendingInvitation(id: string, orgId: string) {
    return wrap(() => Number(run(this.db, "UPDATE invitations SET status = 'revoked' WHERE id = ? AND org_id = ? AND status = 'pending'", id, orgId).changes) > 0);
  }
  listPendingInvitationsForEmail(email: string, now: string) {
    return wrap(() => all<InvitationRow & { org_name: string }>(
      this.db,
      `SELECT i.*, o.name AS org_name FROM invitations i JOIN organizations o ON o.id = i.org_id
       WHERE i.email = ? AND i.status = 'pending' AND i.expires_at > ? ORDER BY i.created_at DESC`,
      email, now,
    ));
  }
  acceptInvitation(inv: InvitationRow, userId: string, now: string) {
    return wrap(() => tx(this.db, () => {
      const claimed = run(this.db, "UPDATE invitations SET status = 'accepted', accepted_by = ?, accepted_at = ? WHERE id = ? AND status = 'pending' AND expires_at > ?", userId, now, inv.id, now);
      if (Number(claimed.changes) === 0) return false;
      insert(this.db, 'org_members', { org_id: inv.org_id, user_id: userId, role: inv.org_role, created_at: now }, true);
      if (inv.project_id && inv.project_role) {
        insert(this.db, 'project_members', { project_id: inv.project_id, user_id: userId, role: inv.project_role, created_at: now }, true);
      }
      return true;
    }));
  }

  // ---- projects
  listProjectsForUser(orgId: string, userId: string, orgWide: boolean, status: 'active' | 'archived' | 'all') {
    return wrap(() => {
      const statusSql = status === 'all' ? '' : 'AND p.status = ?';
      const params = status === 'all' ? [] : [status];
      const join = orgWide ? 'LEFT JOIN' : 'JOIN';
      return all<ProjectRow & { my_role: string | null }>(
        this.db,
        `SELECT p.*, pm.role AS my_role FROM projects p ${join} project_members pm ON pm.project_id = p.id AND pm.user_id = ?
         WHERE p.org_id = ? ${statusSql} ORDER BY p.updated_at DESC`,
        userId, orgId, ...params,
      );
    });
  }
  getProject(id: string) { return wrap(() => one<ProjectRow>(this.db, 'SELECT * FROM projects WHERE id = ?', id) ?? null); }
  projectSlugExists(orgId: string, slug: string) { return wrap(() => !!one(this.db, 'SELECT 1 FROM projects WHERE org_id = ? AND slug = ?', orgId, slug)); }
  createProjectWithOwner(p: ProjectRow, ownerUserId: string, now: string) {
    return wrap(() => tx(this.db, () => {
      insert(this.db, 'projects', { ...p });
      insert(this.db, 'project_members', { project_id: p.id, user_id: ownerUserId, role: 'owner', created_at: now });
    }));
  }
  updateProject(id: string, name: string, description: string, expectedVersion: number, now: string) {
    return wrap(() => Number(run(this.db, 'UPDATE projects SET name = ?, description = ?, version = version + 1, updated_at = ? WHERE id = ? AND version = ?', name, description, now, id, expectedVersion).changes) > 0);
  }
  setProjectStatus(id: string, status: string, now: string) {
    return wrap(() => { run(this.db, 'UPDATE projects SET status = ?, version = version + 1, updated_at = ? WHERE id = ?', status, now, id); });
  }
  getProjectRole(projectId: string, userId: string) {
    return wrap(() => one<{ role: string }>(this.db, 'SELECT role FROM project_members WHERE project_id = ? AND user_id = ?', projectId, userId)?.role ?? null);
  }
  listProjectMembers(projectId: string) {
    return wrap(() => all<MemberView>(this.db, 'SELECT u.id AS user_id, u.email, u.display_name, pm.role, pm.created_at FROM project_members pm JOIN users u ON u.id = pm.user_id WHERE pm.project_id = ? ORDER BY u.display_name', projectId));
  }
  addProjectMember(projectId: string, userId: string, role: string, now: string) {
    return wrap(() => insert(this.db, 'project_members', { project_id: projectId, user_id: userId, role, created_at: now }));
  }
  setProjectMemberRole(projectId: string, userId: string, expectedRole: string, role: string) {
    return this.changeMembership({ table: 'project_members', key: 'project_id' }, projectId, userId, expectedRole, role, () => {
      run(this.db, 'UPDATE project_members SET role = ? WHERE project_id = ? AND user_id = ?', role, projectId, userId);
    });
  }
  removeProjectMember(projectId: string, userId: string, expectedRole: string) {
    return this.changeMembership({ table: 'project_members', key: 'project_id' }, projectId, userId, expectedRole, null, () => {
      run(this.db, 'DELETE FROM project_members WHERE project_id = ? AND user_id = ?', projectId, userId);
    });
  }

  // ---- audit
  insertAudit(e: AuditRow) { return wrap(() => insert(this.db, 'audit_events', { ...e })); }
  queryAudit(f: AuditFilter) {
    return wrap(() => {
      const where: string[] = [];
      const p: unknown[] = [];
      const add = (sql: string, v: unknown) => { where.push(sql); p.push(v); };
      if (f.orgId) add('e.org_id = ?', f.orgId);
      if (f.projectId) add('e.project_id = ?', f.projectId);
      if (f.action) add('e.action = ?', f.action);
      if (f.outcome) add('e.outcome = ?', f.outcome);
      if (f.actorUserId) add('e.actor_user_id = ?', f.actorUserId);
      if (f.requestId) add('e.request_id = ?', f.requestId);
      if (f.before) add('e.occurred_at < ?', f.before);
      return all<AuditRow & { actor_email: string | null }>(
        this.db,
        `SELECT e.*, u.email AS actor_email FROM audit_events e LEFT JOIN users u ON u.id = e.actor_user_id
         ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY e.occurred_at ${f.ascending ? 'ASC' : 'DESC'}, e.rowid ${f.ascending ? 'ASC' : 'DESC'} LIMIT ?`,
        ...p, f.limit,
      );
    });
  }
  countAudit(f: { since: string; action?: string; outcome?: string }) {
    return wrap(() => {
      const where = ['occurred_at > ?'];
      const p: unknown[] = [f.since];
      if (f.action) { where.push('action = ?'); p.push(f.action); }
      if (f.outcome) { where.push('outcome = ?'); p.push(f.outcome); }
      return Number(one<{ c: number }>(this.db, `SELECT COUNT(*) AS c FROM audit_events WHERE ${where.join(' AND ')}`, ...p)!.c);
    });
  }

  // ---- notifications
  insertNotification(n: NotificationRow) { return wrap(() => insert(this.db, 'notifications', { ...n })); }
  listNotifications(userId: string, unreadOnly: boolean, limit: number) {
    return wrap(() => all<NotificationRow>(this.db, `SELECT * FROM notifications WHERE user_id = ? ${unreadOnly ? 'AND read_at IS NULL' : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`, userId, limit));
  }
  countUnreadNotifications(userId: string) {
    return wrap(() => Number(one<{ c: number }>(this.db, 'SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND read_at IS NULL', userId)!.c));
  }
  markNotificationRead(id: string, userId: string, now: string) {
    return wrap(() => Number(run(this.db, 'UPDATE notifications SET read_at = COALESCE(read_at, ?) WHERE id = ? AND user_id = ?', now, id, userId).changes) > 0);
  }
  markAllNotificationsRead(userId: string, now: string) {
    return wrap(() => { run(this.db, 'UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL', now, userId); });
  }

  // ---- request log
  insertRequestLog(r: RequestLogRow) { return wrap(() => insert(this.db, 'request_log', { ...r })); }
  queryRequestLog(f: RequestLogFilter) {
    return wrap(() => {
      const where: string[] = [];
      const p: unknown[] = [];
      const add = (sql: string, ...v: unknown[]) => { where.push(sql); p.push(...v); };
      if (f.requestId) add('r.request_id = ?', f.requestId);
      if (f.userId) add('r.user_id = ?', f.userId);
      if (f.routeContains) add("r.route LIKE ? ESCAPE '\\'", `%${f.routeContains.replace(/[\\%_]/g, (m) => '\\' + m)}%`);
      if (f.method) add('r.method = ?', f.method);
      if (f.statusMin !== undefined) add('r.status >= ?', f.statusMin);
      if (f.statusMax !== undefined) add('r.status <= ?', f.statusMax);
      if (f.errorCode) add('r.error_code = ?', f.errorCode);
      if (f.from) add('r.occurred_at >= ?', f.from);
      if (f.to) add('r.occurred_at <= ?', f.to);
      return all<RequestLogRow & { user_email: string | null }>(
        this.db,
        `SELECT r.*, u.email AS user_email FROM request_log r LEFT JOIN users u ON u.id = r.user_id
         ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY r.id DESC LIMIT ?`,
        ...p, f.limit,
      );
    });
  }
  requestLogDurationsSince(since: string) {
    return wrap(() => all<{ status: number; duration_ms: number; error_code: string | null }>(this.db, 'SELECT status, duration_ms, error_code FROM request_log WHERE occurred_at > ?', since));
  }

  // ---- idempotency
  getIdempotency(userId: string, key: string) {
    return wrap(() => one<IdempotencyRow>(this.db, 'SELECT * FROM idempotency_keys WHERE user_id = ? AND idem_key = ?', userId, key) ?? null);
  }
  putIdempotency(r: IdempotencyRow) { return wrap(() => insert(this.db, 'idempotency_keys', { ...r }, true)); }

  counts(now: string) {
    return wrap(() => {
      const c = (sql: string, ...p: unknown[]) => Number(one<{ c: number }>(this.db, sql, ...p)!.c);
      return {
        users: c('SELECT COUNT(*) AS c FROM users'),
        organizations: c('SELECT COUNT(*) AS c FROM organizations'),
        projects: c('SELECT COUNT(*) AS c FROM projects'),
        activeSessions: c('SELECT COUNT(*) AS c FROM sessions WHERE revoked_at IS NULL AND expires_at > ?', now),
      };
    });
  }

  debugFind(table: TableName, where: Row = {}) {
    return wrap(() => {
      if (!(TABLES as readonly string[]).includes(table)) throw new Error(`unknown table ${table}`);
      const keys = Object.keys(where);
      const rows = all<Row>(this.db, `SELECT * FROM ${table}${keys.length ? ' WHERE ' + keys.map((k) => `${k} = ?`).join(' AND ') : ''}`, ...keys.map((k) => where[k]));
      if (table === 'request_log') for (const r of rows) delete r.id;
      return rows;
    });
  }
  bulkInsertRaw(table: TableName, rows: Row[]) {
    return wrap(() => tx(this.db, () => { for (const r of rows) insert(this.db, table, r); }));
  }
}
