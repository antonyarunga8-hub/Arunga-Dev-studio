import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { makeApp, signUp } from './helpers.ts';

test('register sets an HttpOnly session cookie and never returns the password hash', async () => {
  const { app, store } = await makeApp();
  const res = await request(app).post('/api/v1/auth/register').send({ email: 'Ada@Arunga.test', password: 'correct-horse-battery', displayName: 'Ada' });
  assert.equal(res.status, 201);
  assert.equal(res.body.user.email, 'ada@arunga.test');
  assert.equal(res.body.user.password_hash, undefined);
  assert.equal(JSON.stringify(res.body).includes('scrypt$'), false);
  const cookie = String(res.headers['set-cookie']?.[0]);
  assert.match(cookie, /ads_session=/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  const row = (await store.debugFind('users', { email: 'ada@arunga.test' }))[0] as { password_hash: string };
  assert.match(row.password_hash, /^scrypt\$/);
  // Session token is stored hashed, not raw.
  const token = cookie.split(';')[0].split('=')[1];
  assert.equal((await store.debugFind('sessions', { token_hash: token })).length, 0);
});

test('settings default to sound and haptics off', async () => {
  const { app } = await makeApp();
  const u = await signUp(app);
  const me = await u.agent.get('/api/v1/users/me');
  assert.equal(me.body.user.settings.soundEnabled, false);
  assert.equal(me.body.user.settings.hapticsEnabled, false);
});

test('register rejects weak passwords and duplicate emails', async () => {
  const { app } = await makeApp();
  const weak = await request(app).post('/api/v1/auth/register').send({ email: 'a@arunga.test', password: 'short', displayName: 'A' });
  assert.equal(weak.status, 422);
  assert.equal(weak.body.error.code, 'VALIDATION_FAILED');
  await signUp(app, 'dup@arunga.test');
  const dup = await request(app).post('/api/v1/auth/register').send({ email: 'DUP@arunga.test', password: 'correct-horse-battery', displayName: 'B' });
  assert.equal(dup.status, 409);
});

test('login uses one generic error for unknown email and wrong password, and audits failures', async () => {
  const { app, store } = await makeApp();
  await signUp(app, 'known@arunga.test');
  const wrong = await request(app).post('/api/v1/auth/login').send({ email: 'known@arunga.test', password: 'nope-nope-nope' });
  const unknown = await request(app).post('/api/v1/auth/login').send({ email: 'ghost@arunga.test', password: 'nope-nope-nope' });
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.equal(wrong.body.error.message, unknown.body.error.message);
  const failures = await store.debugFind('audit_events', { action: 'auth.login', outcome: 'failure' });
  assert.equal(failures.length, 2);
  // Audit metadata must not contain the attempted password.
  assert.equal(JSON.stringify(failures).includes('nope-nope-nope'), false);
});

test('protected routes require a session', async () => {
  const { app } = await makeApp();
  const res = await request(app).get('/api/v1/users/me');
  assert.equal(res.status, 401);
  assert.equal(res.body.error.code, 'UNAUTHENTICATED');
  assert.ok(res.body.error.requestId);
});

test('state-changing cookie requests require the CSRF token', async () => {
  const { app } = await makeApp();
  const u = await signUp(app);
  const noToken = await u.agent.post('/api/v1/organizations').send({ name: 'No Token' });
  assert.equal(noToken.status, 403);
  assert.equal(noToken.body.error.code, 'CSRF_FAILED');
  const badToken = await u.agent.post('/api/v1/organizations').set('x-csrf-token', 'forged').send({ name: 'Bad Token' });
  assert.equal(badToken.status, 403);
  const ok = await u.agent.post('/api/v1/organizations').set('x-csrf-token', u.csrf).send({ name: 'Good Token' });
  assert.equal(ok.status, 201);
});

test('requests from a non-allow-listed Origin are rejected', async () => {
  const { app } = await makeApp();
  const res = await request(app).post('/api/v1/auth/register').set('Origin', 'https://evil.example').send({ email: 'x@arunga.test', password: 'correct-horse-battery', displayName: 'X' });
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, 'ORIGIN_REJECTED');
});

test('logout revokes the session server-side', async () => {
  const { app } = await makeApp();
  const u = await signUp(app);
  const out = await u.agent.post('/api/v1/auth/logout').set('x-csrf-token', u.csrf);
  assert.equal(out.status, 204);
  const after = await u.agent.get('/api/v1/users/me');
  assert.equal(after.status, 401);
});

test('native clients receive a bearer token that works without CSRF; sessions can be listed and revoked', async () => {
  const { app } = await makeApp();
  const web = await signUp(app, 'multi@arunga.test');
  const mobile = await request(app).post('/api/v1/auth/login').send({ email: 'multi@arunga.test', password: 'correct-horse-battery-staple', client: 'mobile' });
  assert.equal(mobile.status, 200);
  const bearer = mobile.body.accessToken as string;
  assert.ok(bearer);
  const created = await request(app).post('/api/v1/organizations').set('Authorization', `Bearer ${bearer}`).send({ name: 'From Phone' });
  assert.equal(created.status, 201);
  const sessions = await web.agent.get('/api/v1/auth/sessions');
  assert.equal(sessions.body.sessions.length, 2);
  const other = sessions.body.sessions.find((x: { current: boolean }) => !x.current);
  const revoke = await web.agent.delete(`/api/v1/auth/sessions/${other.id}`).set('x-csrf-token', web.csrf);
  assert.equal(revoke.status, 204);
  const denied = await request(app).get('/api/v1/users/me').set('Authorization', `Bearer ${bearer}`);
  assert.equal(denied.status, 401);
});

test('password change requires the current password and revokes other sessions', async () => {
  const { app } = await makeApp();
  const u = await signUp(app, 'pw@arunga.test');
  const other = request.agent(app);
  await other.post('/api/v1/auth/login').send({ email: 'pw@arunga.test', password: 'correct-horse-battery-staple' });
  const wrong = await u.agent.post('/api/v1/auth/password').set('x-csrf-token', u.csrf).send({ currentPassword: 'wrong', newPassword: 'another-long-password' });
  assert.equal(wrong.status, 401);
  const ok = await u.agent.post('/api/v1/auth/password').set('x-csrf-token', u.csrf).send({ currentPassword: 'correct-horse-battery-staple', newPassword: 'another-long-password' });
  assert.equal(ok.status, 204);
  assert.equal((await other.get('/api/v1/users/me')).status, 401);
  assert.equal((await u.agent.get('/api/v1/users/me')).status, 200);
});

test('auth endpoints are rate limited per IP', async () => {
  const { app } = await makeApp({ rateLimits: { authPerMinute: 3, generalPerMinute: 1000 } });
  const statuses: number[] = [];
  for (let i = 0; i < 5; i++) {
    const r = await request(app).post('/api/v1/auth/login').send({ email: 'none@arunga.test', password: 'whatever-whatever' });
    statuses.push(r.status);
  }
  assert.deepEqual(statuses, [401, 401, 401, 429, 429]);
});

test('user settings validate quiet hours', async () => {
  const { app } = await makeApp();
  const u = await signUp(app);
  const bad = await u.agent.patch('/api/v1/users/me').set('x-csrf-token', u.csrf).send({ settings: { quietHours: { start: '25:00', end: '07:00', timezone: 'Africa/Nairobi' } } });
  assert.equal(bad.status, 422);
  const ok = await u.agent.patch('/api/v1/users/me').set('x-csrf-token', u.csrf).send({ displayName: 'Night Owl', settings: { quietHours: { start: '22:00', end: '07:00', timezone: 'Africa/Nairobi' } } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.user.displayName, 'Night Owl');
  assert.equal(ok.body.user.settings.quietHours.start, '22:00');
});
