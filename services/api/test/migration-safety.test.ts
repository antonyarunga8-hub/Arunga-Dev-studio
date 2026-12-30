// Safety rules of the SQLite → MongoDB migrator: a dry run writes nothing, and
// an interrupted run can be resumed without deleting or overwriting anything.
// Under TEST_DB_DRIVER=mongodb the target is a real MongoDB store. Otherwise an
// in-memory SQLite store stands in for it, which exercises the migrator's own
// logic but not MongoDB.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig } from '../src/config.ts';
import { createApp } from '../src/app.ts';
import { SqliteStore } from '../src/store/sqlite.ts';
import { migrateSqliteToMongo } from '../src/store/migrate.ts';
import { TRANSIENT } from '../src/store/migrate.ts';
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
        if (!['debugFind', 'rawCount', 'rawByKeys'].includes(String(key))) writes.push(String(key));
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
  // The last table checked, so every earlier table looks empty. It is refused although it is not copied by default.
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
  const report = await migrateSqliteToMongo(file, target, { resume: true, includeTransient: true });
  assert.equal(report.ok, true);
  assert.equal((await real.debugFind('request_log', { request_id: 'same-request' })).length, 2);
});

test('sessions, request logs and idempotency records are copied only when asked for', async (t) => {
  const file = await makeSource(t);
  const first = await makeTarget();
  const report = await migrateSqliteToMongo(file, first.target);
  assert.equal(report.ok, true);
  assert.deepEqual(report.excluded.map((x) => x.table), [...TRANSIENT]);
  assert.ok(report.excluded.find((x) => x.table === 'sessions')!.source >= 3, 'what is left out is reported');
  for (const table of TRANSIENT) assert.equal((await first.real.debugFind(table)).length, 0, table);

  const second = await makeTarget();
  const all = await migrateSqliteToMongo(file, second.target, { includeTransient: true });
  assert.deepEqual([all.ok, all.excluded, all.tables.length], [true, [], TABLES.length]);
  assert.ok((await second.real.debugFind('sessions')).length >= 3);
});

test('resume refuses a target that is already in use', async (t) => {
  const file = await makeSource(t);
  const { target, real, writes } = await makeTarget(dropDuring('audit_events'));
  await assert.rejects(migrateSqliteToMongo(file, target), /connection lost/);
  await real.insertRequestLog({ request_id: 'live', occurred_at: '2026-01-01T00:00:00.000Z', method: 'GET', route: '/', path: '/', status: 200, duration_ms: 1, user_id: null, error_code: null, ip: null });
  writes.length = 0;
  await assert.rejects(migrateSqliteToMongo(file, target, { resume: true }), /already be in use/);
  assert.deepEqual(writes, []);
});

test('a source with broken references is refused; other oddities are reported', async (t) => {
  const file = await makeSource(t);
  const db = new DatabaseSync(file);
  db.exec("DELETE FROM org_members WHERE role = 'member'"); // leaves their project membership behind
  const odd = await makeTarget();
  assert.match((await migrateSqliteToMongo(file, odd.target, { dryRun: true })).warnings.join(), /1 project membership/);
  db.exec("PRAGMA foreign_keys = OFF; DELETE FROM users WHERE email = 'owner@arunga.test'");
  db.close();
  await assert.rejects(migrateSqliteToMongo(file, odd.target), /refer to missing records .*org_members → users/);
  assert.deepEqual(odd.writes, []);
});

test('a write to the source during the migration makes it fail', async (t) => {
  const file = await makeSource(t);
  let written = false;
  const { target } = await makeTarget(async (table, rows, real) => {
    if (!written) {
      written = true;
      const db = new DatabaseSync(file);
      db.exec("UPDATE users SET display_name = 'Changed meanwhile'");
      db.close();
    }
    return real.bulkInsertRaw(table, rows);
  });
  const report = await migrateSqliteToMongo(file, target);
  assert.equal(report.ok, false);
  assert.match(report.warnings.join(), /changed during the migration/);
});

test('batches of any size give the same checksums, and every table is copied in full', async (t) => {
  const file = await makeSource(t);
  const sums = [];
  for (const batchSize of [1, 3, 500]) {
    const report = await migrateSqliteToMongo(file, (await makeTarget()).target, { batchSize });
    assert.equal(report.ok, true);
    sums.push(report.tables.map((x) => [x.table, x.source, x.sha256]));
  }
  assert.deepEqual(sums[0], sums[1]);
  assert.deepEqual(sums[1], sums[2]);
});

test('the command refuses to write unless the target database is named twice', async (t) => {
  const file = await makeSource(t);
  const dir = mkdtempSync(join(tmpdir(), 'ads-migrate-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/migrate-sqlite-to-mongo.ts', import.meta.url));
  // The address is unreachable: reaching it at all would fail differently (exit code 1).
  const run = (db: string | undefined, ...args: string[]) => spawnSync(process.execPath, [script, file, ...args], {
    cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...process.env, MONGODB_URI: 'mongodb://127.0.0.1:1', MONGODB_DB_NAME: db },
  });
  assert.equal(run(undefined, '--dry-run').status, 2, 'no default database');
  assert.equal(run('studio').status, 2);
  const wrong = run('studio', '--target=studio_test');
  assert.equal(wrong.status, 2);
  assert.match(wrong.stderr, /--target=studio;/);
  assert.equal(run('studio', '--target=studio', '--dryrun').status, 2, 'unknown option');
  assert.deepEqual(readdirSync(dir), []);
});
