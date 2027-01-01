import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { fileURLToPath } from 'node:url';
import { addOrgMember, createOrg, createProject, makeApp, signUp } from './helpers.ts';
import { assertProductionSafe, loadConfig } from '../src/config.ts';

test('production ignores PLATFORM_ADMIN_EMAILS (no self-service admin without email verification)', () => {
  const prev = { ...process.env };
  try {
    Object.assign(process.env, {
      NODE_ENV: 'production', PLATFORM_ADMIN_EMAILS: 'admin@arunga.test',
      DATABASE_PATH: '/data/prod.sqlite', ALLOWED_ORIGINS: 'https://studio.example',
    });
    assert.deepEqual(loadConfig().platformAdminEmails, []);
  } finally {
    process.env = prev;
  }
});

test('production refuses unsafe defaults', () => {
  const base = loadConfig({ env: 'test' });
  assert.throws(() => assertProductionSafe({ ...base, env: 'production', databasePath: ':memory:', allowedOrigins: ['https://x.example'] }), /DATABASE_PATH/);
  assert.throws(() => assertProductionSafe({ ...base, env: 'production', databasePath: '/data/x.sqlite', allowedOrigins: [] }), /ALLOWED_ORIGINS/);
  assert.throws(() => assertProductionSafe({ ...base, env: 'production', databasePath: '/data/x.sqlite', allowedOrigins: ['http://insecure.example'] }), /https/);
});

test('accepting a project invitation never changes an existing project role', async () => {
  const { app } = await makeApp();
  const owner = await signUp(app);
  const org = await createOrg(owner);
  const project = await createProject(owner, org.id);
  const lead = await addOrgMember(app, owner, org.id, 'member', { id: project.id, role: 'lead' });
  const inv = await owner.agent.post(`/api/v1/organizations/${org.id}/invitations`).set('x-csrf-token', owner.csrf)
    .send({ email: lead.email, orgRole: 'member', projectId: project.id, projectRole: 'stakeholder' });
  assert.equal(inv.status, 201);
  const acc = await lead.agent.post('/api/v1/invitations/accept').set('x-csrf-token', lead.csrf).send({ token: inv.body.acceptToken });
  assert.equal(acc.status, 200);
  const me = await lead.agent.get(`/api/v1/projects/${project.id}`);
  assert.equal(me.body.project.myRole, 'lead');
});

test('when WEB_DIST_PATH is set the API serves the SPA with history fallback, and /api stays JSON', async () => {
  const dist = fileURLToPath(new URL('./fixtures/web', import.meta.url));
  const { app } = await makeApp({ webDistPath: dist });
  const root = await request(app).get('/').set('Accept', 'text/html');
  assert.equal(root.status, 200);
  assert.match(root.text, /fixture/);
  const deep = await request(app).get('/projects/abc').set('Accept', 'text/html');
  assert.equal(deep.status, 200);
  assert.match(deep.text, /fixture/);
  const asset = await request(app).get('/assets/app.js');
  assert.equal(asset.status, 200);
  assert.match(String(asset.headers['cache-control']), /immutable/);
  const apiMiss = await request(app).get('/api/v1/does-not-exist').set('Accept', 'text/html');
  assert.equal(apiMiss.status, 404);
  assert.equal(apiMiss.body.error.code, 'NOT_FOUND');
  const health = await request(app).get('/api/v1/health/live');
  assert.equal(health.body.status, 'ok');
});
