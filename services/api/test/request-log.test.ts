// The request log is written for requests that need no account, so nobody may be
// able to fill the database with it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import type { Store } from '../src/store/types.ts';
import { logWritesSettled, makeApp, makeStore, signUp } from './helpers.ts';

async function logged(store: Store) {
  await logWritesSettled();
  return store.debugFind('request_log');
}

test('requests refused by the rate limiter are recorded once per minute, not every time', async () => {
  const { app, store } = await makeApp({ rateLimits: { authPerMinute: 1000, generalPerMinute: 3 } });
  const statuses: number[] = [];
  for (let i = 0; i < 9; i++) statuses.push((await request(app).get('/api/v1/users/me')).status);
  assert.deepEqual(statuses, [401, 401, 401, 429, 429, 429, 429, 429, 429]);
  assert.deepEqual((await logged(store)).map((r) => r.status).sort(), [401, 401, 401, 429]);
});

test('long addresses are shortened, and requests outside the API are not recorded', async () => {
  const { app, store } = await makeApp();
  await request(app).get(`/api/v1/${'a'.repeat(8000)}`);
  await request(app).get(`/${'b'.repeat(8000)}`);
  const rows = await logged(store);
  assert.equal(rows.length, 1);
  assert.match(String(rows[0].path), /^\/api\/v1\/a+$/);
  assert.equal(String(rows[0].path).length, 300);
});

test('the number of entries saved per minute is limited for all clients together', async () => {
  const { app, store } = await makeApp({ requestLogPerMinute: 20, trustProxy: 1 });
  const u = await signUp(app);
  // Anonymous requests get at most half, from however many addresses.
  for (let i = 0; i < 30; i++) assert.equal((await request(app).get('/api/v1/users/me').set('X-Forwarded-For', `203.0.113.${i}`)).status, 401);
  assert.equal((await logged(store)).length, 10);
  await u.agent.get('/api/v1/users/me');
  assert.equal((await logged(store)).filter((r) => r.user_id === u.id).length, 1);
});

test('one client cannot keep the requests of others out of the log', async () => {
  const { app, store } = await makeApp({ rateLimits: { authPerMinute: 1000, generalPerMinute: 600 }, requestLogPerMinute: 100, trustProxy: 1 });
  const [busy, other] = [await signUp(app), await signUp(app)];
  for (let i = 0; i < 120; i++) await request(app).get('/api/v1/nothing').set('X-Forwarded-For', '203.0.113.9');
  for (let i = 0; i < 120; i++) await busy.agent.get('/api/v1/nothing').set('X-Forwarded-For', '203.0.113.10');
  await other.agent.get('/api/v1/organizations').set('X-Forwarded-For', '198.51.100.7');
  await request(app).get('/api/v1/users/me').set('X-Forwarded-For', '198.51.100.8');
  const rows = await logged(store);
  const from = (ip: string) => rows.filter((r) => r.ip === ip).length;
  assert.deepEqual(['203.0.113.9', '203.0.113.10', '198.51.100.7', '198.51.100.8'].map(from), [10, 10, 1, 1]);
});

test('the oldest entries are deleted when the log exceeds its maximum size', async () => {
  const store = await makeStore();
  const now = new Date('2026-12-30T12:00:00.000Z');
  const rows = [1, 2, 3, 4, 5].map((minutes) => ({
    request_id: `r${minutes}`, occurred_at: new Date(now.getTime() - minutes * 60_000).toISOString(), method: 'GET', route: '/', path: '/',
    status: 200, duration_ms: 1, user_id: null, error_code: null, ip: null,
  }));
  await store.bulkInsertRaw('request_log', rows);
  assert.equal((await store.purgeExpired(now, 5)).requestLog, 0);
  assert.equal((await store.purgeExpired(now, 3)).requestLog, 2);
  assert.deepEqual((await store.debugFind('request_log')).map((r) => r.request_id).sort(), ['r1', 'r2', 'r3']);
});
