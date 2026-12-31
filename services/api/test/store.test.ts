// Store-level guarantees, run against whichever driver the suite targets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Db } from 'mongodb';
import { MongoStore, COLLECTIONS, MONGO_SCHEMA_VERSION } from '../src/store/mongo.ts';
import { TABLES } from '../src/store/types.ts';
import { TEST_DRIVER, makeStore } from './helpers.ts';

const now = () => new Date().toISOString();
const user = (id: string, email: string) => ({
  id, email, display_name: id, password_hash: 'h', platform_role: null, settings_json: '{}', status: 'active', created_at: now(), updated_at: now(),
});

test('multi-document writes are atomic: a failed membership insert rolls back the organization', async () => {
  const store = await makeStore();
  await store.insertUser(user('u-tx', 'tx@arunga.test'));
  const orgId = 'org-tx';
  // Make the SECOND write of createOrgWithOwner fail after the first succeeded:
  // SQLite enforces a foreign key to users; MongoDB enforces the unique membership key.
  let owner = 'u-tx';
  if (TEST_DRIVER === 'mongodb') {
    await store.bulkInsertRaw('org_members', [{ org_id: orgId, user_id: 'u-tx', role: 'member', created_at: now() }]);
  } else {
    owner = 'no-such-user';
  }
  await assert.rejects(
    store.createOrgWithOwner({ id: orgId, name: 'Tx', slug: 'tx-org', status: 'active', created_by: 'u-tx', created_at: now(), updated_at: now(), version: 1 }, owner, now()),
  );
  assert.equal(await store.getOrg(orgId), null, 'organization insert was rolled back');
  assert.equal(await store.orgSlugExists('tx-org'), false);
});

test('accepting an invitation is atomic and never changes an existing role', async () => {
  const store = await makeStore();
  await store.insertUser(user('owner', 'o@arunga.test'));
  await store.createOrgWithOwner({ id: 'org-a', name: 'A', slug: 'org-a', status: 'active', created_by: 'owner', created_at: now(), updated_at: now(), version: 1 }, 'owner', now());
  await store.createProjectWithOwner({ id: 'p-a', org_id: 'org-a', name: 'P', slug: 'p', description: '', status: 'active', created_by: 'owner', created_at: now(), updated_at: now(), version: 1 }, 'owner', now());
  const inv = {
    id: 'inv-a', org_id: 'org-a', project_id: 'p-a', email: 'o@arunga.test', org_role: 'viewer', project_role: 'reviewer',
    token_hash: 'th-a', status: 'pending', invited_by: 'owner', created_at: now(), expires_at: '2999-01-01T00:00:00.000Z', accepted_by: null, accepted_at: null,
  };
  await store.insertInvitation(inv, 'owner');
  await store.acceptInvitation(inv, 'owner', now());
  assert.equal(await store.getOrgRole('org-a', 'owner'), 'owner');
  assert.equal(await store.getProjectRole('p-a', 'owner'), 'owner');
  assert.equal((await store.getInvitation('inv-a'))!.status, 'accepted');
});

test('optimistic concurrency rejects a stale version', async () => {
  const store = await makeStore();
  await store.insertUser(user('u-v', 'v@arunga.test'));
  await store.createOrgWithOwner({ id: 'org-v', name: 'V', slug: 'org-v', status: 'active', created_by: 'u-v', created_at: now(), updated_at: now(), version: 1 }, 'u-v', now());
  assert.equal(await store.updateOrgName('org-v', 'V2', 1, now()), true);
  assert.equal(await store.updateOrgName('org-v', 'V3', 1, now()), false);
  assert.equal((await store.getOrg('org-v'))!.name, 'V2');
});

test('MongoDB collections have the documented validators and unique indexes', { skip: TEST_DRIVER !== 'mongodb' && 'requires TEST_DB_DRIVER=mongodb' }, async () => {
  const store = (await makeStore()) as MongoStore;
  for (const table of TABLES) {
    const indexes = await store.c(table).indexes();
    for (const spec of COLLECTIONS[table].indexes) {
      const found = indexes.find((i) => i.name === spec.name);
      assert.ok(found, `${table}.${spec.name} exists`);
      assert.deepEqual(found!.key, spec.key, `${table}.${spec.name} key`);
      assert.equal(!!found!.unique, !!spec.unique, `${table}.${spec.name} uniqueness`);
    }
  }
  assert.deepEqual((await store.ping()).schemaVersion, 1);
});

test('an existing MongoDB collection without validation rules is upgraded, or refused if the user may not do that', { skip: TEST_DRIVER !== 'mongodb' && 'requires TEST_DB_DRIVER=mongodb' }, async () => {
  const store = (await makeStore()) as MongoStore;
  const { db } = store as unknown as { db: Db };
  // As an interrupted first start leaves it: rules in place, version not recorded.
  await db.collection('schema_migrations').deleteMany({});
  await store.init();
  assert.equal((await store.ping()).schemaVersion, MONGO_SCHEMA_VERSION);
  // As an older release might leave it: no rules.
  await db.collection('schema_migrations').deleteMany({});
  await db.collection('users').drop();
  await db.createCollection('users');
  const refusal = await store.init().then(() => null, (e: Error) => e);
  if (refusal) {
    // The test user on Atlas has readWrite only.
    assert.match(refusal.message, /dbAdmin/);
    assert.equal((await store.ping()).schemaVersion, 0);
  } else {
    await assert.rejects(store.bulkInsertRaw('users', [{ ...user('u-bad', 'bad@arunga.test'), status: 'bogus' }]), /validation/i);
  }
});
