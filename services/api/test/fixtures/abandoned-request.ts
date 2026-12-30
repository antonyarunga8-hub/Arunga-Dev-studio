// Run by stabilisation.test.ts (P0-3): a client disconnects mid-request and the
// idempotency record then cannot be written. The server must keep serving.
import type { AddressInfo } from 'node:net';
import { createApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { SqliteStore } from '../../src/store/sqlite.ts';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const store = new SqliteStore(':memory:');
const fail = async () => { await wait(20); throw new Error('replay write failed'); };
const slow = new Proxy(store, {
  get(target, key) {
    if (key === 'putIdempotency' || key === 'finishIdempotency') return fail;
    const value = Reflect.get(target, key, target);
    if (typeof value !== 'function') return value;
    return key === 'createOrgWithOwner' ? async (...a: unknown[]) => { await wait(150); return value.apply(target, a); } : value.bind(target);
  },
});
const server = createApp(slow, loadConfig({ env: 'test', logLevel: 'silent' })).app.listen(0, '127.0.0.1');
await wait(50);
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
const json = { 'content-type': 'application/json' };
const creds = { email: 'a@arunga.test', password: 'correct-horse-battery-staple' };
await fetch(`${base}/auth/register`, { method: 'POST', headers: json, body: JSON.stringify({ ...creds, displayName: 'A' }) });
const { accessToken } = await (await fetch(`${base}/auth/login`, { method: 'POST', headers: json, body: JSON.stringify({ ...creds, client: 'mobile' }) })).json();
const abort = new AbortController();
setTimeout(() => abort.abort(), 80);
await fetch(`${base}/organizations`, { method: 'POST', signal: abort.signal, headers: { ...json, authorization: `Bearer ${accessToken}`, 'idempotency-key': 'k' }, body: '{"name":"Crash"}' }).catch(() => {});
await wait(500);
console.log('still serving:', (await fetch(`${base}/health/live`)).status);
process.exit(0);
