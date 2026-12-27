// Ownership and invitation guarantees when requests overlap. Runs against
// whichever driver the suite targets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.ts';
import type { Store } from '../src/store/types.ts';
import { addOrgMember, createOrg, createProject, makeApp, signUp } from './helpers.ts';

/**
 * The same store, but every call first yields to the event loop, as a networked
 * database does. Without this, in-process SQLite hides check-then-act races.
 * `afterCall` runs once a call has finished, before its caller sees the result.
 */
function overlapping(store: Store, afterCall?: (method: string) => Promise<void>): Store {
  return new Proxy(store, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      return async (...args: unknown[]) => {
        await new Promise((r) => setTimeout(r, 5));
        const out = await value.apply(target, args);
        await afterCall?.(String(key));
        return out;
      };
    },
  });
}

async function makeOverlappingApp(afterCall?: (method: string) => Promise<void>) {
  const { store, config } = await makeApp();
  return { store, app: createApp(overlapping(store, afterCall), config).app };
}

const owners = async (store: Store, table: 'org_members' | 'project_members', where: Record<string, string>) =>
  (await store.debugFind(table, { ...where, role: 'owner' })).length;

for (const action of ['leave', 'demote themselves'] as const) {
  test(`an organization keeps an owner when both owners ${action} at the same time`, async () => {
    const { app, store } = await makeOverlappingApp();
    const a = await signUp(app);
    const org = await createOrg(a);
    const b = await addOrgMember(app, a, org.id);
    const path = (id: string) => `/api/v1/organizations/${org.id}/members/${id}`;
    assert.equal((await a.agent.patch(path(b.id)).set('x-csrf-token', a.csrf).send({ role: 'owner' })).status, 200);

    const results = await Promise.all([a, b].map((u) => (action === 'leave'
      ? u.agent.delete(path(u.id)).set('x-csrf-token', u.csrf)
      : u.agent.patch(path(u.id)).set('x-csrf-token', u.csrf).send({ role: 'member' }))));

    assert.equal(await owners(store, 'org_members', { org_id: org.id }), 1);
    assert.deepEqual(results.map((r) => r.status).sort(), [action === 'leave' ? 204 : 200, 409]);
  });

  test(`a project keeps an owner when both owners ${action} at the same time`, async () => {
    const { app, store } = await makeOverlappingApp();
    const a = await signUp(app);
    const org = await createOrg(a);
    const project = await createProject(a, org.id);
    const b = await addOrgMember(app, a, org.id, 'member', { id: project.id, role: 'lead' });
    const path = (id: string) => `/api/v1/projects/${project.id}/members/${id}`;
    assert.equal((await a.agent.patch(path(b.id)).set('x-csrf-token', a.csrf).send({ role: 'owner' })).status, 200);

    const results = await Promise.all([a, b].map((u) => (action === 'leave'
      ? u.agent.delete(path(u.id)).set('x-csrf-token', u.csrf)
      : u.agent.patch(path(u.id)).set('x-csrf-token', u.csrf).send({ role: 'developer' }))));

    assert.equal(await owners(store, 'project_members', { project_id: project.id }), 1);
    assert.deepEqual(results.map((r) => r.status).sort(), [action === 'leave' ? 204 : 200, 409]);
  });
}

test('a role change based on an outdated role is refused, so an admin cannot demote someone who just became an owner', async () => {
  let promote: (() => Promise<void>) | null = null;
  const { app, store } = await makeOverlappingApp(async (method) => {
    if (method !== 'getOrgRole' || !promote) return;
    const run = promote;
    promote = null;
    await run();
  });
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const admin = await addOrgMember(app, owner, org.id, 'admin');
  const member = await addOrgMember(app, owner, org.id);

  // First lookup is the admin's own role; the second is the target's.
  promote = async () => { promote = async () => { await store.setOrgMemberRole(org.id, member.id, 'member', 'owner'); }; };
  const res = await admin.agent.patch(`/api/v1/organizations/${org.id}/members/${member.id}`).set('x-csrf-token', admin.csrf).send({ role: 'viewer' });

  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'VERSION_CONFLICT');
  assert.equal(await store.getOrgRole(org.id, member.id), 'owner');
});

test('an invitation revoked while it is being accepted grants no membership', async () => {
  let revoke: (() => Promise<unknown>) | null = null;
  const { app, store } = await makeOverlappingApp(async (method) => {
    if (method === 'getInvitationByTokenHash') await revoke?.();
  });
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const invitee = await signUp(app);
  const inv = await owner.agent.post(`/api/v1/organizations/${org.id}/invitations`).set('x-csrf-token', owner.csrf).send({ email: invitee.email });
  revoke = () => store.revokePendingInvitation(inv.body.invitation.id, org.id);

  const res = await invitee.agent.post('/api/v1/invitations/accept').set('x-csrf-token', invitee.csrf).send({ token: inv.body.acceptToken });

  assert.equal(res.status, 404);
  assert.equal(await store.getOrgRole(org.id, invitee.id), null);
  assert.equal((await store.getInvitation(inv.body.invitation.id))!.status, 'revoked');
});

test('an invitation accepted twice at the same time is used once', async () => {
  const { app } = await makeOverlappingApp();
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const invitee = await signUp(app);
  const inv = await owner.agent.post(`/api/v1/organizations/${org.id}/invitations`).set('x-csrf-token', owner.csrf).send({ email: invitee.email });
  const accept = () => invitee.agent.post('/api/v1/invitations/accept').set('x-csrf-token', invitee.csrf).send({ token: inv.body.acceptToken });
  const results = await Promise.all([accept(), accept()]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 404]);
});

test('the invitation token is returned once and never stored, including in idempotency records', async () => {
  const { app, store } = await makeApp();
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const invite = () => owner.agent.post(`/api/v1/organizations/${org.id}/invitations`)
    .set('x-csrf-token', owner.csrf).set('Idempotency-Key', 'invite-1').send({ email: 'new@arunga.test' });

  const first = await invite();
  assert.equal(first.status, 201);
  assert.ok(first.body.acceptToken);

  // The replay record is written alongside the response, so wait for it.
  for (let i = 0; i < 100 && !(await store.getIdempotency(owner.id, 'invite-1')); i++) await new Promise((r) => setTimeout(r, 20));
  const record = await store.getIdempotency(owner.id, 'invite-1');
  assert.ok(record);
  assert.ok(!record.response_json.includes(first.body.acceptToken));

  const replay = await invite();
  assert.equal(replay.status, 201);
  assert.equal(replay.headers['idempotent-replayed'], 'true');
  assert.deepEqual(replay.body.invitation, first.body.invitation);
  assert.equal('acceptToken' in replay.body, false);
});
