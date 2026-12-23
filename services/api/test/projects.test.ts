import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { addOrgMember, createOrg, createProject, makeApp, signUp } from './helpers.ts';
import { all } from '../src/db/database.ts';

test('project lifecycle: create, read, update with version, archive is read-only, unarchive', async () => {
  const { app, db } = makeApp();
  const u = await signUp(app);
  const org = await createOrg(u);
  const p = await createProject(u, org.id, 'Payments Gateway');
  assert.equal(p.slug, 'payments-gateway');

  const upd = await u.agent.patch(`/api/v1/projects/${p.id}`).set('x-csrf-token', u.csrf).send({ description: 'Daraja sandbox', version: 1 });
  assert.equal(upd.status, 200);
  assert.equal(upd.body.project.version, 2);

  const stale = await u.agent.patch(`/api/v1/projects/${p.id}`).set('x-csrf-token', u.csrf).send({ name: 'Stale', version: 1 });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, 'VERSION_CONFLICT');

  const arch = await u.agent.post(`/api/v1/projects/${p.id}/archive`).set('x-csrf-token', u.csrf);
  assert.equal(arch.body.project.status, 'archived');
  const blocked = await u.agent.patch(`/api/v1/projects/${p.id}`).set('x-csrf-token', u.csrf).send({ name: 'Renamed', version: 3 });
  assert.equal(blocked.status, 409);
  assert.equal((await u.agent.get(`/api/v1/projects?orgId=${org.id}`)).body.projects.length, 0);
  assert.equal((await u.agent.get(`/api/v1/projects?orgId=${org.id}&status=archived`)).body.projects.length, 1);
  const un = await u.agent.post(`/api/v1/projects/${p.id}/unarchive`).set('x-csrf-token', u.csrf);
  assert.equal(un.body.project.status, 'active');

  const actions = all<{ action: string }>(db, 'SELECT action FROM audit_events WHERE project_id = ? ORDER BY occurred_at', p.id).map((r) => r.action);
  for (const a of ['project.create', 'project.update', 'project.archive', 'project.unarchive']) assert.ok(actions.includes(a), a);
});

test('duplicate project slug in the same org conflicts; same slug in another org is fine', async () => {
  const { app } = makeApp();
  const u = await signUp(app);
  const o1 = await createOrg(u, 'One');
  const o2 = await createOrg(u, 'Two');
  await createProject(u, o1.id, 'Shared Name');
  const dup = await u.agent.post('/api/v1/projects').set('x-csrf-token', u.csrf).send({ orgId: o1.id, name: 'Shared Name' });
  assert.equal(dup.status, 409);
  await createProject(u, o2.id, 'Shared Name');
});

test('Idempotency-Key replays the original response and rejects reuse with a different body', async () => {
  const { app, db } = makeApp();
  const u = await signUp(app);
  const org = await createOrg(u);
  const send = (name: string) =>
    u.agent.post('/api/v1/projects').set('x-csrf-token', u.csrf).set('Idempotency-Key', 'key-123').send({ orgId: org.id, name });
  const first = await send('Once Only');
  const second = await send('Once Only');
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.equal(second.headers['idempotent-replayed'], 'true');
  assert.equal(second.body.project.id, first.body.project.id);
  assert.equal(all(db, "SELECT * FROM projects WHERE name = 'Once Only'").length, 1);
  const mismatch = await send('Different');
  assert.equal(mismatch.status, 422);
  assert.equal(mismatch.body.error.code, 'IDEMPOTENCY_MISMATCH');
});

test('invitations: token only works for the invited email, once, and notifies both sides', async () => {
  const { app, db } = makeApp();
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const invitee = await signUp(app, 'invitee@arunga.test');
  const stranger = await signUp(app, 'stranger@arunga.test');
  const inv = await owner.agent.post(`/api/v1/organizations/${org.id}/invitations`).set('x-csrf-token', owner.csrf).send({ email: 'INVITEE@arunga.test', orgRole: 'viewer' });
  assert.equal(inv.status, 201);
  assert.equal(inv.body.delivery, 'manual');
  // The raw token is never stored.
  assert.equal(all(db, 'SELECT * FROM invitations WHERE token_hash = ?', inv.body.acceptToken).length, 0);

  const pending = await invitee.agent.get('/api/v1/invitations/mine');
  assert.equal(pending.body.invitations.length, 1);
  const notes = await invitee.agent.get('/api/v1/notifications?unread=true');
  assert.equal(notes.body.unreadCount, 1);

  const wrongUser = await stranger.agent.post('/api/v1/invitations/accept').set('x-csrf-token', stranger.csrf).send({ token: inv.body.acceptToken });
  assert.equal(wrongUser.status, 403);
  const ok = await invitee.agent.post('/api/v1/invitations/accept').set('x-csrf-token', invitee.csrf).send({ token: inv.body.acceptToken });
  assert.equal(ok.status, 200);
  const again = await invitee.agent.post('/api/v1/invitations/accept').set('x-csrf-token', invitee.csrf).send({ token: inv.body.acceptToken });
  assert.equal(again.status, 404);

  const orgs = await invitee.agent.get('/api/v1/organizations');
  assert.equal(orgs.body.organizations[0].myRole, 'viewer');
  const ownerNotes = await owner.agent.get('/api/v1/notifications');
  assert.ok(ownerNotes.body.notifications.some((n: { kind: string }) => n.kind === 'invitation.accepted'));
});

test('revoked invitations cannot be accepted; only owners can invite admins', async () => {
  const { app } = makeApp();
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const admin = await addOrgMember(app, owner, org.id, 'admin');
  const adminInvitesAdmin = await admin.agent.post(`/api/v1/organizations/${org.id}/invitations`).set('x-csrf-token', admin.csrf).send({ email: 'new@arunga.test', orgRole: 'admin' });
  assert.equal(adminInvitesAdmin.status, 403);
  const target = await signUp(app, 'late@arunga.test');
  const inv = await owner.agent.post(`/api/v1/organizations/${org.id}/invitations`).set('x-csrf-token', owner.csrf).send({ email: 'late@arunga.test' });
  const rev = await owner.agent.post(`/api/v1/organizations/${org.id}/invitations/${inv.body.invitation.id}/revoke`).set('x-csrf-token', owner.csrf);
  assert.equal(rev.status, 204);
  const acc = await target.agent.post('/api/v1/invitations/accept').set('x-csrf-token', target.csrf).send({ token: inv.body.acceptToken });
  assert.equal(acc.status, 404);
});

test('organization audit log is visible to owners and hidden from plain members', async () => {
  const { app } = makeApp();
  const owner = await signUp(app);
  const org = await createOrg(owner);
  await createProject(owner, org.id);
  const member = await addOrgMember(app, owner, org.id, 'member');
  const ownerView = await owner.agent.get(`/api/v1/organizations/${org.id}/audit`);
  assert.equal(ownerView.status, 200);
  const actions = ownerView.body.events.map((e: { action: string }) => e.action);
  assert.ok(actions.includes('org.create'));
  assert.ok(actions.includes('project.create'));
  assert.ok(actions.includes('invitation.accept'));
  assert.equal((await member.agent.get(`/api/v1/organizations/${org.id}/audit`)).status, 403);
});

test('validation errors use the standard envelope with field details', async () => {
  const { app } = makeApp();
  const u = await signUp(app);
  const res = await u.agent.post('/api/v1/projects').set('x-csrf-token', u.csrf).send({ orgId: 'not-a-uuid', name: 'x' });
  assert.equal(res.status, 422);
  assert.equal(res.body.error.code, 'VALIDATION_FAILED');
  assert.ok(Array.isArray(res.body.error.details));
  assert.ok(res.body.error.requestId);
  const malformed = await request(app).post('/api/v1/auth/login').set('Content-Type', 'application/json').send('{"email":');
  assert.equal(malformed.status, 400);
});
