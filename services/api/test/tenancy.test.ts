import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addOrgMember, createOrg, createProject, makeApp, signUp } from './helpers.ts';

test('a user cannot see or modify another organization or its projects (404, not 403)', async () => {
  const { app, store } = await makeApp();
  const alice = await signUp(app);
  const bob = await signUp(app);
  const aliceOrg = await createOrg(alice, 'Alice Co');
  const aliceProject = await createProject(alice, aliceOrg.id);

  const checks = [
    await bob.agent.get(`/api/v1/organizations/${aliceOrg.id}`),
    await bob.agent.get(`/api/v1/organizations/${aliceOrg.id}/members`),
    await bob.agent.get(`/api/v1/organizations/${aliceOrg.id}/audit`),
    await bob.agent.get(`/api/v1/projects?orgId=${aliceOrg.id}`),
    await bob.agent.get(`/api/v1/projects/${aliceProject.id}`),
    await bob.agent.get(`/api/v1/projects/${aliceProject.id}/members`),
    await bob.agent.patch(`/api/v1/projects/${aliceProject.id}`).set('x-csrf-token', bob.csrf).send({ name: 'Hijack', version: 1 }),
    await bob.agent.post(`/api/v1/projects/${aliceProject.id}/archive`).set('x-csrf-token', bob.csrf),
    await bob.agent.post('/api/v1/projects').set('x-csrf-token', bob.csrf).send({ orgId: aliceOrg.id, name: 'Injected' }),
    await bob.agent.post(`/api/v1/organizations/${aliceOrg.id}/invitations`).set('x-csrf-token', bob.csrf).send({ email: 'x@arunga.test' }),
  ];
  checks.forEach((r, i) => assert.equal(r.status, 404, `check #${i} -> ${r.status} ${JSON.stringify(r.body)}`));

  // Bob's own org list does not include Alice's org.
  const mine = await bob.agent.get('/api/v1/organizations');
  assert.equal(mine.body.organizations.length, 0);
  // Nothing was changed.
  assert.equal((await store.debugFind('projects', { name: 'Hijack' })).length + (await store.debugFind('projects', { name: 'Injected' })).length, 0);
});

test('org member without a project role cannot see the project; stakeholder can read but not edit', async () => {
  const { app, store } = await makeApp();
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const project = await createProject(owner, org.id);
  const member = await addOrgMember(app, owner, org.id, 'member');
  assert.equal((await member.agent.get(`/api/v1/projects/${project.id}`)).status, 404);
  const listed = await member.agent.get(`/api/v1/projects?orgId=${org.id}`);
  assert.equal(listed.body.projects.length, 0);

  const add = await owner.agent.post(`/api/v1/projects/${project.id}/members`).set('x-csrf-token', owner.csrf).send({ userId: member.id, role: 'stakeholder' });
  assert.equal(add.status, 201);
  const read = await member.agent.get(`/api/v1/projects/${project.id}`);
  assert.equal(read.status, 200);
  assert.deepEqual(read.body.permissions, ['project.read']);
  const edit = await member.agent.patch(`/api/v1/projects/${project.id}`).set('x-csrf-token', member.csrf).send({ name: 'Nope', version: 1 });
  assert.equal(edit.status, 403);
  assert.equal(edit.body.error.details.permission, 'project.update');
  const denials = await store.debugFind('audit_events', { action: 'authz.denied', actor_user_id: member.id });
  assert.equal(denials.length, 1);
});

test('developer can write code but cannot approve deployments or manage members', async () => {
  const { app } = await makeApp();
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const project = await createProject(owner, org.id);
  const dev = await addOrgMember(app, owner, org.id, 'member', { id: project.id, role: 'developer' });
  const res = await dev.agent.get(`/api/v1/projects/${project.id}`);
  assert.ok(res.body.permissions.includes('code.write'));
  assert.ok(!res.body.permissions.includes('deployment.approve'));
  const manage = await dev.agent.post(`/api/v1/projects/${project.id}/members`).set('x-csrf-token', dev.csrf).send({ userId: owner.id, role: 'reviewer' });
  assert.equal(manage.status, 403);
});

test('cannot add a user from outside the organization directly to a project', async () => {
  const { app } = await makeApp();
  const owner = await signUp(app);
  const outsider = await signUp(app);
  const org = await createOrg(owner);
  const project = await createProject(owner, org.id);
  const res = await owner.agent.post(`/api/v1/projects/${project.id}/members`).set('x-csrf-token', owner.csrf).send({ userId: outsider.id, role: 'developer' });
  assert.equal(res.status, 422);
});

test('removing an org member also removes their project access', async () => {
  const { app } = await makeApp();
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const project = await createProject(owner, org.id);
  const dev = await addOrgMember(app, owner, org.id, 'member', { id: project.id, role: 'developer' });
  assert.equal((await dev.agent.get(`/api/v1/projects/${project.id}`)).status, 200);
  const rm = await owner.agent.delete(`/api/v1/organizations/${org.id}/members/${dev.id}`).set('x-csrf-token', owner.csrf);
  assert.equal(rm.status, 204);
  assert.equal((await dev.agent.get(`/api/v1/projects/${project.id}`)).status, 404);
});

test('the last owner cannot be demoted or removed', async () => {
  const { app } = await makeApp();
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const demote = await owner.agent.patch(`/api/v1/organizations/${org.id}/members/${owner.id}`).set('x-csrf-token', owner.csrf).send({ role: 'member' });
  assert.equal(demote.status, 409);
  const leave = await owner.agent.delete(`/api/v1/organizations/${org.id}/members/${owner.id}`).set('x-csrf-token', owner.csrf);
  assert.equal(leave.status, 409);
});

test('an org admin cannot promote anyone to owner', async () => {
  const { app } = await makeApp();
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const admin = await addOrgMember(app, owner, org.id, 'admin');
  const member = await addOrgMember(app, owner, org.id, 'member');
  const res = await admin.agent.patch(`/api/v1/organizations/${org.id}/members/${member.id}`).set('x-csrf-token', admin.csrf).send({ role: 'owner' });
  assert.equal(res.status, 403);
});
