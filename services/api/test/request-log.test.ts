// The request log is written for requests that need no account, so nobody may be
// able to fill the database with it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import type { Store } from '../src/store/types.ts';
import { makeApp, makeStore } from './helpers.ts';

/** Entries are saved just after the response: waits until none has arrived for a while. */
async function logged(store: Store) {
  for (let n = -1; ;) {
    const rows = await store.debugFind('request_log');
    if (rows.length === n) return rows;
    n = rows.length;
    await new Promise((r) => setTimeout(r, store.driver === 'mongodb' ? 1500 : 30));
  }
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
  const { app, store } = await makeApp({ requestLogPerMinute: 4 });
  for (let i = 0; i < 9; i++) assert.equal((await request(app).get('/api/v1/users/me')).status, 401);
  assert.equal((await logged(store)).length, 4);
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
