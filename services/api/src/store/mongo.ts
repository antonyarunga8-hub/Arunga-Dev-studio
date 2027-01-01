// MongoDB implementation of Store (hosted environments, e.g. Atlas).
// - Documents keep the SQLite field names; `id` is stored as `_id` (UUID string).
// - Timestamps are ISO-8601 strings (lexicographically ordered, same as SQLite).
// - Collections are created with $jsonSchema validators; unique indexes mirror
//   every SQLite UNIQUE / PRIMARY KEY constraint.
// - Multi-document changes run in transactions (Atlas clusters, including M0,
//   are replica sets).
// The database user only needs the built-in readWrite role on this database.
import { isDeepStrictEqual } from 'node:util';
import { MongoClient, MongoServerError } from 'mongodb';
import type { ClientSession, Collection, Db, Document, Filter, IndexDescription } from 'mongodb';
import { CallerChangedError, ClaimLostError, DuplicateKeyError, KEYS, REQUEST_LOG_MAX_ROWS, TABLES, retentionCutoff } from './types.ts';
import type {
  AuditFilter, AuditRow, Caller, Effects, IdempotencyRow, InvitationRow, MembershipChange, MemberView, NotificationRow, OrgRemoval, OrgRow, ProfileChanges, ProjectRow,
  RequestLogFilter, RequestLogRow, Row, SessionRow, Store, TableName, UserRow,
} from './types.ts';

/**
 * Increase this when COLLECTIONS changes: the next start then updates the
 * validators of existing collections. Changes must be additive, so that the
 * previous release still runs (rollback).
 */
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
    const meta = this.db.collection<{ _id: number; name: string; applied_at: string }>('schema_migrations');
    const upgrade = !(await meta.findOne({ _id: { $gte: MONGO_SCHEMA_VERSION } }));
    const existing = new Set((await this.db.listCollections({}, { nameOnly: true }).toArray()).map((x) => x.name));
    for (const table of TABLES) {
      const spec = COLLECTIONS[table];
      const rules = { validator: { $jsonSchema: { bsonType: 'object', ...spec.schema } }, validationLevel: 'strict', validationAction: 'error' } as const;
      let found = existing.has(table);
      if (!found) {
        try {
          await this.db.createCollection(table, rules);
        } catch (e) {
          // 48 = NamespaceExists: another instance is starting at the same time.
          if (!(e instanceof MongoServerError && e.code === 48)) throw e;
          found = true;
        }
      }
      if (found && upgrade) await this.updateRules(table, rules);
      await this.c(table).createIndexes(spec.indexes);
    }
    // Recorded last, so an interrupted upgrade is repeated at the next start.
    await meta.updateOne({ _id: MONGO_SCHEMA_VERSION }, { $setOnInsert: { name: 'platform_foundation', applied_at: new Date().toISOString() } }, { upsert: true });
  }

  /**
   * Applies the current validator to an existing collection, if it differs. The
   * app's own database user cannot (collMod needs dbAdmin, not readWrite), so this
   * must not be attempted when nothing has changed, such as after an interrupted
   * first start.
   */
  private async updateRules(table: TableName, rules: { validator: Document; validationLevel: 'strict'; validationAction: 'error' }) {
    const [info] = await this.db.listCollections({ name: table }).toArray();
    const { validator, validationLevel, validationAction } = (info as { options?: Document } | undefined)?.options ?? {};
    if (isDeepStrictEqual({ validator, validationLevel, validationAction }, rules)) return;
    try {
      await this.db.command({ collMod: table, ...rules });
    } catch (e) {
      // 13 = Unauthorized. Atlas shared clusters answer 8000, which also covers
      // other failures, so match its wording too.
      const refused = e instanceof MongoServerError && (e.code === 13 || (e.code === 8000 && /not allowed to do action \[collMod\]/.test(e.message)));
      if (!refused) throw e;
      throw new Error(`The validation rules of collection "${table}" must be updated, which this database user may not do. Start this release once with a user that has the dbAdmin role on this database (see docs/MONGODB_MIGRATION.md)`, { cause: e });
    }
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
  /** Runs `fn` in one transaction and, if `made` says it changed something, saves its effects with it. */
  private change<T>(fn: (session: ClientSession) => Promise<T>, fx?: Effects, made: (result: T) => boolean = () => true): Promise<T> {
    return this.withTx(async (session) => {
      await this.checkCaller(session, fx?.by);
      const result = await fn(session);
      if (made(result)) await this.apply(session, fx);
      return result;
    });
  }
  /** Writes to what it checks, so a concurrent suspension, removal or role change conflicts instead of slipping past. */
  private async checkCaller(session: ClientSession, by?: Caller) {
    if (!by) return;
    const hold = async (table: TableName, filter: Filter<Doc>) => (await this.c(table).updateOne(filter, { $inc: { _lock: 1 } }, { session })).matchedCount > 0;
    if (!(await hold('users', { _id: by.userId, status: 'active' }))) throw new CallerChangedError(true);
    if (by.platformRole && !(await hold('users', { _id: by.userId, platform_role: by.platformRole }))) throw new CallerChangedError(false);
    if (by.org && !(await this.holdMembership(session, by.org.id, by.userId, by.org.role))) {
      throw new CallerChangedError(!(await this.holdMembership(session, by.org.id, by.userId)));
    }
    if (by.project && !(await hold('project_members', { project_id: by.project.id, user_id: by.userId, role: by.project.role }))) throw new CallerChangedError(false);
  }
  private async apply(session: ClientSession, fx?: Effects) {
    if (fx?.session) await this.ins('sessions', { ...fx.session }, session);
    if (fx?.replay) await this.completeClaim(session, fx.replay);
    for (const n of fx?.notify ?? []) await this.ins('notifications', { ...n }, session);
    for (const e of fx?.audit ?? []) await this.ins('audit_events', { ...e }, session);
  }
  private async completeClaim(session: ClientSession, r: IdempotencyRow) {
    const done = await this.c('idempotency_keys').updateOne(
      { user_id: r.user_id, idem_key: r.idem_key, status: 0, created_at: r.created_at },
      { $set: { status: r.status, response_json: r.response_json } },
      { session },
    );
    if (!done.matchedCount) throw new ClaimLostError();
  }
  /**
   * Checks that a membership (optionally with a role) exists and writes to it, so
   * a concurrent removal or role change conflicts instead of slipping past the check.
   */
  private async holdMembership(session: ClientSession, orgId: string, userId: string, role?: string) {
    const r = await this.c('org_members').updateOne({ org_id: orgId, user_id: userId, ...(role ? { role } : {}) }, { $inc: { _lock: 1 } }, { session });
    return r.matchedCount > 0;
  }
  private async lock(session: ClientSession, table: 'organizations' | 'projects', id: string) {
    await this.c(table).updateOne({ _id: id }, { $inc: { _lock: 1 } }, { session });
  }
  /** Whether someone else is an owner too, and can sign in: a suspended owner does not count. */
  private async hasOtherOwner(session: ClientSession, table: 'org_members' | 'project_members', key: 'org_id' | 'project_id', scopeId: string, userId: string) {
    const others = await this.c(table).find({ [key]: scopeId, role: 'owner', user_id: { $ne: userId } }, { session, projection: { user_id: 1 } }).toArray();
    return !!(await this.c('users').findOne({ _id: { $in: others.map((m) => m.user_id) }, status: 'active' }, { session, projection: { _id: 1 } }));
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
    apply: (member: Filter<Doc>, session: ClientSession) => Promise<unknown>, fx?: Effects,
  ): Promise<MembershipChange> {
    const losesOwner = expectedRole === 'owner' && nextRole !== 'owner';
    return this.change<MembershipChange>(async (session) => {
      if (losesOwner) await this.lock(session, scope.parent, scopeId);
      const member: Filter<Doc> = { [scope.key]: scopeId, user_id: userId };
      const current = await this.c(scope.table).findOne(member, { session });
      if (current?.role !== expectedRole) return 'stale';
      if (losesOwner && !(await this.hasOtherOwner(session, scope.table, scope.key, scopeId, userId))) return 'last_owner';
      await apply(member, session);
      return 'ok';
    }, fx, (r) => r === 'ok');
  }

  // ---- users
  getUserById(id: string) { return this.findOne<UserRow>('users', { _id: id }); }
  getUserByEmail(email: string) { return this.findOne<UserRow>('users', { email: email.toLowerCase() }); }
  insertUser(u: UserRow, fx?: Effects) { return this.change((session) => this.ins('users', { ...u, email: u.email.toLowerCase() }, session), fx); }
  updateUserProfile(id: string, changes: ProfileChanges, now: string, fx?: Effects) {
    return this.change(async (session) => {
      // An overlapping update writes the same document, so one conflicts, retries and reads the other's result.
      const user = await this.c('users').findOne({ _id: id }, { session, projection: { settings_json: 1 } });
      if (!user) return;
      await this.c('users').updateOne({ _id: id }, { $set: {
        ...(changes.displayName !== undefined ? { display_name: changes.displayName } : {}),
        ...(changes.settings ? { settings_json: JSON.stringify({ ...JSON.parse(user.settings_json), ...changes.settings }) } : {}),
        updated_at: now,
      } }, { session });
    }, fx);
  }
  changePassword(userId: string, verifiedHash: string, hash: string, keepSessionId: string | null, now: string, fx?: Effects) {
    return this.change(async (session) => {
      const changed = await this.c('users').updateOne({ _id: userId, password_hash: verifiedHash, status: 'active' }, { $set: { password_hash: hash, updated_at: now } }, { session });
      if (!changed.matchedCount) return false;
      await this.c('sessions').updateMany(
        { user_id: userId, revoked_at: null, ...(keepSessionId ? { _id: { $ne: keepSessionId } } : {}) },
        { $set: { revoked_at: now } },
        { session },
      );
      return true;
    }, fx, Boolean);
  }
  setPlatformRole(userId: string, role: string | null, now: string, fx?: Effects) {
    return this.change(async (session) => {
      await this.c('users').updateOne({ _id: userId }, { $set: { platform_role: role, updated_at: now } }, { session });
    }, fx);
  }
  setUserStatus(userId: string, from: string, to: string, now: string, fx?: Effects) {
    return this.change(async (session) => {
      const r = await this.c('users').updateOne({ _id: userId, status: from }, { $set: { status: to, updated_at: now } }, { session });
      if (r.matchedCount === 0) return false;
      if (to !== 'active') {
        await this.c('sessions').updateMany({ user_id: userId, revoked_at: null }, { $set: { revoked_at: now } }, { session });
        await this.c('invitations').updateMany({ invited_by: userId, status: 'pending' }, { $set: { status: 'revoked' } }, { session });
      }
      return true;
    }, fx, Boolean);
  }

  // ---- sessions
  insertSession(s: SessionRow, verifiedHash: string, fx?: Effects) {
    return this.change(async (session) => {
      // Writes to the account, so a concurrent password change or suspension conflicts instead of missing this session.
      const held = await this.c('users').updateOne({ _id: s.user_id, password_hash: verifiedHash, status: 'active' }, { $inc: { _lock: 1 } }, { session });
      if (!held.matchedCount) return false;
      await this.ins('sessions', { ...s }, session);
      return true;
    }, fx, Boolean);
  }
  async findSessionByTokenHash(tokenHash: string) {
    const session = await this.findOne<SessionRow>('sessions', { token_hash: tokenHash });
    if (!session) return null;
    const user = await this.getUserById(session.user_id);
    return user ? { session, user } : null;
  }
  async touchSession(id: string, now: string) { await this.c('sessions').updateOne({ _id: id }, { $set: { last_seen_at: now } }); }
  revokeSession(id: string, now: string, fx?: Effects) {
    return this.change(async (session) => {
      await this.c('sessions').updateOne({ _id: id, revoked_at: null }, { $set: { revoked_at: now } }, { session });
    }, fx);
  }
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
  createOrgWithOwner(org: OrgRow, ownerUserId: string, now: string, fx?: Effects) {
    return this.change(async (session) => {
      await this.ins('organizations', { ...org }, session);
      await this.ins('org_members', { org_id: org.id, user_id: ownerUserId, role: 'owner', created_at: now }, session);
    }, fx);
  }
  updateOrgName(id: string, name: string, expectedVersion: number, now: string, fx?: Effects) {
    return this.change(async (session) => {
      const r = await this.c('organizations').updateOne({ _id: id, version: expectedVersion }, { $set: { name, updated_at: now }, $inc: { version: 1 } }, { session });
      return r.matchedCount > 0;
    }, fx, Boolean);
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
  setOrgMemberRole(orgId: string, userId: string, expectedRole: string, role: string, fx?: Effects, revokeSent?: 'all' | 'admin') {
    return this.changeMembership({ parent: 'organizations', table: 'org_members', key: 'org_id' }, orgId, userId, expectedRole, role, async (member, session) => {
      // An invitation being sent at the same time writes to this membership too (checkCaller), so one of the two conflicts and retries.
      await this.c('org_members').updateOne(member, { $set: { role } }, { session });
      if (!revokeSent) return;
      await this.c('invitations').updateMany(
        { org_id: orgId, invited_by: userId, status: 'pending', ...(revokeSent === 'admin' ? { org_role: 'admin' } : {}) },
        { $set: { status: 'revoked' } },
        { session },
      );
    }, fx);
  }
  removeOrgMember(orgId: string, userId: string, expectedRole: string, opts: { now: string; transferTo?: string; by?: Caller }, fx?: (removal: OrgRemoval) => Effects) {
    const refused = (result: OrgRemoval['result'], projects: OrgRemoval['projects'] = []): OrgRemoval => ({ result, projects, revokedInvitations: 0 });
    return this.withTx<OrgRemoval>(async (session) => {
      await this.checkCaller(session, opts.by);
      // Overlapping owner removals and new invitations write to the organization too, so they conflict with this.
      await this.lock(session, 'organizations', orgId);
      const member = await this.c('org_members').findOne({ org_id: orgId, user_id: userId }, { session });
      if (member?.role !== expectedRole) return refused('stale');
      if (expectedRole === 'owner' && !(await this.hasOtherOwner(session, 'org_members', 'org_id', orgId, userId))) return refused('last_owner');

      const mine = await this.c('project_members').find({ user_id: userId }, { session }).toArray();
      const inOrg = await this.c('projects').find({ org_id: orgId, _id: { $in: mine.map((m) => m.project_id) } }, { session, projection: { name: 1 } }).sort({ _id: 1 }).toArray();
      const projects: OrgRemoval['projects'] = [];
      for (const p of inOrg) {
        if (mine.find((m) => m.project_id === p._id)!.role !== 'owner') continue;
        // As in changeMembership: two owners of one project leaving at once must conflict.
        await this.lock(session, 'projects', p._id);
        if (!(await this.hasOtherOwner(session, 'project_members', 'project_id', p._id, userId))) projects.push({ id: p._id, name: p.name });
      }
      if (projects.length) {
        if (!opts.transferTo) return refused('sole_project_owner', projects);
        if (!(await this.holdMembership(session, orgId, opts.transferTo, 'owner'))) return refused('stale');
        for (const p of projects) {
          await this.c('project_members').updateOne(
            { project_id: p.id, user_id: opts.transferTo },
            { $set: { role: 'owner' }, $setOnInsert: { created_at: opts.now } },
            { upsert: true, session },
          );
        }
      }
      const user = await this.c('users').findOne({ _id: userId }, { session, projection: { email: 1 } });
      const revoked = await this.c('invitations').updateMany(
        { org_id: orgId, status: 'pending', $or: [{ invited_by: userId }, ...(user ? [{ email: user.email }] : [])] },
        { $set: { status: 'revoked' } },
        { session },
      );
      await this.c('project_members').deleteMany({ user_id: userId, project_id: { $in: inOrg.map((p) => p._id) } }, { session });
      await this.c('org_members').deleteOne({ org_id: orgId, user_id: userId }, { session });
      const removal: OrgRemoval = { result: 'ok', projects, revokedInvitations: revoked.modifiedCount };
      await this.apply(session, fx?.(removal));
      return removal;
    });
  }
  async isEmailOrgMember(orgId: string, email: string) {
    const u = await this.getUserByEmail(email);
    return !!u && !!(await this.getOrgRole(orgId, u.id));
  }

  // ---- invitations
  insertInvitation(i: InvitationRow, fx?: Effects) {
    const email = i.email.toLowerCase();
    return this.change(async (session) => {
      // Invitations of one organization are created one at a time, so the duplicate check holds.
      await this.lock(session, 'organizations', i.org_id);
      const pending = { org_id: i.org_id, email, project_id: i.project_id, status: 'pending', expires_at: { $gt: i.created_at } };
      if ((await this.c('invitations').countDocuments(pending, { limit: 1, session })) > 0) return false;
      await this.ins('invitations', { ...i, email }, session);
      return true;
    }, fx, Boolean);
  }
  getInvitation(id: string) { return this.findOne<InvitationRow>('invitations', { _id: id }); }
  getInvitationByTokenHash(hash: string) { return this.findOne<InvitationRow>('invitations', { token_hash: hash }); }
  listOrgInvitations(orgId: string) { return this.find<InvitationRow>('invitations', { org_id: orgId }, { created_at: -1 }); }
  revokePendingInvitation(id: string, orgId: string, fx?: Effects) {
    return this.change(async (session) => (await this.c('invitations').updateOne({ _id: id, org_id: orgId, status: 'pending' }, { $set: { status: 'revoked' } }, { session })).matchedCount > 0, fx, Boolean);
  }
  async listPendingInvitationsForEmail(email: string, now: string) {
    const invs = await this.find<InvitationRow>('invitations', { email: email.toLowerCase(), status: 'pending', expires_at: { $gt: now } }, { created_at: -1 });
    const orgs = new Map((await this.find<OrgRow>('organizations', { _id: { $in: [...new Set(invs.map((i) => i.org_id))] } })).map((o) => [o.id, o.name]));
    return invs.filter((i) => orgs.has(i.org_id)).map((i) => ({ ...i, org_name: orgs.get(i.org_id)! }));
  }
  acceptInvitation(inv: InvitationRow, userId: string, now: string, fx?: Effects) {
    return this.change(async (session) => {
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
    }, fx, Boolean);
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
  createProjectWithOwner(p: ProjectRow, ownerUserId: string, now: string, fx?: Effects) {
    return this.change(async (session) => {
      if (!(await this.holdMembership(session, p.org_id, ownerUserId))) return false;
      await this.ins('projects', { ...p }, session);
      await this.ins('project_members', { project_id: p.id, user_id: ownerUserId, role: 'owner', created_at: now }, session);
      return true;
    }, fx, Boolean);
  }
  updateProject(id: string, name: string, description: string, expectedVersion: number, now: string, fx?: Effects) {
    return this.change(async (session) => {
      const r = await this.c('projects').updateOne({ _id: id, version: expectedVersion }, { $set: { name, description, updated_at: now }, $inc: { version: 1 } }, { session });
      return r.matchedCount > 0;
    }, fx, Boolean);
  }
  setProjectStatus(id: string, status: string, now: string, fx?: Effects) {
    return this.change(async (session) => {
      await this.c('projects').updateOne({ _id: id }, { $set: { status, updated_at: now }, $inc: { version: 1 } }, { session });
    }, fx);
  }
  async getProjectRole(projectId: string, userId: string) {
    return (await this.findOne<{ role: string }>('project_members', { project_id: projectId, user_id: userId }))?.role ?? null;
  }
  listProjectMembers(projectId: string) { return this.members('project_members', { project_id: projectId }); }
  addProjectMember(orgId: string, projectId: string, userId: string, role: string, now: string, fx?: Effects) {
    return this.change(async (session) => {
      if (!(await this.holdMembership(session, orgId, userId))) return false;
      await this.ins('project_members', { project_id: projectId, user_id: userId, role, created_at: now }, session);
      return true;
    }, fx, Boolean);
  }
  setProjectMemberRole(projectId: string, userId: string, expectedRole: string, role: string, fx?: Effects) {
    return this.changeMembership({ parent: 'projects', table: 'project_members', key: 'project_id' }, projectId, userId, expectedRole, role,
      (member, session) => this.c('project_members').updateOne(member, { $set: { role } }, { session }), fx);
  }
  removeProjectMember(projectId: string, userId: string, expectedRole: string, fx?: Effects) {
    return this.changeMembership({ parent: 'projects', table: 'project_members', key: 'project_id' }, projectId, userId, expectedRole, null,
      (member, session) => this.c('project_members').deleteOne(member, { session }), fx);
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
  async reserveIdempotency(r: IdempotencyRow, staleBefore: string): Promise<IdempotencyRow | null> {
    const key = { user_id: r.user_id, idem_key: r.idem_key };
    // The unique index decides between concurrent claims, including two takeovers of one stale record.
    await this.c('idempotency_keys').deleteOne({ ...key, status: 0, created_at: { $lt: staleBefore } });
    try {
      await this.ins('idempotency_keys', { ...r });
      return null;
    } catch (e) {
      if (!(e instanceof DuplicateKeyError)) throw e;
      // Gone again: its request was refused and gave the key back. Report it as still in progress.
      return (await this.getIdempotency(r.user_id, r.idem_key)) ?? r;
    }
  }
  async releaseIdempotency(r: IdempotencyRow) {
    await this.c('idempotency_keys').deleteOne({ user_id: r.user_id, idem_key: r.idem_key, status: 0, created_at: r.created_at });
  }

  async purgeExpired(now: Date, maxRequestLogRows = REQUEST_LOG_MAX_ROWS) {
    const purge = async (table: TableName, column: string, kind: Parameters<typeof retentionCutoff>[1]) =>
      (await this.c(table).deleteMany({ [column]: { $lt: retentionCutoff(now, kind) } })).deletedCount;
    const trimRequestLog = async () => {
      const [oldestKept] = await this.c('request_log').find({}, { projection: { occurred_at: 1 } })
        .sort({ occurred_at: -1 }).skip(maxRequestLogRows - 1).limit(1).toArray();
      return oldestKept ? (await this.c('request_log').deleteMany({ occurred_at: { $lt: oldestKept.occurred_at } })).deletedCount : 0;
    };
    return {
      requestLog: await purge('request_log', 'occurred_at', 'requestLog') + await trimRequestLog(),
      idempotencyKeys: await purge('idempotency_keys', 'created_at', 'idempotencyKeys'),
      auditEvents: await purge('audit_events', 'occurred_at', 'auditEvents'),
    };
  }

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
  rawCount(table: TableName) { return this.c(table).countDocuments(); }
  async rawByKeys(table: TableName, keys: Row[]) {
    if (table === 'request_log') throw new Error('request_log has no key');
    if (!keys.length) return [];
    if (COLLECTIONS[table].hasId) return this.find<Row>(table, { _id: { $in: keys.map((k) => k.id) } });
    return this.find<Row>(table, { $or: keys.map((key) => Object.fromEntries(KEYS[table].map((k) => [k, key[k]]))) });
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
