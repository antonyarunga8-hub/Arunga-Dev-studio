// Logic of the web client that needs no browser.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { api, create, setSessionLostHandler, signOut } from '../src/api.ts';
import { match } from '../src/router.ts';

test('router matches parameters, and malformed addresses match no page instead of failing', () => {
  assert.deepEqual(match('/orgs/:orgId', '/orgs/a%20b'), { orgId: 'a b' });
  assert.equal(match('/orgs/:orgId', '/orgs/a/members'), null);
  assert.equal(match('/orgs/:orgId', '/orgs/%E0%A4%A'), null);
});

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

test('a 401 reports a lost session, except where it means a wrong password', async () => {
  let lost = 0;
  setSessionLostHandler(() => { lost++; });
  let status = 401;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { code: 'X', message: 'x' } }), { status });
  await assert.rejects(api('GET', '/projects'));
  assert.equal(lost, 1);
  await assert.rejects(api('POST', '/auth/login', {}));
  await assert.rejects(api('POST', '/auth/password', {}));
  status = 403;
  await assert.rejects(api('GET', '/projects'));
  assert.equal(lost, 1);
});

test('creating again after a failure reuses the Idempotency-Key; a new or changed creation gets its own', async () => {
  const keys: string[] = [];
  let answer: () => Response = () => { throw new TypeError('connection lost'); };
  globalThis.fetch = async (_url, init) => {
    keys.push((init!.headers as Record<string, string>)['Idempotency-Key']);
    return answer();
  };
  const send = (name: string) => create('/organizations', { name });
  await assert.rejects(send('Acme'));
  answer = () => new Response(JSON.stringify({ error: { code: 'UNAVAILABLE', message: 'x' } }), { status: 503 });
  await assert.rejects(send('Acme'));
  await assert.rejects(send('Other'));
  answer = () => new Response('{}', { status: 201 });
  await send('Acme');
  await send('Acme');
  assert.ok(keys.every(Boolean));
  assert.equal(keys[1], keys[0], 'after a lost connection');
  assert.notEqual(keys[2], keys[0], 'other input');
  assert.equal(keys[3], keys[0], 'after a server error');
  assert.notEqual(keys[4], keys[0], 'a second creation on purpose');
});

test('signing out succeeds only when the session has ended', async () => {
  let answer: () => Response = () => new Response(null, { status: 204 });
  globalThis.fetch = async () => answer();
  const error = (status: number) => () => new Response(JSON.stringify({ error: { code: 'X', message: 'x' } }), { status });
  await signOut();
  answer = error(401); // it had already ended, for example when the first answer was lost
  await signOut();
  for (const status of [403, 429, 500, 503]) {
    answer = error(status);
    await assert.rejects(signOut(), { status });
  }
  answer = () => { throw new TypeError('connection lost'); };
  await assert.rejects(signOut(), { code: 'NETWORK' });
});
