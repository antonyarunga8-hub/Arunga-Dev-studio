// Regression tests for the findings of the pull request review (2027-01-01).
// Runs against whichever driver the suite targets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { createApp } from '../src/app.ts';
import type { Store } from '../src/store/types.ts';
import { assertProductionSafe, loadConfig } from '../src/config.ts';
import { MAX_REFUSALS_PER_MINUTE } from '../src/modules/audit.ts';
import { addOrgMember, createOrg, createProject, makeApp, overlapping, signUp } from './helpers.ts';
import type { TestUser } from './helpers.ts';

const post = (u: TestUser, path: string, body: object = {}, headers: Record<string, string> = {}) =>
  u.agent.post(`/api/v1${path}`).set('x-csrf-token', u.csrf).set(headers).send(body);
const patch = (u: TestUser, path: string, body: object) => u.agent.patch(`/api/v1${path}`).set('x-csrf-token', u.csrf).send(body);
const del = (u: TestUser, path: string) => u.agent.delete(`/api/v1${path}`).set('x-csrf-token', u.csrf);

/** The same store, whose named methods fail while `state.down`. */
function failing(store: Store, state: { down: boolean }, methods: string[]): Store {
  return new Proxy(store, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      return async (...args: unknown[]) => {
        if (state.down && methods.includes(String(key))) throw new Error('database is not open');
        return value.apply(target, args);
      };
    },
  });
}

test('a suspended owner does not count as the remaining owner of an organization', async () => {
  const { app, store } = await makeApp();
  const admin = await signUp(app, 'admin@arunga.test');
  const a = await signUp(app);
  const org = await createOrg(a);
  const b = await addOrgMember(app, a, org.id);
  const member = (id: string) => `/organizations/${org.id}/members/${id}`;
  assert.equal((await patch(a, member(b.id), { role: 'owner' })).status, 200);
  assert.equal((await post(admin, `/admin/users/${b.id}/suspend`, { reason: 'test' })).status, 200);

  assert.equal((await del(a, member(a.id))).status, 409, 'leaving');
  assert.equal((await patch(a, member(a.id), { role: 'member' })).status, 409, 'demoting themselves');
  assert.equal(await store.getOrgRole(org.id, a.id), 'owner');

  // The active owner can still demote or remove the suspended one.
  assert.equal((await patch(a, member(b.id), { role: 'member' })).status, 200);
  await store.setOrgMemberRole(org.id, b.id, 'member', 'owner');
  assert.equal((await del(a, member(b.id))).status, 204);
});

test('a suspended owner does not count as the remaining owner of a project', async () => {
  const { app, store } = await makeApp();
  const admin = await signUp(app, 'admin@arunga.test');
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const a = await addOrgMember(app, owner, org.id);
  const b = await addOrgMember(app, owner, org.id);
  const project = await createProject(a, org.id);
  assert.equal((await post(a, `/projects/${project.id}/members`, { userId: b.id, role: 'owner' })).status, 201);
  assert.equal((await post(admin, `/admin/users/${b.id}/suspend`, { reason: 'test' })).status, 200);

  assert.equal((await del(a, `/projects/${project.id}/members/${a.id}`)).status, 409, 'leaving the project');
  const leave = await del(a, `/organizations/${org.id}/members/${a.id}`);
  assert.equal(leave.status, 409, 'leaving the organization');
  assert.equal(leave.body.error.details.reason, 'sole_project_owner');
  // Removal with a transfer hands the project to an owner who can sign in.
  assert.equal((await del(owner, `/organizations/${org.id}/members/${a.id}?transferProjects=true`)).status, 204);
  assert.equal(await store.getProjectRole(project.id, owner.id), 'owner');
});

test('profile updates at the same time are all kept', async () => {
  const { store, config } = await makeApp();
  const u = await signUp(createApp(store, config).app);
  const app = createApp(overlapping(store), config).app;
  const send = (body: object) => request(app).patch('/api/v1/users/me').set('Authorization', `Bearer ${token}`).send(body);
  const login = await request(app).post('/api/v1/auth/login').send({ email: u.email, password: 'correct-horse-battery-staple', client: 'mobile' });
  const token = login.body.accessToken as string;
  const results = await Promise.all([send({ displayName: 'New Name' }), send({ settings: { theme: 'light' } }), send({ settings: { editorFontSize: 20 } })]);
  assert.deepEqual(results.map((r) => r.status), [200, 200, 200]);
  const { user } = (await u.agent.get('/api/v1/users/me')).body;
  assert.deepEqual([user.displayName, user.settings.theme, user.settings.editorFontSize, user.settings.soundEnabled], ['New Name', 'light', 20, false]);
});

test('the web app is served to signed-in visitors while the database is unreachable', async () => {
  const state = { down: false };
  const { store, config } = await makeApp({ webDistPath: fileURLToPath(new URL('./fixtures/web', import.meta.url)), logLevel: 'silent' });
  const app = createApp(failing(store, state, ['findSessionByTokenHash', 'touchSession']), config).app;
  const u = await signUp(app);
  state.down = true;
  const page = await u.agent.get('/orgs/x').set('Accept', 'text/html');
  assert.equal(page.status, 200);
  assert.match(page.text, /fixture/);
  assert.equal((await u.agent.get('/api/v1/users/me')).status, 503);
  state.down = false;
  assert.equal((await u.agent.get('/API/v1/users/me')).status, 200, 'addresses are not case-sensitive');
});

test('a retry works as soon as the database is back, even if the key could not be given back', async () => {
  const state = { down: false };
  const { store, config } = await makeApp({ logLevel: 'silent' });
  const app = createApp(failing(store, state, ['createOrgWithOwner', 'releaseIdempotency']), config).app;
  const u = await signUp(app);
  const send = () => post(u, '/organizations', { name: 'Acme' }, { 'Idempotency-Key': 'outage' });
  state.down = true;
  assert.equal((await send()).status, 503);
  assert.equal((await send()).status, 503, 'still unreachable');
  state.down = false;
  const retry = await send();
  assert.equal(retry.status, 201, JSON.stringify(retry.body));
  assert.equal((await send()).headers['idempotent-replayed'], 'true');
  assert.equal((await store.debugFind('organizations', { name: 'Acme' })).length, 1);
});

test('a role change withdraws the pending invitations the new role may not send', async () => {
  const { app, store } = await makeApp();
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const b = await addOrgMember(app, owner, org.id, 'admin');
  const setRole = async (role: string) => assert.equal((await patch(owner, `/organizations/${org.id}/members/${b.id}`, { role })).status, 200, role);
  const invite = async (from: TestUser, orgRole: string) => {
    const guest = await signUp(app);
    const res = await post(from, `/organizations/${org.id}/invitations`, { email: guest.email, orgRole });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return { guest, id: res.body.invitation.id as string, token: res.body.acceptToken as string };
  };
  const status = async (i: { id: string }) => (await store.getInvitation(i.id))!.status;

  await setRole('owner');
  const [asAdmin, asMember, other] = [await invite(b, 'admin'), await invite(b, 'member'), await invite(owner, 'admin')];
  await setRole('admin');
  assert.deepEqual([await status(asAdmin), await status(asMember), await status(other)], ['revoked', 'pending', 'pending'], 'an admin may still invite members');
  await setRole('viewer');
  assert.deepEqual([await status(asMember), await status(other)], ['revoked', 'pending']);
  assert.equal((await post(asAdmin.guest, '/invitations/accept', { token: asAdmin.token })).status, 404);
  assert.equal(await store.getOrgRole(org.id, asAdmin.guest.id), null);
  assert.equal((await post(other.guest, '/invitations/accept', { token: other.token })).status, 200);

  const changes = await store.queryAudit({ orgId: org.id, action: 'org.member.role_change', limit: 10, ascending: true });
  assert.deepEqual(changes.map((e) => JSON.parse(e.metadata_json).revokesInvitations), [undefined, 'admin', 'all']);
});

test('an invitation sent while its sender is being demoted does not survive', async () => {
  const { store, config } = await makeApp({ logLevel: 'silent' });
  const plain = createApp(store, config).app;
  const owner = await signUp(plain);
  const org = await createOrg(owner);
  const b = await addOrgMember(plain, owner, org.id, 'admin');
  // The demotion starts while the invitation is being saved.
  const insertInvitation = store.insertInvitation.bind(store);
  store.insertInvitation = async (...args) => {
    const [saved, demoted] = await Promise.all([insertInvitation(...args), patch(owner, `/organizations/${org.id}/members/${b.id}`, { role: 'viewer' })]);
    assert.equal(demoted.status, 200);
    return saved;
  };
  await post(b, `/organizations/${org.id}/invitations`, { email: 'guest@arunga.test' });
  assert.equal(await store.getOrgRole(org.id, b.id), 'viewer');
  assert.deepEqual((await store.listOrgInvitations(org.id)).filter((i) => i.status === 'pending'), []);
});

test('repeated refusals of one user are audited up to a limit, which the trail shows', async (t) => {
  const { app, store } = await makeApp({ logLevel: 'silent' });
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const [busy, other] = [await addOrgMember(app, owner, org.id, 'viewer'), await addOrgMember(app, owner, org.id, 'viewer')];
  const refused = async (u: TestUser) => assert.equal((await patch(u, `/organizations/${org.id}`, { name: 'Mine', version: 1 })).status, 403);
  const entries = async (u: TestUser) => (await store.queryAudit({ actorUserId: u.id, outcome: 'denied', limit: 200, ascending: true })).map((e) => JSON.parse(e.metadata_json));
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (let i = 0; i < MAX_REFUSALS_PER_MINUTE + 5; i++) await refused(busy);
  await refused(other);
  const first = await entries(busy);
  assert.equal(first.length, MAX_REFUSALS_PER_MINUTE);
  assert.deepEqual([first.filter((m) => m.refusalLimitReached).length, first.some((m) => m.omittedBefore)], [1, false]);
  assert.equal((await entries(other)).length, 1, 'others are not affected');

  t.mock.timers.tick(61_000);
  await refused(busy);
  const later = await entries(busy);
  assert.equal(later.length, MAX_REFUSALS_PER_MINUTE + 1);
  assert.equal(later.find((m) => m.omittedBefore)?.omittedBefore, 5);
});

test('production refuses a MongoDB address that turns encryption or its checks off', () => {
  const base = { ...loadConfig({ env: 'test' }), env: 'production' as const, databaseDriver: 'mongodb' as const, mongodbDbName: 'x', allowedOrigins: ['https://x.example'] };
  const check = (mongodbUri: string) => () => assertProductionSafe({ ...base, mongodbUri });
  const srv = 'mongodb+srv://u:p@db.example/';
  const plain = 'mongodb://u:p@db.example/';
  for (const ok of [srv, `${srv}?retryWrites=true&w=majority`, `${srv}?tls=true`, `${plain}?tls=true`, `${plain}?replicaSet=a&ssl=true`, `${srv}?tlsInsecure=false`]) assert.doesNotThrow(check(ok), ok);
  for (const bad of [
    plain, `${srv}?tls=false`, `${srv}?w=1&ssl=false`, `${srv}?TLS=false`, `${srv}?%74ls=false`, `${srv}?tls=true&tls=false`, `${plain}?tls=true&ssl=false`,
    `${srv}?tlsInsecure=true`, `${srv}?tlsAllowInvalidCertificates=true`, `${plain}?tls=true&tlsAllowInvalidHostnames=true`, `${srv}?t\nls=false`, `${srv}?tls=%E0%A4%A`,
  ]) assert.throws(check(bad), /MONGODB_URI must use TLS/, bad);
});
