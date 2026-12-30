// Logic of the web client that needs no browser.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { api, setSessionLostHandler } from '../src/api.ts';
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
