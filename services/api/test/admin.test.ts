import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createOrg, makeApp, signUp } from './helpers.ts';

test('health endpoints report liveness and readiness', async () => {
  const { app } = await makeApp();
  assert.equal((await request(app).get('/api/v1/health/live')).body.status, 'ok');
  const ready = await request(app).get('/api/v1/health/ready');
  assert.equal(ready.body.status, 'ready');
  assert.equal(ready.body.checks.schemaVersion, 1);
});

test('admin endpoints are restricted to platform roles', async () => {
  const { app } = await makeApp();
  const user = await signUp(app);
  assert.equal((await user.agent.get('/api/v1/admin/health')).status, 403);
  assert.equal((await user.agent.get('/api/v1/admin/requests')).status, 403);
  assert.equal((await request(app).get('/api/v1/admin/audit')).status, 401);
});

test('admin can trace a failed request end-to-end by request ID without seeing secrets', async () => {
  const { app } = await makeApp();
  const admin = await signUp(app, 'admin@arunga.test');
  const victim = await signUp(app);
  const org = await createOrg(admin);
  const failing = await victim.agent.get(`/api/v1/organizations/${org.id}`).set('X-Request-Id', 'trace-test-0001');
  assert.equal(failing.status, 404);
  assert.equal(failing.headers['x-request-id'], 'trace-test-0001');

  const search = await admin.agent.get('/api/v1/admin/requests?statusClass=4xx&route=/organizations/');
  assert.equal(search.status, 200);
  const hit = search.body.requests.find((r: { requestId: string }) => r.requestId === 'trace-test-0001');
  assert.ok(hit, 'request is searchable');
  assert.equal(hit.route, '/api/v1/organizations/:orgId');
  assert.equal(hit.errorCode, 'NOT_FOUND');
  assert.equal(hit.userId, victim.id);

  const detail = await admin.agent.get('/api/v1/admin/requests/trace-test-0001');
  assert.equal(detail.body.found, true);
  assert.equal(detail.body.troubleshooting[0].classification, 'client/not_found');

  const health = await admin.agent.get('/api/v1/admin/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.subsystems.aiOrchestrator, 'not_implemented');
  assert.equal(health.body.subsystems.payments, 'disabled');
  assert.ok(health.body.lastHour.requests > 0);

  const all = JSON.stringify([search.body, detail.body, health.body]);
  assert.equal(all.includes('correct-horse-battery-staple'), false);
  assert.equal(all.includes('scrypt$'), false);
});

test('OpenAPI document lists implemented routes with auth, permission and audit metadata', async () => {
  const { app } = await makeApp();
  const doc = (await request(app).get('/api/v1/openapi.json')).body;
  assert.equal(doc.openapi, '3.1.0');
  const create = doc.paths['/api/v1/projects'].post;
  assert.equal(create['x-permission'], 'project.create');
  assert.deepEqual(create['x-audit-events'], ['project.create']);
  assert.ok(create.parameters.some((p: { name: string }) => p.name === 'Idempotency-Key'));
  assert.ok(doc.paths['/api/v1/projects/{projectId}'].patch.requestBody);
  // Unimplemented domains must not appear.
  assert.equal(Object.keys(doc.paths).some((p) => p.includes('/ai/') || p.includes('/deployments')), false);
});

test('unknown routes return the standard error envelope', async () => {
  const { app } = await makeApp();
  const res = await request(app).get('/api/v1/nope');
  assert.equal(res.status, 404);
  assert.equal(res.body.error.code, 'NOT_FOUND');
});

test('security headers are set', async () => {
  const { app } = await makeApp();
  const res = await request(app).get('/api/v1/health/live');
  assert.equal(res.headers['x-powered-by'], undefined);
  assert.ok(res.headers['content-security-policy']);
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
});
