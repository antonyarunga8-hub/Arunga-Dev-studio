// MongoDB implementation of Store (hosted environments, e.g. Atlas).
// - Documents keep the SQLite field names; `id` is stored as `_id` (UUID string).
// - Timestamps are ISO-8601 strings (lexicographically ordered, same as SQLite).
// - Collections are created with $jsonSchema validators; unique indexes mirror
//   every SQLite UNIQUE / PRIMARY KEY constraint.
// - Multi-document changes run in transactions (Atlas clusters, including M0,
//   are replica sets).
// The database user only needs the built-in readWrite role on this database.
import { MongoClient, MongoServerError } from 'mongodb';
import type { ClientSession, Collection, Db, Document, Filter, IndexDescription } from 'mongodb';
import { DuplicateKeyError, TABLES } from './types.ts';
import type {
  AuditFilter, AuditRow, IdempotencyRow, InvitationRow, MembershipChange, MemberView, NotificationRow, OrgRow, ProjectRow,
  RequestLogFilter, RequestLogRow, Row, SessionRow, Store, TableName, UserRow,
} from './types.ts';

export const MONGO_SCHEMA_VERSION = 1;

const str = { bsonType: 'string' };
const strOrNull = { bsonType: ['string', 'null'] };
const num = { bsonType: ['int', 'long', 'double'] };
const enumOf = (...v: (string | null)[]) => ({ enum: v });

/** Validators and indexes for each collection. Tables with an `id` column store it as `_id`. */
export const COLLECTIONS: Record<TableName, { hasId: boolean; schema: Document; indexes: IndexDescription[] }> = {
  users: {
    hasId: true,
    schema: {
      required: ['_id', 'email', 'display_name', 'password_hash', 'settings_json', 'status', 'created_at', 'updated_at'],
      properties: {
        _id: str, email: str, display_name: str, password_hash: str, settings_json: str, created_at: str, updated_at: str,
        platform_role: enumOf('platform_admin', 'support_engineer', null),
        status: enumOf('active', 'suspended', 'deleted'),
      },
    },
    indexes: [{ key: { email: 1 }, unique: true, name: 'email_unique' }],
  },
  sessions: {
    hasId: true,
    schema: {
      required: ['_id', 'user_id', 'token_hash', 'csrf_token', 'created_at', 'last_seen_at', 'expires_at'],
      properties: { _id: str, user_id: str, token_hash: str, csrf_token: str, user_agent: strOrNull, ip: strOrNull, created_at: str, last_seen_at: str, expires_at: str, revoked_at: strOrNull },
    },
    indexes: [{ key: { token_hash: 1 }, unique: true, name: 'token_hash_unique' }, { key: { user_id: 1 }, name: 'user' }],
  },
  organizations: {
    hasId: true,
    schema: {
      required: ['_id', 'name', 'slug', 'status', 'created_by', 'created_at', 'updated_at', 'version'],
      properties: { _id: str, name: str, slug: str, status: enumOf('active', 'archived'), created_by: str, created_at: str, updated_at: str, version: num },
    },
    indexes: [{ key: { slug: 1 }, unique: true, name: 'slug_unique' }],
  },
  org_members: {
    hasId: false,
    schema: {
      required: ['org_id', 'user_id', 'role', 'created_at'],
      properties: { org_id: str, user_id: str, role: enumOf('owner', 'admin', 'member', 'billing', 'viewer'), created_at: str },
    },
    indexes: [{ key: { org_id: 1, user_id: 1 }, unique: true, name: 'pk' }, { key: { user_id: 1 }, name: 'user' }],
  },
  projects: {
    hasId: true,
    schema: {
      required: ['_id', 'org_id', 'name', 'slug', 'description', 'status', 'created_by', 'created_at', 'updated_at', 'version'],
      properties: { _id: str, org_id: str, name: str, slug: str, description: str, status: enumOf('active', 'archived'), created_by: str, created_at: str, updated_at: str, version: num },
    },
    indexes: [{ key: { org_id: 1, slug: 1 }, unique: true, name: 'org_slug_unique' }, { key: { org_id: 1, updated_at: -1 }, name: 'org_updated' }],
  },
  project_members: {
    hasId: false,
    schema: {
      required: ['project_id', 'user_id', 'role', 'created_at'],
      properties: { project_id: str, user_id: str, role: enumOf('owner', 'lead', 'developer', 'reviewer', 'stakeholder', 'partner'), created_at: str },
    },
    indexes: [{ key: { project_id: 1, user_id: 1 }, unique: true, name: 'pk' }, { key: { user_id: 1 }, name: 'user' }],
  },
  invitations: {
    hasId: true,
    schema: {
      required: ['_id', 'org_id', 'email', 'org_role', 'token_hash', 'status', 'invited_by', 'created_at', 'expires_at'],
      properties: {
        _id: str, org_id: str, project_id: strOrNull, email: str, token_hash: str, invited_by: str, created_at: str, expires_at: str,
        org_role: enumOf('admin', 'member', 'billing', 'viewer'),
        project_role: enumOf('lead', 'developer', 'reviewer', 'stakeholder', 'partner', null),
        status: enumOf('pending', 'accepted', 'revoked'), accepted_by: strOrNull, accepted_at: strOrNull,
      },
    },
    indexes: [{ key: { token_hash: 1 }, unique: true, name: 'token_hash_unique' }, { key: { org_id: 1, created_at: -1 }, name: 'org' }, { key: { email: 1, status: 1 }, name: 'email_status' }],
  },
  audit_events: {
    hasId: true,
    schema: {
      required: ['_id', 'occurred_at', 'action', 'outcome', 'metadata_json'],
      properties: {
        _id: str, occurred_at: str, actor_user_id: strOrNull, org_id: strOrNull, project_id: strOrNull, action: str,
        target_type: strOrNull, target_id: strOrNull, outcome: enumOf('success', 'denied', 'failure'), request_id: strOrNull, ip: strOrNull, metadata_json: str,
      },
    },
    indexes: [{ key: { org_id: 1, occurred_at: -1 }, name: 'org_time' }, { key: { occurred_at: -1 }, name: 'time' }, { key: { request_id: 1 }, name: 'request' }],
  },
  notifications: {
    hasId: true,
    schema: {
      required: ['_id', 'user_id', 'kind', 'title', 'body', 'created_at'],
      properties: { _id: str, user_id: str, kind: str, title: str, body: str, link: strOrNull, org_id: strOrNull, project_id: strOrNull, created_at: str, read_at: strOrNull },
    },
    indexes: [{ key: { user_id: 1, created_at: -1 }, name: 'user_time' }],
  },
  request_log: {
    hasId: false,
    schema: {
      required: ['request_id', 'occurred_at', 'method', 'route', 'path', 'status', 'duration_ms'],
      properties: { request_id: str, occurred_at: str, method: str, route: str, path: str, status: num, duration_ms: num, user_id: strOrNull, error_code: strOrNull, ip: strOrNull },
    },
    indexes: [{ key: { occurred_at: -1 }, name: 'time' }, { key: { request_id: 1 }, name: 'request' }],
  },
  idempotency_keys: {
    hasId: false,
    schema: {
      required: ['user_id', 'idem_key', 'method', 'path', 'request_hash', 'status', 'response_json', 'created_at'],
      properties: { user_id: str, idem_key: str, method: str, path: str, request_hash: str, status: num, response_json: str, created_at: str },
    },
    indexes: [{ key: { user_id: 1, idem_key: 1 }, unique: true, name: 'pk' }],
  },
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- documents are validated by $jsonSchema; ids are UUID strings
type Doc = { _id?: any; [key: string]: any };

function toRow<T>(d: Doc | null, hasId: boolean): T | null {
  if (!d) return null;
  const { _id, _lock, ...rest } = d; // _lock is internal (see changeMembership)
  return (hasId ? { id: _id, ...rest } : rest) as T;
}
function toDoc(table: TableName, r: Row): Doc {
  if (!COLLECTIONS[table].hasId) return { ...r };
  const { id, ...rest } = r;
  return { _id: id, ...rest };
}
const isDup = (e: unknown) => e instanceof MongoServerError && e.code === 11000;
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export class MongoStore implements Store {
  readonly driver = 'mongodb' as const;
  private client: MongoClient;
  private db: Db;
  private ownsClient: boolean;

  constructor(uriOrClient: string | MongoClient, dbName: string) {
    this.ownsClient = typeof uriOrClient === 'string';
    this.client = typeof uriOrClient === 'string'
      ? new MongoClient(uriOrClient, { appName: 'arunga-dev-studio', serverSelectionTimeoutMS: 10_000, retryWrites: true })
      : uriOrClient;
    this.db = this.client.db(dbName);
  }

  c<T extends Document = Doc>(table: TableName): Collection<T> {
    return this.db.collection<T>(table);
  }

  async init() {
    if (this.ownsClient) await this.client.connect();
    const existing = new Set((await this.db.listCollections({}, { nameOnly: true }).toArray()).map((x) => x.name));
    for (const table of TABLES) {
      const spec = COLLECTIONS[table];
      if (!existing.has(table)) {
        await this.db.createCollection(table, {
          validator: { $jsonSchema: { bsonType: 'object', ...spec.schema } },
          validationLevel: 'strict',
          validationAction: 'error',
        });
      }
      await this.c(table).createIndexes(spec.indexes);
    }
    const meta = this.db.collection<{ _id: number; name: string; applied_at: string }>('schema_migrations');
    await meta.updateOne({ _id: MONGO_SCHEMA_VERSION }, { $setOnInsert: { name: 'platform_foundation', applied_at: new Date().toISOString() } }, { upsert: true });
  }

  async close() {
    if (this.ownsClient) await this.client.close();
  }

  async ping() {
    await this.db.command({ ping: 1 });
    const m = await this.db.collection<{ _id: number }>('schema_migrations').find().sort({ _id: -1 }).limit(1).toArray();
    return { schemaVersion: Number(m[0]?._id ?? 0) };
  }

  private async withTx<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
    const session = this.client.startSession();
    try {
      let out: T | undefined;
      await session.withTransaction(async () => { out = await fn(session); });
      return out as T;
    } catch (e) {
      if (isDup(e)) throw new DuplicateKeyError(String((e as Error).message));
      throw e;
    } finally {
      await session.endSession();
    }
  }
  private async ins(table: TableName, r: Row, session?: ClientSession) {
    try {
      await this.c(table).insertOne(toDoc(table, r), { session });
    } catch (e) {
      if (isDup(e)) throw new DuplicateKeyError(String((e as Error).message));
      throw e;
    }
  }
  private async insIgnore(table: TableName, r: Row, session?: ClientSession) {
    try {
      await this.c(table).insertOne(toDoc(table, r), { session });
    } catch (e) {
      if (!isDup(e)) throw e;
    }
  }
  private async findOne<T>(table: TableName, filter: Filter<Doc>): Promise<T | null> {
    return toRow<T>(await this.c(table).findOne(filter), COLLECTIONS[table].hasId);
  }
  private async find<T>(table: TableName, filter: Filter<Doc>, sort: Record<string, 1 | -1> = {}, limit = 0): Promise<T[]> {
    const docs = await this.c(table).find(filter).sort(sort).limit(limit).toArray();
    return docs.map((d) => toRow<T>(d, COLLECTIONS[table].hasId)!);
  }
  private async emailsById(ids: (string | null)[]): Promise<Map<string, UserRow>> {
    const uniq = [...new Set(ids.filter((x): x is string => !!x))];
    if (!uniq.length) return new Map();
    const users = await this.find<UserRow>('users', { _id: { $in: uniq } });
    return new Map(users.map((u) => [u.id, u]));
  }

  /**
   * Runs `apply` in one transaction with the expected-role and last-owner checks.
   * Two owners leaving at once update different membership documents, which
   * snapshot isolation alone would let through. Both therefore also write to the
   * parent document, so one conflicts, retries and sees the other's change.
   */
  private changeMembership(
    scope: { parent: 'organizations'; table: 'org_members'; key: 'org_id' } | { parent: 'projects'; table: 'project_members'; key: 'project_id' },
    scopeId: string, userId: string, expectedRole: string, nextRole: string | null,
    apply: (member: Filter<Doc>, session: ClientSession) => Promise<unknown>,
  ): Promise<MembershipChange> {
    const losesOwner = expectedRole === 'owner' && nextRole !== 'owner';
    return this.withTx<MembershipChange>(async (session) => {
      if (losesOwner) await this.c(scope.parent).updateOne({ _id: scopeId }, { $inc: { _lock: 1 } }, { session });
      const member: Filter<Doc> = { [scope.key]: scopeId, user_id: userId };
      const current = await this.c(scope.table).findOne(member, { session });
      if (current?.role !== expectedRole) return 'stale';
      if (losesOwner && (await this.c(scope.table).countDocuments({ [scope.key]: scopeId, role: 'owner' }, { session })) <= 1) return 'last_owner';
      await apply(member, session);
      return 'ok';
    });
  }

  // ---- users
  getUserById(id: string) { return this.findOne<UserRow>('users', { _id: id }); }
  getUserByEmail(email: string) { return this.findOne<UserRow>('users', { email: email.toLowerCase() }); }
  insertUser(u: UserRow) { return this.ins('users', { ...u, email: u.email.toLowerCase() }); }
  async updateUserProfile(id: string, displayName: string, settingsJson: string, now: string) {
    await this.c('users').updateOne({ _id: id }, { $set: { display_name: displayName, settings_json: settingsJson, updated_at: now } });
  }
  changePassword(userId: string, hash: string, keepSessionId: string | null, now: string) {
    return this.withTx(async (session) => {
      await this.c('users').updateOne({ _id: userId }, { $set: { password_hash: hash, updated_at: now } }, { session });
      await this.c('sessions').updateMany(
        { user_id: userId, revoked_at: null, ...(keepSessionId ? { _id: { $ne: keepSessionId } } : {}) },
        { $set: { revoked_at: now } },
        { session },
      );
    });
  }
  async setPlatformRole(userId: string, role: string | null, now: string) {
    await this.c('users').updateOne({ _id: userId }, { $set: { platform_role: role, updated_at: now } });
  }

  // ---- sessions
  insertSession(s: SessionRow) { return this.ins('sessions', { ...s }); }
  async findSessionByTokenHash(tokenHash: string) {
    const session = await this.findOne<SessionRow>('sessions', { token_hash: tokenHash });
    if (!session) return null;
    const user = await this.getUserById(session.user_id);
    return user ? { session, user } : null;
  }
  async touchSession(id: string, now: string) { await this.c('sessions').updateOne({ _id: id }, { $set: { last_seen_at: now } }); }
  async revokeSession(id: string, now: string) { await this.c('sessions').updateOne({ _id: id, revoked_at: null }, { $set: { revoked_at: now } }); }
  listActiveSessions(userId: string, now: string) {
    return this.find<SessionRow>('sessions', { user_id: userId, revoked_at: null, expires_at: { $gt: now } }, { last_seen_at: -1 });
  }
  getActiveSessionOfUser(sessionId: string, userId: string) {
    return this.findOne<SessionRow>('sessions', { _id: sessionId, user_id: userId, revoked_at: null });
  }

  // ---- organizations
  async listOrgsForUser(userId: string, activeOnly: boolean) {
    const memberships = await this.find<{ org_id: string; role: string }>('org_members', { user_id: userId });
    if (!memberships.length) return [];
    const roles = new Map(memberships.map((m) => [m.org_id, m.role]));
    const orgs = await this.find<OrgRow>('organizations', { _id: { $in: [...roles.keys()] }, ...(activeOnly ? { status: 'active' } : {}) });
    return orgs.map((o) => ({ ...o, my_role: roles.get(o.id)! })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }
  getOrg(id: string) { return this.findOne<OrgRow>('organizations', { _id: id }); }
  async orgSlugExists(slug: string) { return (await this.c('organizations').countDocuments({ slug }, { limit: 1 })) > 0; }
  createOrgWithOwner(org: OrgRow, ownerUserId: string, now: string) {
    return this.withTx(async (session) => {
      await this.ins('organizations', { ...org }, session);
      await this.ins('org_members', { org_id: org.id, user_id: ownerUserId, role: 'owner', created_at: now }, session);
    });
  }
  async updateOrgName(id: string, name: string, expectedVersion: number, now: string) {
    const r = await this.c('organizations').updateOne({ _id: id, version: expectedVersion }, { $set: { name, updated_at: now }, $inc: { version: 1 } });
    return r.modifiedCount > 0;
  }
  async getOrgRole(orgId: string, userId: string) {
    return (await this.findOne<{ role: string }>('org_members', { org_id: orgId, user_id: userId }))?.role ?? null;
  }
  private async members(table: 'org_members' | 'project_members', filter: Filter<Doc>): Promise<MemberView[]> {
    const ms = await this.find<{ user_id: string; role: string; created_at: string }>(table, filter);
    const users = await this.emailsById(ms.map((m) => m.user_id));
    return ms
      .filter((m) => users.has(m.user_id))
      .map((m) => ({ user_id: m.user_id, email: users.get(m.user_id)!.email, display_name: users.get(m.user_id)!.display_name, role: m.role, created_at: m.created_at }))
      .sort((a, b) => (a.display_name < b.display_name ? -1 : a.display_name > b.display_name ? 1 : 0));
  }
  listOrgMembers(orgId: string) { return this.members('org_members', { org_id: orgId }); }
  setOrgMemberRole(orgId: string, userId: string, expectedRole: string, role: string) {
    return this.changeMembership({ parent: 'organizations', table: 'org_members', key: 'org_id' }, orgId, userId, expectedRole, role,
      (member, session) => this.c('org_members').updateOne(member, { $set: { role } }, { session }));
  }
  removeOrgMember(orgId: string, userId: string, expectedRole: string) {
    return this.changeMembership({ parent: 'organizations', table: 'org_members', key: 'org_id' }, orgId, userId, expectedRole, null, async (member, session) => {
      const projectIds = (await this.c('projects').find({ org_id: orgId }, { session, projection: { _id: 1 } }).toArray()).map((p) => p._id);
      await this.c('project_members').deleteMany({ user_id: userId, project_id: { $in: projectIds } }, { session });
      await this.c('org_members').deleteOne(member, { session });
    });
  }
  async isEmailOrgMember(orgId: string, email: string) {
    const u = await this.getUserByEmail(email);
    return !!u && !!(await this.getOrgRole(orgId, u.id));
  }

  // ---- invitations
  async pendingInvitationExists(orgId: string, email: string, projectId: string | null, now: string) {
    return (await this.c('invitations').countDocuments({ org_id: orgId, email: email.toLowerCase(), status: 'pending', expires_at: { $gt: now }, project_id: projectId }, { limit: 1 })) > 0;
  }
  insertInvitation(i: InvitationRow) { return this.ins('invitations', { ...i, email: i.email.toLowerCase() }); }
  getInvitation(id: string) { return this.findOne<InvitationRow>('invitations', { _id: id }); }
  getInvitationByTokenHash(hash: string) { return this.findOne<InvitationRow>('invitations', { token_hash: hash }); }
  listOrgInvitations(orgId: string) { return this.find<InvitationRow>('invitations', { org_id: orgId }, { created_at: -1 }); }
  async revokePendingInvitation(id: string, orgId: string) {
    return (await this.c('invitations').updateOne({ _id: id, org_id: orgId, status: 'pending' }, { $set: { status: 'revoked' } })).modifiedCount > 0;
  }
  async listPendingInvitationsForEmail(email: string, now: string) {
    const invs = await this.find<InvitationRow>('invitations', { email: email.toLowerCase(), status: 'pending', expires_at: { $gt: now } }, { created_at: -1 });
    const orgs = new Map((await this.find<OrgRow>('organizations', { _id: { $in: [...new Set(invs.map((i) => i.org_id))] } })).map((o) => [o.id, o.name]));
    return invs.filter((i) => orgs.has(i.org_id)).map((i) => ({ ...i, org_name: orgs.get(i.org_id)! }));
  }
  acceptInvitation(inv: InvitationRow, userId: string, now: string) {
    return this.withTx(async (session) => {
      // Claim it first: a concurrent accept or revoke writes the same document and conflicts.
      const claimed = await this.c('invitations').updateOne(
        { _id: inv.id, status: 'pending', expires_at: { $gt: now } },
        { $set: { status: 'accepted', accepted_by: userId, accepted_at: now } },
        { session },
      );
      if (claimed.matchedCount === 0) return false;
      await this.c('org_members').updateOne(
        { org_id: inv.org_id, user_id: userId },
        { $setOnInsert: { org_id: inv.org_id, user_id: userId, role: inv.org_role, created_at: now } },
        { upsert: true, session },
      );
      if (inv.project_id && inv.project_role) {
        await this.c('project_members').updateOne(
          { project_id: inv.project_id, user_id: userId },
          { $setOnInsert: { project_id: inv.project_id, user_id: userId, role: inv.project_role, created_at: now } },
          { upsert: true, session },
        );
      }
      return true;
    });
  }

  // ---- projects
  async listProjectsForUser(orgId: string, userId: string, orgWide: boolean, status: 'active' | 'archived' | 'all') {
    const myMemberships = await this.find<{ project_id: string; role: string }>('project_members', { user_id: userId });
    const roles = new Map(myMemberships.map((m) => [m.project_id, m.role]));
    const filter: Filter<Doc> = { org_id: orgId, ...(status === 'all' ? {} : { status }) };
    if (!orgWide) filter._id = { $in: [...roles.keys()] };
    const projects = await this.find<ProjectRow>('projects', filter, { updated_at: -1 });
    return projects.map((p) => ({ ...p, my_role: roles.get(p.id) ?? null }));
  }
  getProject(id: string) { return this.findOne<ProjectRow>('projects', { _id: id }); }
  async projectSlugExists(orgId: string, slug: string) { return (await this.c('projects').countDocuments({ org_id: orgId, slug }, { limit: 1 })) > 0; }
  createProjectWithOwner(p: ProjectRow, ownerUserId: string, now: string) {
    return this.withTx(async (session) => {
      await this.ins('projects', { ...p }, session);
      await this.ins('project_members', { project_id: p.id, user_id: ownerUserId, role: 'owner', created_at: now }, session);
    });
  }
  async updateProject(id: string, name: string, description: string, expectedVersion: number, now: string) {
    const r = await this.c('projects').updateOne({ _id: id, version: expectedVersion }, { $set: { name, description, updated_at: now }, $inc: { version: 1 } });
    return r.modifiedCount > 0;
  }
  async setProjectStatus(id: string, status: string, now: string) {
    await this.c('projects').updateOne({ _id: id }, { $set: { status, updated_at: now }, $inc: { version: 1 } });
  }
  async getProjectRole(projectId: string, userId: string) {
    return (await this.findOne<{ role: string }>('project_members', { project_id: projectId, user_id: userId }))?.role ?? null;
  }
  listProjectMembers(projectId: string) { return this.members('project_members', { project_id: projectId }); }
  addProjectMember(projectId: string, userId: string, role: string, now: string) {
    return this.ins('project_members', { project_id: projectId, user_id: userId, role, created_at: now });
  }
  setProjectMemberRole(projectId: string, userId: string, expectedRole: string, role: string) {
    return this.changeMembership({ parent: 'projects', table: 'project_members', key: 'project_id' }, projectId, userId, expectedRole, role,
      (member, session) => this.c('project_members').updateOne(member, { $set: { role } }, { session }));
  }
  removeProjectMember(projectId: string, userId: string, expectedRole: string) {
    return this.changeMembership({ parent: 'projects', table: 'project_members', key: 'project_id' }, projectId, userId, expectedRole, null,
      (member, session) => this.c('project_members').deleteOne(member, { session }));
  }

  // ---- audit
  insertAudit(e: AuditRow) { return this.ins('audit_events', { ...e }); }
  async queryAudit(f: AuditFilter) {
    const q: Filter<Doc> = {};
    if (f.orgId) q.org_id = f.orgId;
    if (f.projectId) q.project_id = f.projectId;
    if (f.action) q.action = f.action;
    if (f.outcome) q.outcome = f.outcome;
    if (f.actorUserId) q.actor_user_id = f.actorUserId;
    if (f.requestId) q.request_id = f.requestId;
    if (f.before) q.occurred_at = { $lt: f.before };
    const dir = f.ascending ? 1 : -1;
    const docs = await this.c('audit_events').find(q).sort({ occurred_at: dir, _id: dir }).limit(f.limit).toArray();
    const rows = docs.map((d) => toRow<AuditRow>(d, true)!);
    const users = await this.emailsById(rows.map((r) => r.actor_user_id));
    return rows.map((r) => ({ ...r, actor_email: r.actor_user_id ? users.get(r.actor_user_id)?.email ?? null : null }));
  }
  countAudit(f: { since: string; action?: string; outcome?: string }) {
    return this.c('audit_events').countDocuments({ occurred_at: { $gt: f.since }, ...(f.action ? { action: f.action } : {}), ...(f.outcome ? { outcome: f.outcome } : {}) });
  }

  // ---- notifications
  insertNotification(n: NotificationRow) { return this.ins('notifications', { ...n }); }
  async listNotifications(userId: string, unreadOnly: boolean, limit: number) {
    const docs = await this.c('notifications').find({ user_id: userId, ...(unreadOnly ? { read_at: null } : {}) }).sort({ created_at: -1, _id: -1 }).limit(limit).toArray();
    return docs.map((d) => toRow<NotificationRow>(d, true)!);
  }
  countUnreadNotifications(userId: string) { return this.c('notifications').countDocuments({ user_id: userId, read_at: null }); }
  async markNotificationRead(id: string, userId: string, now: string) {
    const r = await this.c('notifications').updateOne({ _id: id, user_id: userId }, [{ $set: { read_at: { $ifNull: ['$read_at', now] } } }]);
    return r.matchedCount > 0;
  }
  async markAllNotificationsRead(userId: string, now: string) { await this.c('notifications').updateMany({ user_id: userId, read_at: null }, { $set: { read_at: now } }); }

  // ---- request log
  insertRequestLog(r: RequestLogRow) { return this.ins('request_log', { ...r }); }
  async queryRequestLog(f: RequestLogFilter) {
    const q: Filter<Doc> = {};
    if (f.requestId) q.request_id = f.requestId;
    if (f.userId) q.user_id = f.userId;
    if (f.routeContains) q.route = { $regex: escapeRegex(f.routeContains) };
    if (f.method) q.method = f.method;
    if (f.statusMin !== undefined || f.statusMax !== undefined) q.status = { ...(f.statusMin !== undefined ? { $gte: f.statusMin } : {}), ...(f.statusMax !== undefined ? { $lte: f.statusMax } : {}) };
    if (f.errorCode) q.error_code = f.errorCode;
    if (f.from || f.to) q.occurred_at = { ...(f.from ? { $gte: f.from } : {}), ...(f.to ? { $lte: f.to } : {}) };
    const rows = (await this.c('request_log').find(q).sort({ _id: -1 }).limit(f.limit).toArray()).map((d) => toRow<RequestLogRow>(d, false)!);
    const users = await this.emailsById(rows.map((r) => r.user_id));
    return rows.map((r) => ({ ...r, user_email: r.user_id ? users.get(r.user_id)?.email ?? null : null }));
  }
  requestLogDurationsSince(since: string) {
    return this.c('request_log').find({ occurred_at: { $gt: since } }, { projection: { _id: 0, status: 1, duration_ms: 1, error_code: 1 } }).toArray() as unknown as Promise<{ status: number; duration_ms: number; error_code: string | null }[]>;
  }

  // ---- idempotency
  getIdempotency(userId: string, key: string) { return this.findOne<IdempotencyRow>('idempotency_keys', { user_id: userId, idem_key: key }); }
  putIdempotency(r: IdempotencyRow) { return this.insIgnore('idempotency_keys', { ...r }); }

  async counts(now: string) {
    const [users, organizations, projects, activeSessions] = await Promise.all([
      this.c('users').countDocuments(),
      this.c('organizations').countDocuments(),
      this.c('projects').countDocuments(),
      this.c('sessions').countDocuments({ revoked_at: null, expires_at: { $gt: now } }),
    ]);
    return { users, organizations, projects, activeSessions };
  }

  async debugFind(table: TableName, where: Row = {}) {
    if (!(TABLES as readonly string[]).includes(table)) throw new Error(`unknown table ${table}`);
    const filter: Doc = {};
    for (const [k, v] of Object.entries(where)) filter[k === 'id' && COLLECTIONS[table].hasId ? '_id' : k] = v;
    return this.find<Row>(table, filter as Filter<Doc>);
  }
  async bulkInsertRaw(table: TableName, rows: Row[]) {
    if (!rows.length) return;
    try {
      await this.c(table).insertMany(rows.map((r) => toDoc(table, r)), { ordered: true });
    } catch (e) {
      if (isDup(e)) throw new DuplicateKeyError(String((e as Error).message));
      throw e;
    }
  }
}
