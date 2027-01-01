// SQLite implementation of Store (local development and tests). Uses the
// existing migration-managed schema in src/db; the on-disk file is untouched
// apart from normal application writes.
import { all, one, openDatabase, run, tx } from '../db/database.ts';
import type { Db } from '../db/database.ts';
import { CallerChangedError, ClaimLostError, DuplicateKeyError, KEYS, REQUEST_LOG_MAX_ROWS, TABLES, retentionCutoff } from './types.ts';
import type {
  AuditFilter, AuditRow, Caller, Effects, IdempotencyRow, InvitationRow, MembershipChange, MemberView, NotificationRow, OrgRemoval, OrgRow, ProfileChanges, ProjectRow,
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

  /** Runs `fn` in one transaction and, if `made` says it changed something, saves its effects with it. */
  private change<T>(fn: () => T, fx?: Effects, made: (result: T) => boolean = () => true): Promise<T> {
    return wrap(() => tx(this.db, () => {
      this.checkCaller(fx?.by);
      const result = fn();
      if (made(result)) this.apply(fx);
      return result;
    }));
  }
  private checkCaller(by?: Caller) {
    if (!by) return;
    const user = one<{ status: string; platform_role: string | null }>(this.db, 'SELECT status, platform_role FROM users WHERE id = ?', by.userId);
    if (user?.status !== 'active') throw new CallerChangedError(true);
    if (by.platformRole && user.platform_role !== by.platformRole) throw new CallerChangedError(false);
    if (by.org) {
      const role = one<{ role: string }>(this.db, 'SELECT role FROM org_members WHERE org_id = ? AND user_id = ?', by.org.id, by.userId)?.role;
      if (role !== by.org.role) throw new CallerChangedError(!role);
    }
    if (by.project && !one(this.db, 'SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ? AND role = ?', by.project.id, by.userId, by.project.role)) throw new CallerChangedError(false);
  }
  private apply(fx?: Effects) {
    if (fx?.session) insert(this.db, 'sessions', { ...fx.session });
    if (fx?.replay) this.completeClaim(fx.replay);
    for (const n of fx?.notify ?? []) insert(this.db, 'notifications', { ...n });
    for (const e of fx?.audit ?? []) insert(this.db, 'audit_events', { ...e });
  }
  private completeClaim(r: IdempotencyRow) {
    if (!this.update('UPDATE idempotency_keys SET status = ?, response_json = ? WHERE user_id = ? AND idem_key = ? AND status = 0 AND created_at = ?', r.status, r.response_json, r.user_id, r.idem_key, r.created_at)) throw new ClaimLostError();
  }
  private update(sql: string, ...params: unknown[]) { return Number(run(this.db, sql, ...params).changes) > 0; }
  private isOrgMember(orgId: string, userId: string) { return !!one(this.db, 'SELECT 1 FROM org_members WHERE org_id = ? AND user_id = ?', orgId, userId); }

  /** Whether someone else is an owner too, and can sign in: a suspended owner does not count. */
  private hasOtherOwner(table: 'org_members' | 'project_members', key: 'org_id' | 'project_id', scopeId: string, userId: string) {
    return !!one(this.db, `SELECT 1 FROM ${table} m JOIN users u ON u.id = m.user_id WHERE m.${key} = ? AND m.role = 'owner' AND m.user_id <> ? AND u.status = 'active'`, scopeId, userId);
  }

  /** Runs `apply` in one transaction with the expected-role and last-owner checks. */
  private changeMembership(
    scope: { table: 'org_members'; key: 'org_id' } | { table: 'project_members'; key: 'project_id' },
    scopeId: string, userId: string, expectedRole: string, nextRole: string | null, apply: () => void, fx?: Effects,
  ): Promise<MembershipChange> {
    return this.change<MembershipChange>(() => {
      const current = one<{ role: string }>(this.db, `SELECT role FROM ${scope.table} WHERE ${scope.key} = ? AND user_id = ?`, scopeId, userId);
      if (current?.role !== expectedRole) return 'stale';
      if (expectedRole === 'owner' && nextRole !== 'owner' && !this.hasOtherOwner(scope.table, scope.key, scopeId, userId)) return 'last_owner';
      apply();
      return 'ok';
    }, fx, (r) => r === 'ok');
  }

  // ---- users
  getUserById(id: string) { return wrap(() => one<UserRow>(this.db, 'SELECT * FROM users WHERE id = ?', id) ?? null); }
  getUserByEmail(email: string) { return wrap(() => one<UserRow>(this.db, 'SELECT * FROM users WHERE email = ?', email) ?? null); }
  insertUser(u: UserRow, fx?: Effects) { return this.change(() => insert(this.db, 'users', { ...u }), fx); }
  updateUserProfile(id: string, changes: ProfileChanges, now: string, fx?: Effects) {
    return this.change(() => {
      const user = one<UserRow>(this.db, 'SELECT * FROM users WHERE id = ?', id);
      if (!user) return;
      const settings = changes.settings ? JSON.stringify({ ...JSON.parse(user.settings_json), ...changes.settings }) : user.settings_json;
      run(this.db, 'UPDATE users SET display_name = ?, settings_json = ?, updated_at = ? WHERE id = ?', changes.displayName ?? user.display_name, settings, now, id);
    }, fx);
  }
  changePassword(userId: string, verifiedHash: string, hash: string, keepSessionId: string | null, now: string, fx?: Effects) {
    return this.change(() => {
      if (!this.update("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ? AND password_hash = ? AND status = 'active'", hash, now, userId, verifiedHash)) return false;
      run(this.db, 'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id IS NOT ? AND revoked_at IS NULL', now, userId, keepSessionId);
      return true;
    }, fx, Boolean);
  }
  setPlatformRole(userId: string, role: string | null, now: string, fx?: Effects) {
    return this.change(() => { run(this.db, 'UPDATE users SET platform_role = ?, updated_at = ? WHERE id = ?', role, now, userId); }, fx);
  }
  setUserStatus(userId: string, from: string, to: string, now: string, fx?: Effects) {
    return this.change(() => {
      if (!this.update('UPDATE users SET status = ?, updated_at = ? WHERE id = ? AND status = ?', to, now, userId, from)) return false;
      if (to !== 'active') {
        run(this.db, 'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', now, userId);
        run(this.db, "UPDATE invitations SET status = 'revoked' WHERE invited_by = ? AND status = 'pending'", userId);
      }
      return true;
    }, fx, Boolean);
  }

  // ---- sessions
  insertSession(s: SessionRow, verifiedHash: string, fx?: Effects) {
    return this.change(() => {
      if (!one(this.db, "SELECT 1 FROM users WHERE id = ? AND password_hash = ? AND status = 'active'", s.user_id, verifiedHash)) return false;
      insert(this.db, 'sessions', { ...s });
      return true;
    }, fx, Boolean);
  }
  findSessionByTokenHash(tokenHash: string) {
    return wrap(() => {
      const session = one<SessionRow>(this.db, 'SELECT * FROM sessions WHERE token_hash = ?', tokenHash);
      if (!session) return null;
      const user = one<UserRow>(this.db, 'SELECT * FROM users WHERE id = ?', session.user_id);
      return user ? { session, user } : null;
    });
  }
  touchSession(id: string, now: string) { return wrap(() => { run(this.db, 'UPDATE sessions SET last_seen_at = ? WHERE id = ?', now, id); }); }
  revokeSession(id: string, now: string, fx?: Effects) {
    return this.change(() => { run(this.db, 'UPDATE sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?', now, id); }, fx);
  }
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
  createOrgWithOwner(org: OrgRow, ownerUserId: string, now: string, fx?: Effects) {
    return this.change(() => {
      insert(this.db, 'organizations', { ...org });
      insert(this.db, 'org_members', { org_id: org.id, user_id: ownerUserId, role: 'owner', created_at: now });
    }, fx);
  }
  updateOrgName(id: string, name: string, expectedVersion: number, now: string, fx?: Effects) {
    return this.change(() => this.update('UPDATE organizations SET name = ?, version = version + 1, updated_at = ? WHERE id = ? AND version = ?', name, now, id, expectedVersion), fx, Boolean);
  }
  getOrgRole(orgId: string, userId: string) {
    return wrap(() => one<{ role: string }>(this.db, 'SELECT role FROM org_members WHERE org_id = ? AND user_id = ?', orgId, userId)?.role ?? null);
  }
  listOrgMembers(orgId: string) {
    return wrap(() => all<MemberView>(this.db, 'SELECT u.id AS user_id, u.email, u.display_name, m.role, m.created_at FROM org_members m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? ORDER BY u.display_name', orgId));
  }
  setOrgMemberRole(orgId: string, userId: string, expectedRole: string, role: string, fx?: Effects, revokeSent?: 'all' | 'admin') {
    return this.changeMembership({ table: 'org_members', key: 'org_id' }, orgId, userId, expectedRole, role, () => {
      run(this.db, 'UPDATE org_members SET role = ? WHERE org_id = ? AND user_id = ?', role, orgId, userId);
      if (revokeSent) run(this.db, `UPDATE invitations SET status = 'revoked' WHERE org_id = ? AND invited_by = ? AND status = 'pending' ${revokeSent === 'admin' ? "AND org_role = 'admin'" : ''}`, orgId, userId);
    }, fx);
  }
  removeOrgMember(orgId: string, userId: string, expectedRole: string, opts: { now: string; transferTo?: string; by?: Caller }, fx?: (removal: OrgRemoval) => Effects) {
    const refused = (result: OrgRemoval['result'], projects: OrgRemoval['projects'] = []): OrgRemoval => ({ result, projects, revokedInvitations: 0 });
    return wrap(() => tx(this.db, () => {
      this.checkCaller(opts.by);
      const roleOf = (id: string) => one<{ role: string }>(this.db, 'SELECT role FROM org_members WHERE org_id = ? AND user_id = ?', orgId, id)?.role;
      if (roleOf(userId) !== expectedRole) return refused('stale');
      if (expectedRole === 'owner' && !this.hasOtherOwner('org_members', 'org_id', orgId, userId)) return refused('last_owner');
      const projects = all<{ id: string; name: string }>(
        this.db,
        `SELECT p.id, p.name FROM projects p JOIN project_members m ON m.project_id = p.id AND m.user_id = ? AND m.role = 'owner'
         WHERE p.org_id = ? ORDER BY p.id`,
        userId, orgId,
      ).filter((p) => !this.hasOtherOwner('project_members', 'project_id', p.id, userId)).map((p) => ({ ...p }));
      if (projects.length) {
        if (!opts.transferTo) return refused('sole_project_owner', projects);
        if (roleOf(opts.transferTo) !== 'owner') return refused('stale');
        for (const p of projects) {
          run(this.db, "INSERT INTO project_members (project_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?) ON CONFLICT (project_id, user_id) DO UPDATE SET role = 'owner'", p.id, opts.transferTo, opts.now);
        }
      }
      const revoked = run(this.db, "UPDATE invitations SET status = 'revoked' WHERE org_id = ? AND status = 'pending' AND (invited_by = ? OR email = (SELECT email FROM users WHERE id = ?))", orgId, userId, userId);
      run(this.db, 'DELETE FROM project_members WHERE user_id = ? AND project_id IN (SELECT id FROM projects WHERE org_id = ?)', userId, orgId);
      run(this.db, 'DELETE FROM org_members WHERE org_id = ? AND user_id = ?', orgId, userId);
      const removal: OrgRemoval = { result: 'ok', projects, revokedInvitations: Number(revoked.changes) };
      this.apply(fx?.(removal));
      return removal;
    }));
  }
  isEmailOrgMember(orgId: string, email: string) {
    return wrap(() => !!one(this.db, 'SELECT 1 FROM org_members m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? AND u.email = ?', orgId, email));
  }

  // ---- invitations
  insertInvitation(i: InvitationRow, fx?: Effects) {
    return this.change(() => {
      if (one(this.db, "SELECT 1 FROM invitations WHERE org_id = ? AND email = ? AND project_id IS ? AND status = 'pending' AND expires_at > ?", i.org_id, i.email, i.project_id, i.created_at)) return false;
      insert(this.db, 'invitations', { ...i });
      return true;
    }, fx, Boolean);
  }
  getInvitation(id: string) { return wrap(() => one<InvitationRow>(this.db, 'SELECT * FROM invitations WHERE id = ?', id) ?? null); }
  getInvitationByTokenHash(hash: string) { return wrap(() => one<InvitationRow>(this.db, 'SELECT * FROM invitations WHERE token_hash = ?', hash) ?? null); }
  listOrgInvitations(orgId: string) { return wrap(() => all<InvitationRow>(this.db, 'SELECT * FROM invitations WHERE org_id = ? ORDER BY created_at DESC', orgId)); }
  revokePendingInvitation(id: string, orgId: string, fx?: Effects) {
    return this.change(() => this.update("UPDATE invitations SET status = 'revoked' WHERE id = ? AND org_id = ? AND status = 'pending'", id, orgId), fx, Boolean);
  }
  listPendingInvitationsForEmail(email: string, now: string) {
    return wrap(() => all<InvitationRow & { org_name: string }>(
      this.db,
      `SELECT i.*, o.name AS org_name FROM invitations i JOIN organizations o ON o.id = i.org_id
       WHERE i.email = ? AND i.status = 'pending' AND i.expires_at > ? ORDER BY i.created_at DESC`,
      email, now,
    ));
  }
  acceptInvitation(inv: InvitationRow, userId: string, now: string, fx?: Effects) {
    return this.change(() => {
      const claimed = run(this.db, "UPDATE invitations SET status = 'accepted', accepted_by = ?, accepted_at = ? WHERE id = ? AND status = 'pending' AND expires_at > ?", userId, now, inv.id, now);
      if (Number(claimed.changes) === 0) return false;
      insert(this.db, 'org_members', { org_id: inv.org_id, user_id: userId, role: inv.org_role, created_at: now }, true);
      if (inv.project_id && inv.project_role) {
        insert(this.db, 'project_members', { project_id: inv.project_id, user_id: userId, role: inv.project_role, created_at: now }, true);
      }
      return true;
    }, fx, Boolean);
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
  createProjectWithOwner(p: ProjectRow, ownerUserId: string, now: string, fx?: Effects) {
    return this.change(() => {
      if (!this.isOrgMember(p.org_id, ownerUserId)) return false;
      insert(this.db, 'projects', { ...p });
      insert(this.db, 'project_members', { project_id: p.id, user_id: ownerUserId, role: 'owner', created_at: now });
      return true;
    }, fx, Boolean);
  }
  updateProject(id: string, name: string, description: string, expectedVersion: number, now: string, fx?: Effects) {
    return this.change(() => this.update('UPDATE projects SET name = ?, description = ?, version = version + 1, updated_at = ? WHERE id = ? AND version = ?', name, description, now, id, expectedVersion), fx, Boolean);
  }
  setProjectStatus(id: string, status: string, now: string, fx?: Effects) {
    return this.change(() => { run(this.db, 'UPDATE projects SET status = ?, version = version + 1, updated_at = ? WHERE id = ?', status, now, id); }, fx);
  }
  getProjectRole(projectId: string, userId: string) {
    return wrap(() => one<{ role: string }>(this.db, 'SELECT role FROM project_members WHERE project_id = ? AND user_id = ?', projectId, userId)?.role ?? null);
  }
  listProjectMembers(projectId: string) {
    return wrap(() => all<MemberView>(this.db, 'SELECT u.id AS user_id, u.email, u.display_name, pm.role, pm.created_at FROM project_members pm JOIN users u ON u.id = pm.user_id WHERE pm.project_id = ? ORDER BY u.display_name', projectId));
  }
  addProjectMember(orgId: string, projectId: string, userId: string, role: string, now: string, fx?: Effects) {
    return this.change(() => {
      if (!this.isOrgMember(orgId, userId)) return false;
      insert(this.db, 'project_members', { project_id: projectId, user_id: userId, role, created_at: now });
      return true;
    }, fx, Boolean);
  }
  setProjectMemberRole(projectId: string, userId: string, expectedRole: string, role: string, fx?: Effects) {
    return this.changeMembership({ table: 'project_members', key: 'project_id' }, projectId, userId, expectedRole, role, () => {
      run(this.db, 'UPDATE project_members SET role = ? WHERE project_id = ? AND user_id = ?', role, projectId, userId);
    }, fx);
  }
  removeProjectMember(projectId: string, userId: string, expectedRole: string, fx?: Effects) {
    return this.changeMembership({ table: 'project_members', key: 'project_id' }, projectId, userId, expectedRole, null, () => {
      run(this.db, 'DELETE FROM project_members WHERE project_id = ? AND user_id = ?', projectId, userId);
    }, fx);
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
  reserveIdempotency(r: IdempotencyRow, staleBefore: string) {
    return wrap(() => tx(this.db, () => {
      run(this.db, 'DELETE FROM idempotency_keys WHERE user_id = ? AND idem_key = ? AND status = 0 AND created_at < ?', r.user_id, r.idem_key, staleBefore);
      const held = one<IdempotencyRow>(this.db, 'SELECT * FROM idempotency_keys WHERE user_id = ? AND idem_key = ?', r.user_id, r.idem_key);
      if (!held) insert(this.db, 'idempotency_keys', { ...r });
      return held ?? null;
    }));
  }
  releaseIdempotency(r: IdempotencyRow) {
    return wrap(() => { run(this.db, 'DELETE FROM idempotency_keys WHERE user_id = ? AND idem_key = ? AND status = 0 AND created_at = ?', r.user_id, r.idem_key, r.created_at); });
  }

  purgeExpired(now: Date, maxRequestLogRows = REQUEST_LOG_MAX_ROWS) {
    return wrap(() => {
      const purge = (table: string, column: string, kind: Parameters<typeof retentionCutoff>[1]) =>
        Number(run(this.db, `DELETE FROM ${table} WHERE ${column} < ?`, retentionCutoff(now, kind)).changes);
      const oldestKept = () => one<{ occurred_at: string }>(this.db, 'SELECT occurred_at FROM request_log ORDER BY occurred_at DESC LIMIT 1 OFFSET ?', maxRequestLogRows - 1)?.occurred_at ?? '';
      return {
        requestLog: purge('request_log', 'occurred_at', 'requestLog')
          + Number(run(this.db, 'DELETE FROM request_log WHERE occurred_at < ?', oldestKept()).changes),
        idempotencyKeys: purge('idempotency_keys', 'created_at', 'idempotencyKeys'),
        auditEvents: purge('audit_events', 'occurred_at', 'auditEvents'),
      };
    });
  }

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
  rawCount(table: TableName) { return wrap(() => Number(one<{ c: number }>(this.db, `SELECT COUNT(*) AS c FROM ${table}`)!.c)); }
  rawByKeys(table: TableName, keys: Row[]) {
    return wrap(() => {
      if (table === 'request_log') throw new Error('request_log has no key');
      const sql = `SELECT * FROM ${table} WHERE ${KEYS[table].map((k) => `${k} = ?`).join(' AND ')}`;
      return keys.flatMap((key) => all<Row>(this.db, sql, ...KEYS[table].map((k) => key[k])));
    });
  }
  bulkInsertRaw(table: TableName, rows: Row[]) {
    return wrap(() => tx(this.db, () => { for (const r of rows) insert(this.db, table, r); }));
  }
}
