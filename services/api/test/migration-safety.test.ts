// Safety rules of the SQLite → MongoDB migrator: a dry run writes nothing, and
// an interrupted run can be resumed without deleting or overwriting anything.
// Under TEST_DB_DRIVER=mongodb the target is a real MongoDB store. Otherwise an
// in-memory SQLite store stands in for it, which exercises the migrator's own
// logic but not MongoDB.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig } from '../src/config.ts';
import { createApp } from '../src/app.ts';
import { SqliteStore } from '../src/store/sqlite.ts';
import { migrateSqliteToMongo } from '../src/store/migrate.ts';
import { TABLES } from '../src/store/types.ts';
import type { Row, Store, TableName } from '../src/store/types.ts';
import { addOrgMember, createOrg, createProject, makeStore, signUp } from './helpers.ts';

/** Builds a source database through the real API and returns its path. */
async function makeSource(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ads-migrate-safety-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'source.sqlite');
  const sqlite = new SqliteStore(file);
  const config = loadConfig({ env: 'test', logLevel: 'silent', rateLimits: { authPerMinute: 1000, generalPerMinute: 10000 }, platformAdminEmails: ['admin@arunga.test'] });
  const { app } = createApp(sqlite, config);
  await signUp(app, 'admin@arunga.test', 'Admin');
  const owner = await signUp(app, 'owner@arunga.test', 'Owner');
  const org = await createOrg(owner);
  const project = await createProject(owner, org.id);
  await addOrgMember(app, owner, org.id, 'member', { id: project.id, role: 'developer' });
  await sqlite.close();
  return file;
}

type Insert = (table: TableName, rows: Row[], real: Store) => Promise<void>;

/** An empty target that records writes. `insert` can replace bulkInsertRaw to simulate failures. */
async function makeTarget(insert?: Insert) {
  const real = await makeStore();
  const writes: string[] = [];
  const target = new Proxy(real, {
    get(store, key) {
      if (key === 'driver') return 'mongodb';
      const value = Reflect.get(store, key, store);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (key !== 'debugFind') writes.push(String(key));
        if (key === 'bulkInsertRaw' && insert) return insert(args[0] as TableName, args[1] as Row[], store);
        return value.apply(store, args);
      };
    },
  });
  return { real, target, writes };
}

const total = async (store: Store) => (await Promise.all(TABLES.map((t) => store.debugFind(t)))).reduce((n, rows) => n + rows.length, 0);

/** Writes half of the given table's first batch, then fails like a dropped connection. */
const dropDuring = (table: TableName): Insert => async (t, rows, real) => {
  if (t !== table) return real.bulkInsertRaw(t, rows);
  await real.bulkInsertRaw(t, rows.slice(0, Math.floor(rows.length / 2)));
  throw new Error('connection lost');
};

test('a dry run writes nothing, not even collections, and does not claim to have verified a copy', async (t) => {
  const file = await makeSource(t);
  const { target, real, writes } = await makeTarget();
  const report = await migrateSqliteToMongo(file, target, { dryRun: true });
  assert.deepEqual(writes, []);
  assert.equal(await total(real), 0);
  assert.equal(report.dryRun, true);
  assert.equal(report.platformRolesCleared, 1);
  assert.ok(report.tables.find((x) => x.table === 'users')!.source >= 3);
  for (const row of report.tables) assert.deepEqual([row.copied, row.verified], [0, null], row.table);
});

test('a target that already holds data is refused before anything is written, in dry runs too', async (t) => {
  const file = await makeSource(t);
  const { target, real, writes } = await makeTarget();
  // The last table checked, so every earlier table looks empty.
  await real.bulkInsertRaw('idempotency_keys', [{ user_id: 'x', idem_key: 'k', method: 'POST', path: '/', request_hash: 'h', status: 201, response_json: '{}', created_at: '2026-01-01T00:00:00.000Z' }]);
  for (const dryRun of [true, false]) await assert.rejects(migrateSqliteToMongo(file, target, { dryRun }), /not empty/);
  assert.deepEqual(writes, []);
  assert.equal(await total(real), 1);
});

test('an interrupted migration can be resumed and ends complete, without duplicates', async (t) => {
  const file = await makeSource(t);
  const { target, real } = await makeTarget(dropDuring('audit_events'));
  await assert.rejects(migrateSqliteToMongo(file, target), /connection lost.*--resume/s);
  const partial = await total(real);
  assert.ok(partial > 0);

  const retry = new Proxy(real, {
    get: (s, k) => { if (k === 'driver') return 'mongodb'; const v = Reflect.get(s, k, s); return typeof v === 'function' ? v.bind(s) : v; },
  });
  await assert.rejects(migrateSqliteToMongo(file, retry), /not empty/, 'resuming must be asked for');
  const preview = await migrateSqliteToMongo(file, retry, { resume: true, dryRun: true });
  assert.equal(await total(real), partial, 'a resume dry run writes nothing');
  assert.equal(preview.tables.reduce((n, x) => n + x.alreadyPresent, 0), partial);

  const report = await migrateSqliteToMongo(file, retry, { resume: true });
  assert.equal(report.ok, true, JSON.stringify(report.tables));
  for (const row of report.tables) {
    assert.equal(row.verified, true, row.table);
    assert.equal(row.alreadyPresent + row.copied, row.source, row.table);
  }
  assert.equal(await total(real), report.tables.reduce((n, x) => n + x.source, 0));
  assert.equal((await real.getUserByEmail('admin@arunga.test'))!.platform_role, null);
});

test('resume refuses a target holding anything that is not an exact copy of the source', async (t) => {
  const file = await makeSource(t);
  const { target, real, writes } = await makeTarget(dropDuring('audit_events'));
  await assert.rejects(migrateSqliteToMongo(file, target), /connection lost/);
  const owner = (await real.getUserByEmail('owner@arunga.test'))!;
  await real.updateUserProfile(owner.id, 'Changed after the copy', owner.settings_json, owner.updated_at);
  const before = await total(real);
  writes.length = 0;
  await assert.rejects(migrateSqliteToMongo(file, target, { resume: true }), /"users".*does not match/s);
  assert.deepEqual(writes, []);
  assert.equal(await total(real), before);
  assert.equal((await real.getUserById(owner.id))!.display_name, 'Changed after the copy');
});

test('identical request-log rows are all copied', async (t) => {
  const file = await makeSource(t);
  const src = new SqliteStore(file);
  const twin = { request_id: 'same-request', occurred_at: '2026-01-01T00:00:00.000Z', method: 'GET', route: '/', path: '/', status: 200, duration_ms: 1.5, user_id: null, error_code: null, ip: null };
  await src.insertRequestLog(twin);
  await src.insertRequestLog(twin);
  await src.close();
  const { target, real } = await makeTarget();
  await real.bulkInsertRaw('request_log', [twin]);
  const report = await migrateSqliteToMongo(file, target, { resume: true });
  assert.equal(report.ok, true);
  assert.equal((await real.debugFind('request_log', { request_id: 'same-request' })).length, 2);
});
