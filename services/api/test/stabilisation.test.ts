// Regression tests for the Phase 1B audit findings. The IDs in the test names
// refer to that audit's issue register.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import type { Config } from '../src/config.ts';
import type { Store } from '../src/store/types.ts';
import { addOrgMember, createOrg, createProject, makeApp, makeStore, overlapping, signUp } from './helpers.ts';
import type { TestUser } from './helpers.ts';

const post = (u: TestUser, path: string, body: object = {}, headers: Record<string, string> = {}) =>
  u.agent.post(`/api/v1${path}`).set('x-csrf-token', u.csrf).set(headers).send(body);
const patch = (u: TestUser, path: string, body: object) => u.agent.patch(`/api/v1${path}`).set('x-csrf-token', u.csrf).send(body);
const del = (u: TestUser, path: string) => u.agent.delete(`/api/v1${path}`).set('x-csrf-token', u.csrf);

/** The same store with some methods replaced. */
const withOverrides = (store: Store, overrides: Record<string, (...args: never[]) => unknown>): Store => new Proxy(store, {
  get(target, key) {
    if (typeof key === 'string' && key in overrides) return overrides[key];
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  },
});

// ---- P0-1 invitations outlive the people they concern

test('P0-1: a removed member cannot return with an older invitation', async () => {
  const { app, store } = await makeApp();
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const project = await createProject(owner, org.id);
  const member = await addOrgMember(app, owner, org.id);
  const inv = await post(owner, `/organizations/${org.id}/invitations`, { email: member.email, orgRole: 'admin', projectId: project.id, projectRole: 'lead' });
  assert.equal(inv.status, 201);

  assert.equal((await del(owner, `/organizations/${org.id}/members/${member.id}`)).status, 204);

  assert.equal((await post(member, '/invitations/accept', { token: inv.body.acceptToken })).status, 404);
  assert.equal(await store.getOrgRole(org.id, member.id), null);
  assert.equal((await store.getInvitation(inv.body.invitation.id))!.status, 'revoked');
});

test('P0-1: invitations sent by a removed member stop working; other invitations are unaffected', async () => {
  const { app } = await makeApp();
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const admin = await addOrgMember(app, owner, org.id, 'admin');
  const [a, b] = [await signUp(app), await signUp(app)];
  const fromAdmin = await post(admin, `/organizations/${org.id}/invitations`, { email: a.email });
  const fromOwner = await post(owner, `/organizations/${org.id}/invitations`, { email: b.email });
  assert.equal((await del(owner, `/organizations/${org.id}/members/${admin.id}`)).status, 204);
  assert.equal((await post(a, '/invitations/accept', { token: fromAdmin.body.acceptToken })).status, 404);
  assert.equal((await post(b, '/invitations/accept', { token: fromOwner.body.acceptToken })).status, 200);
});

test('P0-1: an invitation cannot be created by someone removed while the request was running', async () => {
  const { store, config } = await makeApp();
  let removeNow: (() => Promise<unknown>) | null = null;
  const app = createApp(withOverrides(store, {
    isEmailOrgMember: async (...a: Parameters<Store['isEmailOrgMember']>) => { await removeNow?.(); removeNow = null; return store.isEmailOrgMember(...a); },
  }), config).app;
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const admin = await addOrgMember(app, owner, org.id, 'admin');
  removeNow = async () => { assert.equal((await del(owner, `/organizations/${org.id}/members/${admin.id}`)).status, 204); };
  const res = await post(admin, `/organizations/${org.id}/invitations`, { email: 'late@arunga.test' });
  assert.equal(res.status, 404);
  assert.equal((await store.debugFind('invitations', { email: 'late@arunga.test' })).length, 0);
});

// ---- P0-2, P2-5 configuration

function withEnv<T>(env: Record<string, string | undefined>, fn: () => T): T {
  const prev = { ...process.env };
  try {
    for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    return fn();
  } finally {
    process.env = prev;
  }
}
const mongoEnv = { DATABASE_DRIVER: 'mongodb', MONGODB_URI: 'mongodb+srv://db.example', MONGODB_DB_NAME: 'x', ALLOWED_ORIGINS: 'https://studio.example' };

test('P0-2: an unrecognised NODE_ENV is refused instead of falling back to development rules', () => {
  for (const NODE_ENV of ['prod', 'Production', 'staging']) assert.throws(() => withEnv({ NODE_ENV }, () => loadConfig()), /NODE_ENV/, NODE_ENV);
});

test('P0-2: MongoDB needs NODE_ENV and the database name to be set explicitly', () => {
  assert.throws(() => withEnv({ ...mongoEnv, NODE_ENV: undefined }, () => loadConfig()), /NODE_ENV/);
  assert.throws(() => withEnv({ ...mongoEnv, NODE_ENV: 'production', MONGODB_DB_NAME: undefined }, () => loadConfig()), /MONGODB_DB_NAME/);
  assert.equal(withEnv({ ...mongoEnv, NODE_ENV: 'production' }, () => loadConfig()).mongodbDbName, 'x');
});

test('P2-5: invalid numeric settings are refused at startup; empty ones use the default', () => {
  const bad: Record<string, string>[] = [{ SESSION_TTL_DAYS: '14d' }, { SESSION_TTL_DAYS: '0' }, { PORT: 'abc' }, { PORT: '70000' }, { TRUST_PROXY: '-1' }, { TRUST_PROXY: 'yes' }];
  for (const env of bad) assert.throws(() => withEnv(env, () => loadConfig()), new RegExp(Object.keys(env)[0]), JSON.stringify(env));
  const c = withEnv({ SESSION_TTL_DAYS: '', PORT: '', API_PORT: undefined, TRUST_PROXY: undefined }, () => loadConfig({ env: 'test' }));
  assert.deepEqual([c.sessionTtlDays, c.port], [14, 4000]);
});

// ---- P0-3, P0-4 idempotency

test('P0-4: a retry while the first request is still running does not create a second organization', async () => {
  const { store, config } = await makeApp();
  const app = createApp(overlapping(store), config).app;
  const u = await signUp(app);
  for (const gap of [0, 15, 40, 70]) {
    const name = `Twice ${gap}`;
    const send = () => post(u, '/organizations', { name }, { 'Idempotency-Key': `gap-${gap}` });
    const first = send().then((r) => r);
    await new Promise((r) => setTimeout(r, gap));
    const results = await Promise.all([first, send()]);
    assert.equal((await store.debugFind('organizations', { name })).length, 1, `gap ${gap}`);
    assert.ok(results.some((r) => r.status === 201), `gap ${gap}`);
    for (const r of results) assert.ok(r.status === 201 || (r.status === 409 && r.headers['retry-after']), `gap ${gap}: ${r.status}`);
    const replay = await send();
    assert.equal(replay.status, 201);
    assert.equal(replay.headers['idempotent-replayed'], 'true');
  }
});

test('P0-4: a refused request does not use up its key', async () => {
  const { app } = await makeApp();
  const u = await signUp(app);
  const org = await createOrg(u);
  const p = await createProject(u, org.id, 'Taken');
  const send = () => post(u, '/projects', { orgId: org.id, name: 'Other', slug: p.slug }, { 'Idempotency-Key': 'k' });
  const first = await send();
  const second = await send();
  assert.deepEqual([first.status, second.status], [409, 409]);
  assert.equal(second.headers['idempotent-replayed'], undefined);
  assert.notEqual(first.body.error.requestId, second.body.error.requestId);
});

test('P0-3: the server survives a client that disconnects while its replay record cannot be saved', () => {
  // In a child process: the failure being tested would end this one.
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('./fixtures/abandoned-request.ts', import.meta.url))], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /still serving: 200/);
});

// ---- P1-1 audit entries are part of the change

test('P1-1: no change is saved without its audit entry', async () => {
  const { app, store } = await makeApp({ logLevel: 'silent' }); // the refused entries would fill the log
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const project = await createProject(owner, org.id);
  const member = await addOrgMember(app, owner, org.id, 'member', { id: project.id, role: 'developer' });
  const other = await addOrgMember(app, owner, org.id);
  const invited = await signUp(app);
  const inv = await post(owner, `/organizations/${org.id}/invitations`, { email: invited.email });
  const O = `/organizations/${org.id}`;
  const P = `/projects/${project.id}`;
  const changes: [string, () => request.Test][] = [
    ['register', () => request(app).post('/api/v1/auth/register').send({ email: 'unaudited@arunga.test', password: 'correct-horse-battery-staple', displayName: 'U' })],
    ['login', () => request(app).post('/api/v1/auth/login').send({ email: owner.email, password: 'correct-horse-battery-staple' })],
    ['password', () => post(owner, '/auth/password', { currentPassword: 'correct-horse-battery-staple', newPassword: 'another-long-password' })],
    ['logout', () => post(owner, '/auth/logout')],
    ['profile', () => patch(owner, '/users/me', { displayName: 'Changed' })],
    ['org create', () => post(owner, '/organizations', { name: 'Unaudited' })],
    ['org rename', () => patch(owner, O, { name: 'Unaudited', version: 1 })],
    ['org role', () => patch(owner, `${O}/members/${member.id}`, { role: 'admin' })],
    ['org remove', () => del(owner, `${O}/members/${member.id}`)],
    ['invite', () => post(owner, `${O}/invitations`, { email: 'nobody@arunga.test' })],
    ['invite revoke', () => post(owner, `${O}/invitations/${inv.body.invitation.id}/revoke`)],
    ['invite accept', () => post(invited, '/invitations/accept', { token: inv.body.acceptToken })],
    ['project create', () => post(owner, '/projects', { orgId: org.id, name: 'Unaudited' })],
    ['project update', () => patch(owner, P, { name: 'Unaudited', version: 1 })],
    ['project archive', () => post(owner, `${P}/archive`)],
    ['project add', () => post(owner, `${P}/members`, { userId: other.id, role: 'reviewer' })],
    ['project role', () => patch(owner, `${P}/members/${member.id}`, { role: 'lead' })],
    ['project remove', () => del(owner, `${P}/members/${member.id}`)],
  ];
  const watched = ['users', 'sessions', 'organizations', 'org_members', 'projects', 'project_members', 'invitations', 'notifications'] as const;
  // last_seen_at is refreshed by every authenticated request, whatever its outcome.
  const snapshot = async () => JSON.stringify(await Promise.all(watched.map(async (t) => (await store.debugFind(t)).map((r) => ({ ...r, last_seen_at: undefined })))));
  const audits = async () => (await store.debugFind('audit_events')).length;

  // Entries are rejected by the database itself: SQLite and MongoDB both validate `outcome`.
  await breakAudit(store);
  const [before, auditsBefore] = [await snapshot(), await audits()];
  for (const [name, change] of changes) {
    const res = await change();
    assert.equal(res.status, 500, `${name}: ${res.status} ${JSON.stringify(res.body)}`);
    assert.equal(await snapshot(), before, `${name} left a change behind`);
  }
  assert.equal(await audits(), auditsBefore);
});

/** Makes the database refuse new audit entries, inside or outside a transaction. */
async function breakAudit(store: Store) {
  const s = store as unknown as { driver: string; db: { exec(sql: string): void; dropCollection(name: string): Promise<unknown>; createCollection(name: string, options: object): Promise<unknown> } };
  if (s.driver === 'sqlite') s.db.exec("CREATE TRIGGER no_audit BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END");
  else {
    // Recreated rather than changed: the test user on Atlas has readWrite, which excludes collMod.
    await s.db.dropCollection('audit_events');
    await s.db.createCollection('audit_events', { validator: { never: true } });
  }
}

// ---- P1-2, P1-3 memberships and ownership

test('P1-2: someone removed from the organization while being added to a project is not added', async () => {
  const { store, config } = await makeApp();
  let remove: (() => Promise<unknown>) | null = null;
  const app = createApp(withOverrides(store, {
    getProjectRole: async (...a: Parameters<Store['getProjectRole']>) => { const r = remove; remove = null; await r?.(); return store.getProjectRole(...a); },
  }), config).app;
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const project = await createProject(owner, org.id);
  const member = await addOrgMember(app, owner, org.id);
  const admin = await addOrgMember(app, owner, org.id, 'admin');
  // First lookup is the caller's own project role; the second is the new member's.
  remove = async () => { remove = async () => { assert.equal((await del(admin, `/organizations/${org.id}/members/${member.id}`)).status, 204); }; };
  const res = await post(owner, `/projects/${project.id}/members`, { userId: member.id, role: 'lead' });
  assert.equal(res.status, 422);
  assert.equal((await store.debugFind('project_members', { user_id: member.id })).length, 0);
});

test('P1-3: removing the only owner of a project is refused until ownership is transferred', async () => {
  const { app, store } = await makeApp();
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const member = await addOrgMember(app, owner, org.id);
  const admin = await addOrgMember(app, owner, org.id, 'admin');
  const project = await createProject(member, org.id, 'Solo');
  const path = `/organizations/${org.id}/members/${member.id}`;

  for (const who of [owner, admin, member]) {
    const res = await del(who, path);
    assert.equal(res.status, 409);
    assert.deepEqual(res.body.error.details, { reason: 'sole_project_owner', projects: [{ id: project.id, name: 'Solo' }] });
  }
  assert.equal(await store.getProjectRole(project.id, member.id), 'owner', 'nothing changed');
  assert.equal((await del(admin, `${path}?transferProjects=true`)).status, 403, 'only organization owners can take ownership');
  assert.equal((await del(member, `${path}?transferProjects=true`)).status, 422, 'not possible when leaving yourself');

  assert.equal((await del(owner, `${path}?transferProjects=true`)).status, 204);
  assert.equal(await store.getProjectRole(project.id, owner.id), 'owner');
  assert.equal(await store.getProjectRole(project.id, member.id), null);
  const events = await store.queryAudit({ projectId: project.id, action: 'project.ownership.transfer', limit: 10 });
  assert.deepEqual(events.map((e) => JSON.parse(e.metadata_json)), [{ from: member.id, to: owner.id, reason: 'org_member_removed' }]);
});

test('P1-3: two project owners leaving the organization at once cannot leave the project ownerless', async () => {
  const { store, config } = await makeApp();
  const app = createApp(overlapping(store), config).app;
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const a = await addOrgMember(app, owner, org.id);
  const b = await addOrgMember(app, owner, org.id);
  const project = await createProject(a, org.id);
  assert.equal((await post(a, `/projects/${project.id}/members`, { userId: b.id, role: 'owner' })).status, 201);
  const results = await Promise.all([a, b].map((u) => del(u, `/organizations/${org.id}/members/${u.id}`)));
  assert.deepEqual(results.map((r) => r.status).sort(), [204, 409]);
  assert.equal((await store.debugFind('project_members', { project_id: project.id, role: 'owner' })).length, 1);
});

// ---- P1-4 retention

test('P1-4: records past their retention period are deleted and newer ones kept', async () => {
  const store = await makeStore();
  const now = new Date('2026-12-29T12:00:00.000Z');
  const ago = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
  const log = (id: string, at: string) => ({ request_id: id, occurred_at: at, method: 'GET', route: '/', path: '/', status: 200, duration_ms: 1, user_id: null, error_code: null, ip: null });
  const event = (id: string, at: string) => ({ id, occurred_at: at, actor_user_id: null, org_id: null, project_id: null, action: 'x', target_type: null, target_id: null, outcome: 'success', request_id: null, ip: null, metadata_json: '{}' });
  const key = (k: string, at: string) => ({ user_id: 'u', idem_key: k, method: 'POST', path: '/', request_hash: 'h', status: 201, response_json: '{}', created_at: at });
  await store.bulkInsertRaw('request_log', [log('old', ago(31)), log('new', ago(29))]);
  await store.bulkInsertRaw('audit_events', [event('old', ago(366)), event('new', ago(364))]);
  await store.bulkInsertRaw('idempotency_keys', [key('old', ago(3)), key('new', ago(1))]);
  assert.deepEqual(await store.purgeExpired(now), { requestLog: 1, idempotencyKeys: 1, auditEvents: 1 });
  assert.deepEqual((await store.debugFind('request_log')).map((r) => r.request_id), ['new']);
  assert.deepEqual((await store.debugFind('audit_events')).map((r) => r.id), ['new']);
  assert.deepEqual((await store.debugFind('idempotency_keys')).map((r) => r.idem_key), ['new']);
});

// ---- P2

test('P2-1: inviting the same person twice at once creates one invitation', async () => {
  const { store, config } = await makeApp();
  const app = createApp(overlapping(store), config).app;
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const invite = () => post(owner, `/organizations/${org.id}/invitations`, { email: 'dup@arunga.test' });
  const results = await Promise.all([invite(), invite()]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
  assert.equal((await store.debugFind('invitations', { email: 'dup@arunga.test' })).length, 1);
});

test('P2-6: a database outage is reported as 503, and liveness does not depend on it', async () => {
  const { store, config } = await makeApp();
  const down = async () => { throw Object.assign(new Error('database is not open'), { code: 'ERR_INVALID_STATE' }); };
  const app = createApp(new Proxy(store, { get: (t, k) => (typeof Reflect.get(t, k, t) === 'function' ? down : Reflect.get(t, k, t)) }), { ...config, logLevel: 'silent' }).app;
  const cookie = 'ads_session=something';
  assert.equal((await request(app).get('/api/v1/health/live').set('Cookie', cookie)).status, 200);
  assert.equal((await request(app).get('/api/v1/health/ready').set('Cookie', cookie)).status, 503);
  const res = await request(app).get('/api/v1/users/me').set('Cookie', cookie);
  assert.equal(res.status, 503);
  assert.equal(res.body.error.code, 'UNAVAILABLE');
  assert.ok(res.headers['retry-after']);
});

async function platformUsers(overrides: Partial<Config> = {}) {
  const made = await makeApp(overrides);
  const admin = await signUp(made.app, 'admin@arunga.test');
  const support = await signUp(made.app);
  await made.store.setPlatformRole(support.id, 'support_engineer', new Date().toISOString());
  return { ...made, admin, support };
}

test('P2-7: support engineers see less than administrators, and what either reads is audited', async () => {
  const { app, store, admin, support } = await platformUsers();
  const u = await signUp(app);
  await u.agent.post('/api/v1/organizations').set('x-csrf-token', u.csrf).set('X-Request-Id', 'support-trace-1').send({ name: 'Traced' });
  const get = (who: TestUser, path: string) => who.agent.get(`/api/v1/admin${path}`);
  assert.equal((await get(support, '/health')).status, 200);
  assert.equal((await get(support, '/requests')).status, 200);
  assert.equal((await get(support, '/audit')).status, 403);
  const asSupport = await get(support, '/requests/support-trace-1');
  assert.deepEqual([asSupport.body.auditEvents, asSupport.body.auditEventsHidden], [[], true]);
  const asAdmin = await get(admin, '/requests/support-trace-1');
  assert.deepEqual([asAdmin.body.auditEvents.length, asAdmin.body.auditEventsHidden], [1, false]);
  assert.equal((await get(admin, '/audit')).status, 200);
  const reads = async (who: TestUser) => (await store.queryAudit({ actorUserId: who.id, limit: 50, ascending: true })).map((e) => e.action).filter((x) => x.startsWith('admin.'));
  assert.deepEqual(await reads(support), ['admin.requests.read', 'admin.request.read']);
  assert.deepEqual(await reads(admin), ['admin.request.read', 'admin.audit.read']);
});

test('P2-8: an administrator can suspend and reinstate an account', async () => {
  const { app, store, admin, support } = await platformUsers();
  const u = await signUp(app);
  const found = await post(admin, '/admin/users/lookup', { email: u.email.toUpperCase() });
  assert.deepEqual([found.status, found.body.user.id, found.body.user.status], [200, u.id, 'active']);
  assert.equal((await post(support, `/admin/users/${u.id}/suspend`, { reason: 'test' })).status, 403);
  assert.equal((await post(admin, `/admin/users/${admin.id}/suspend`, { reason: 'test' })).status, 409, 'not yourself');
  assert.equal((await post(admin, `/admin/users/${support.id}/suspend`, { reason: 'test' })).status, 409, 'not platform staff');

  assert.equal((await post(admin, `/admin/users/${u.id}/suspend`, { reason: 'Abuse report' })).status, 200);
  assert.equal((await u.agent.get('/api/v1/users/me')).status, 401);
  const login = () => request(app).post('/api/v1/auth/login').send({ email: u.email, password: 'correct-horse-battery-staple' });
  assert.equal((await login()).status, 401);
  assert.equal((await post(admin, `/admin/users/${u.id}/suspend`, { reason: 'again' })).status, 409);

  assert.equal((await post(admin, `/admin/users/${u.id}/reinstate`, { reason: 'Resolved' })).status, 200);
  assert.equal((await u.agent.get('/api/v1/users/me')).status, 401, 'old sessions stay revoked');
  assert.equal((await login()).status, 200);
  const events = await store.queryAudit({ limit: 50, ascending: true, actorUserId: admin.id });
  assert.deepEqual(events.filter((e) => e.target_id === u.id && e.outcome === 'success').map((e) => [e.action, JSON.parse(e.metadata_json).reason]),
    [['admin.user.read', undefined], ['admin.user.suspend', 'Abuse report'], ['admin.user.reinstate', 'Resolved']]);
});

// ---- Phase 1D findings

/** The three routes that accept an Idempotency-Key, with the store method that makes the change. */
async function idempotentRoutes(store: Store, u: TestUser, orgId: string) {
  const count = async (table: 'organizations' | 'projects' | 'invitations', where: object) => (await store.debugFind(table, where as never)).length;
  return [
    { method: 'createOrgWithOwner', send: (app: TestUser, key: string) => post(app, '/organizations', { name: `Org ${key}` }, { 'Idempotency-Key': key }), saved: (key: string) => count('organizations', { name: `Org ${key}` }) },
    { method: 'createProjectWithOwner', send: (app: TestUser, key: string) => post(app, '/projects', { orgId, name: `Project ${key}` }, { 'Idempotency-Key': key }), saved: (key: string) => count('projects', { name: `Project ${key}` }) },
    { method: 'insertInvitation', send: (app: TestUser, key: string) => post(app, `/organizations/${orgId}/invitations`, { email: `${key}@arunga.test` }, { 'Idempotency-Key': key }), saved: (key: string) => count('invitations', { email: `${key}@arunga.test` }) },
  ].map((r) => ({ ...r, as: u }));
}
const dbDown = () => new Error('database is not open');

test('1D-2: a retry never repeats a change whose first answer was lost to a database failure', async () => {
  const { store, config } = await makeApp({ logLevel: 'silent' });
  let failing: 'before' | 'after' | null = null;
  // Fails once: before the change is saved, or after, as when the connection drops during a commit.
  const failOnce = (name: string) => async (...args: never[]) => {
    const when = failing;
    failing = null;
    if (when === 'before') throw dbDown();
    const out = await (Reflect.get(store, name) as (...a: never[]) => Promise<unknown>).apply(store, args);
    if (when === 'after') throw dbDown();
    return out;
  };
  const app = createApp(withOverrides(store, Object.fromEntries(['createOrgWithOwner', 'createProjectWithOwner', 'insertInvitation'].map((m) => [m, failOnce(m)]))), config).app;
  const u = await signUp(app);
  const org = await createOrg(u);
  for (const { method, send, saved } of await idempotentRoutes(store, u, org.id)) {
    for (const when of ['before', 'after'] as const) {
      const key = `${when}-${method}`.toLowerCase();
      failing = when;
      assert.equal((await send(u, key)).status, 503, key);
      assert.equal(await saved(key), when === 'after' ? 1 : 0, key);
      const retry = await send(u, key);
      assert.equal(retry.status, 201, `${key}: ${JSON.stringify(retry.body)}`);
      assert.equal(retry.headers['idempotent-replayed'], when === 'after' ? 'true' : undefined, key);
      assert.equal(await saved(key), 1, key);
    }
  }
});

test('1D-2: once a change is saved, its answer needs no further reads', async () => {
  const { store, config } = await makeApp({ logLevel: 'silent' });
  let saved = false;
  const marks = (name: string) => async (...args: never[]) => {
    const out = await (Reflect.get(store, name) as (...a: never[]) => Promise<unknown>).apply(store, args);
    saved = true;
    return out;
  };
  const failsAfterwards = (name: string) => async (...args: never[]) => {
    if (saved) throw dbDown();
    return (Reflect.get(store, name) as (...a: never[]) => Promise<unknown>).apply(store, args);
  };
  const app = createApp(withOverrides(store, {
    ...Object.fromEntries(['createOrgWithOwner', 'createProjectWithOwner', 'insertInvitation'].map((m) => [m, marks(m)])),
    ...Object.fromEntries(['getOrg', 'getProject', 'getInvitation'].map((m) => [m, failsAfterwards(m)])),
  }), config).app;
  const u = await signUp(app);
  const org = await createOrg(u);
  for (const { method, send } of await idempotentRoutes(store, u, org.id)) {
    saved = false;
    const res = await send(u, method.toLowerCase());
    assert.equal(res.status, 201, `${method}: ${JSON.stringify(res.body)}`);
  }
});

test('1D-2: a request that has lost its Idempotency-Key saves nothing', async () => {
  const { app, store } = await makeApp({ logLevel: 'silent' });
  const u = await signUp(app);
  const org = await createOrg(u);
  const reserve = store.reserveIdempotency.bind(store);
  // Another request takes the key over (as after a five-minute stall) while this one is running.
  store.reserveIdempotency = async (claim, staleBefore) => {
    const prior = await reserve(claim, staleBefore);
    await store.releaseIdempotency(claim);
    await reserve({ ...claim, created_at: '2099-01-01T00:00:00.000Z' }, staleBefore);
    return prior;
  };
  for (const { method, send, saved } of await idempotentRoutes(store, u, org.id)) {
    const key = method.toLowerCase();
    const res = await send(u, key);
    assert.equal(res.status, 409, `${key}: ${JSON.stringify(res.body)}`);
    assert.equal(await saved(key), 0, key);
    assert.equal((await store.getIdempotency(u.id, key))!.created_at, '2099-01-01T00:00:00.000Z', 'the other request keeps the key');
  }
});

const OLD = 'correct-horse-battery-staple';
const NEW = 'a-completely-new-password';

test('1D-3: signing in with the old password while it is being changed leaves no session', async () => {
  const { app, store, config } = await makeApp();
  const u = await signUp(app);
  // The password changes after the sign-in has read the account.
  let interrupt: (() => Promise<unknown>) | null = null;
  const slow = createApp(overlapping(store, async (method) => {
    if (method !== 'getUserByEmail' || !interrupt) return;
    const run = interrupt;
    interrupt = null;
    await run();
  }), config).app;
  const login = (password: string) => request(slow).post('/api/v1/auth/login').send({ email: u.email, password, client: 'mobile' });
  interrupt = async () => assert.equal((await post(u, '/auth/password', { currentPassword: OLD, newPassword: NEW })).status, 204);
  const res = await login(OLD);
  assert.equal(res.status, 401);
  assert.equal(res.headers['set-cookie'], undefined);
  assert.equal((await store.listActiveSessions(u.id, new Date().toISOString())).length, 1, 'only the session that changed the password');
  assert.equal((await login(NEW)).status, 200);

  // The same for an account that is suspended meanwhile, even once it is reinstated.
  interrupt = () => store.setUserStatus(u.id, 'active', 'suspended', new Date().toISOString());
  assert.equal((await login(NEW)).status, 401);
  await store.setUserStatus(u.id, 'suspended', 'active', new Date().toISOString());
  assert.equal((await store.listActiveSessions(u.id, new Date().toISOString())).length, 0);
});

test('1D-3: sign-ins and a password change at the same moment never leave an old-password session', async () => {
  const { app, store } = await makeApp();
  const u = await signUp(app);
  const login = () => request(app).post('/api/v1/auth/login').send({ email: u.email, password: OLD, client: 'mobile' }).then((r) => r);
  const [changed, ...logins] = await Promise.all([post(u, '/auth/password', { currentPassword: OLD, newPassword: NEW }).then((r) => r), login(), login(), login()]);
  assert.equal(changed.status, 204);
  for (const l of logins) assert.ok([200, 401].includes(l.status), String(l.status));
  for (const l of logins.filter((x) => x.status === 200)) {
    assert.equal((await request(app).get('/api/v1/users/me').set('Authorization', `Bearer ${l.body.accessToken}`)).status, 401);
  }
  assert.equal((await store.listActiveSessions(u.id, new Date().toISOString())).length, 1);
});

test('1D-3: of two password changes made with the same old password, only one succeeds', async () => {
  const { store, config } = await makeApp();
  const app = createApp(overlapping(store), config).app;
  const u = await signUp(app);
  const other = await request(app).post('/api/v1/auth/login').send({ email: u.email, password: OLD, client: 'mobile' });
  const results = await Promise.all([
    post(u, '/auth/password', { currentPassword: OLD, newPassword: NEW }).then((r) => r.status),
    request(app).post('/api/v1/auth/password').set('Authorization', `Bearer ${other.body.accessToken}`).send({ currentPassword: OLD, newPassword: 'someone-elses-password' }).then((r) => r.status),
  ]);
  assert.deepEqual(results.sort(), [204, 401]);
});

test('1D-4: an administrator demoted while inviting someone does not send the invitation', async () => {
  const { app: plain, store, config } = await makeApp();
  const owner = await signUp(plain);
  const org = await createOrg(owner);
  const admin = await addOrgMember(plain, owner, org.id, 'admin');
  // The demotion lands after the permission check, just before the invitation is saved.
  let demote = true;
  const app = createApp(overlapping(store, async (method) => {
    if (method !== 'isEmailOrgMember' || !demote) return;
    demote = false;
    assert.equal((await patch(owner, `/organizations/${org.id}/members/${admin.id}`, { role: 'member' })).status, 200);
  }), config).app;
  const login = await request(app).post('/api/v1/auth/login').send({ email: admin.email, password: OLD, client: 'mobile' });
  const res = await request(app).post(`/api/v1/organizations/${org.id}/invitations`).set('Authorization', `Bearer ${login.body.accessToken}`).send({ email: 'late@arunga.test' });
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.equal(res.body.error.code, 'VERSION_CONFLICT');
  assert.equal((await store.debugFind('invitations', { email: 'late@arunga.test' })).length, 0);
});

test('1D-5: suspending an account withdraws the invitations it sent, and only those', async () => {
  const { app, store, admin } = await platformUsers();
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const inviter = await addOrgMember(app, owner, org.id, 'admin');
  const [a, b] = [await signUp(app), await signUp(app)];
  const fromInviter = await post(inviter, `/organizations/${org.id}/invitations`, { email: a.email });
  const fromOwner = await post(owner, `/organizations/${org.id}/invitations`, { email: b.email });
  assert.equal((await post(admin, `/admin/users/${inviter.id}/suspend`, { reason: 'Abuse report' })).status, 200);
  assert.equal((await post(a, '/invitations/accept', { token: fromInviter.body.acceptToken })).status, 404);
  assert.equal((await post(b, '/invitations/accept', { token: fromOwner.body.acceptToken })).status, 200);
  assert.equal((await post(admin, `/admin/users/${inviter.id}/reinstate`, { reason: 'Resolved' })).status, 200);
  assert.equal((await store.getInvitation(fromInviter.body.invitation.id))!.status, 'revoked', 'reinstating does not bring it back');
});

test('1D-5: an invitation cannot be sent by someone suspended while the request was running', async () => {
  const { app: plain, store, config } = await makeApp();
  const owner = await signUp(plain);
  const org = await createOrg(owner);
  const app = createApp(overlapping(store, async (method) => {
    if (method === 'isEmailOrgMember') await store.setUserStatus(owner.id, 'active', 'suspended', new Date().toISOString());
  }), config).app;
  const login = await request(app).post('/api/v1/auth/login').send({ email: owner.email, password: OLD, client: 'mobile' });
  const res = await request(app).post(`/api/v1/organizations/${org.id}/invitations`).set('Authorization', `Bearer ${login.body.accessToken}`).send({ email: 'late@arunga.test' });
  assert.equal(res.status, 404, JSON.stringify(res.body));
  assert.equal((await store.debugFind('invitations', { email: 'late@arunga.test' })).length, 0);
});

/**
 * Signs `user` in to an app over the same store that runs `before` once the request has passed its
 * permission check, just before it saves. Each request is expected to be refused and to change nothing.
 */
async function refusedWhen(made: { store: Store; config: Config }, user: TestUser, before: () => Promise<unknown>) {
  const { store, config } = made;
  const writes = ['updateOrgName', 'setOrgMemberRole', 'removeOrgMember', 'insertInvitation', 'revokePendingInvitation', 'createProjectWithOwner', 'updateProject', 'setProjectStatus', 'addProjectMember', 'setProjectMemberRole', 'removeProjectMember', 'setUserStatus'] as const;
  let reached = '';
  const app = createApp(withOverrides(store, Object.fromEntries(writes.map((m) => [m, async (...args: never[]) => {
    reached = m;
    await before();
    return (store[m] as (...a: never[]) => unknown).apply(store, args);
  }]))), config).app;
  const login = await request(app).post('/api/v1/auth/login').send({ email: user.email, password: OLD, client: 'mobile' });
  const state = async () => JSON.stringify(await Promise.all((['organizations', 'org_members', 'projects', 'project_members', 'invitations', 'notifications', 'audit_events'] as const).map((t) => store.debugFind(t))));
  return async (write: (typeof writes)[number], method: 'post' | 'patch' | 'delete', path: string, body: object, expected: [number, string], restore: () => Promise<unknown>) => {
    const saved = await state();
    const res = await request(app)[method](`/api/v1${path}`).set('Authorization', `Bearer ${login.body.accessToken}`).send(body);
    await restore();
    assert.equal(reached, write, `${method} ${path} ${JSON.stringify(res.body)}`);
    assert.deepEqual([res.status, res.body.error?.code], expected, write);
    assert.equal(await state(), saved, `${write} changed something`);
  };
}
const STALE: [number, string] = [409, 'VERSION_CONFLICT'];

test('1D-7: nothing is changed by someone whose organization role was changed while the request was running', async () => {
  const made = await makeApp();
  const { app, store } = made;
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const project = await createProject(owner, org.id);
  const admin = await addOrgMember(app, owner, org.id, 'admin');
  const member = await addOrgMember(app, owner, org.id, 'member', { id: project.id, role: 'developer' });
  const other = await addOrgMember(app, owner, org.id);
  const inv = await post(owner, `/organizations/${org.id}/invitations`, { email: 'pending@arunga.test' });
  const O = `/organizations/${org.id}`;
  const P = `/projects/${project.id}`;
  const refused = await refusedWhen(made, admin, () => store.setOrgMemberRole(org.id, admin.id, 'admin', 'viewer'));
  const restore = () => store.setOrgMemberRole(org.id, admin.id, 'viewer', 'admin');
  await refused('updateOrgName', 'patch', O, { name: 'Renamed', version: 1 }, STALE, restore);
  await refused('setOrgMemberRole', 'patch', `${O}/members/${other.id}`, { role: 'admin' }, STALE, restore);
  await refused('removeOrgMember', 'delete', `${O}/members/${other.id}`, {}, STALE, restore);
  await refused('insertInvitation', 'post', `${O}/invitations`, { email: 'late@arunga.test' }, STALE, restore);
  await refused('revokePendingInvitation', 'post', `${O}/invitations/${inv.body.invitation.id}/revoke`, {}, STALE, restore);
  await refused('createProjectWithOwner', 'post', '/projects', { orgId: org.id, name: 'Late project' }, STALE, restore);
  await refused('updateProject', 'patch', P, { name: 'Renamed', version: 1 }, STALE, restore);
  await refused('setProjectStatus', 'post', `${P}/archive`, {}, STALE, restore);
  await refused('addProjectMember', 'post', `${P}/members`, { userId: other.id, role: 'developer' }, STALE, restore);
  await refused('setProjectMemberRole', 'patch', `${P}/members/${member.id}`, { role: 'lead' }, STALE, restore);
  await refused('removeProjectMember', 'delete', `${P}/members/${member.id}`, {}, STALE, restore);
});

test('1D-7: nothing is changed by someone whose project role was changed while the request was running', async () => {
  const made = await makeApp();
  const { app, store } = made;
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const project = await createProject(owner, org.id);
  const lead = await addOrgMember(app, owner, org.id, 'member', { id: project.id, role: 'lead' });
  const member = await addOrgMember(app, owner, org.id, 'member', { id: project.id, role: 'developer' });
  const other = await addOrgMember(app, owner, org.id);
  const P = `/projects/${project.id}`;
  const refused = await refusedWhen(made, lead, () => store.setProjectMemberRole(project.id, lead.id, 'lead', 'developer'));
  const restore = () => store.setProjectMemberRole(project.id, lead.id, 'developer', 'lead');
  await refused('updateProject', 'patch', P, { name: 'Renamed', version: 1 }, STALE, restore);
  await refused('setProjectStatus', 'post', `${P}/archive`, {}, STALE, restore);
  await refused('addProjectMember', 'post', `${P}/members`, { userId: other.id, role: 'developer' }, STALE, restore);
  await refused('setProjectMemberRole', 'patch', `${P}/members/${member.id}`, { role: 'reviewer' }, STALE, restore);
  await refused('removeProjectMember', 'delete', `${P}/members/${member.id}`, {}, STALE, restore);
});

test('1D-7: nothing is changed by someone removed, suspended or stripped of a platform role while the request was running', async () => {
  const made = await platformUsers();
  const { app, store, admin } = made;
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const removed = await addOrgMember(app, owner, org.id, 'admin');
  const suspended = await addOrgMember(app, owner, org.id, 'admin');
  const now = () => new Date().toISOString();
  const rename = `/organizations/${org.id}`;
  const rejoin = () => store.bulkInsertRaw('org_members', [membership]);
  const [membership] = await store.debugFind('org_members', { org_id: org.id, user_id: removed.id });
  // Put back in the same place in the list, so that the state can be compared: the owner's own row is not involved.
  await store.removeOrgMember(org.id, removed.id, 'admin', { now: now() });
  await rejoin();
  await (await refusedWhen(made, removed, () => store.removeOrgMember(org.id, removed.id, 'admin', { now: now() })))(
    'updateOrgName', 'patch', rename, { name: 'Renamed', version: 1 }, [404, 'NOT_FOUND'], rejoin);
  await (await refusedWhen(made, suspended, () => store.setUserStatus(suspended.id, 'active', 'suspended', now())))(
    'updateOrgName', 'patch', rename, { name: 'Renamed', version: 1 }, [404, 'NOT_FOUND'], () => store.setUserStatus(suspended.id, 'suspended', 'active', now()));
  await (await refusedWhen(made, admin, () => store.setPlatformRole(admin.id, null, now())))(
    'setUserStatus', 'post', `/admin/users/${owner.id}/suspend`, { reason: 'Abuse report' }, STALE, () => store.setPlatformRole(admin.id, 'platform_admin', now()));
  assert.equal((await store.getUserById(owner.id))!.status, 'active');
});

test('1D-7: of two owners demoting each other at the same moment, one succeeds', async () => {
  const { app: plain, store, config } = await makeApp();
  const app = createApp(overlapping(store), config).app;
  const a = await signUp(app);
  const org = await createOrg(a);
  const b = await addOrgMember(app, a, org.id);
  const third = await addOrgMember(plain, a, org.id); // so that the last-owner rule is not what refuses it
  for (const u of [b, third]) await store.setOrgMemberRole(org.id, u.id, 'member', 'owner');
  const statuses = (await Promise.all([[a, b], [b, a]].map(([by, target]) => patch(by, `/organizations/${org.id}/members/${target.id}`, { role: 'member' })))).map((r) => r.status);
  assert.deepEqual(statuses.sort(), [200, 409]);
  assert.deepEqual([await store.getOrgRole(org.id, a.id), await store.getOrgRole(org.id, b.id)].sort(), ['member', 'owner']);
});

test('1D-6: the server reports a port that is already in use and exits with an error', async () => {
  const taken = createServer();
  await new Promise<void>((r) => taken.listen(0, r));
  const { port } = taken.address() as AddressInfo;
  try {
    // Always SQLite in memory: this must not touch a configured database.
    const env = { ...process.env, NODE_ENV: 'development', PORT: String(port), DATABASE_DRIVER: 'sqlite', DATABASE_PATH: ':memory:', MONGODB_URI: '', WEB_DIST_PATH: '' };
    const run = spawnSync(process.execPath, [fileURLToPath(new URL('../src/server.ts', import.meta.url))], { encoding: 'utf8', timeout: 60_000, env });
    const output = run.stdout + run.stderr;
    assert.equal(run.status, 1, output);
    assert.match(output, /EADDRINUSE/);
    assert.doesNotMatch(output, /api_started/);
  } finally {
    taken.close();
  }
});
