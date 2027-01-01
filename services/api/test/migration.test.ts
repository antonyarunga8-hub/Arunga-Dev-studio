// SQLite → MongoDB data migration. Runs only when the suite targets MongoDB
// (TEST_DB_DRIVER=mongodb); under SQLite it is reported as skipped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import request from 'supertest';
import { loadConfig } from '../src/config.ts';
import { createApp } from '../src/app.ts';
import { SqliteStore } from '../src/store/sqlite.ts';
import { migrateSqliteToMongo } from '../src/store/migrate.ts';
import { TABLES } from '../src/store/types.ts';
import { TEST_DRIVER, makeStore, signUp, createOrg, createProject, addOrgMember } from './helpers.ts';

const skip = TEST_DRIVER !== 'mongodb' && 'requires TEST_DB_DRIVER=mongodb';
const cfg = () => loadConfig({ env: 'test', logLevel: 'silent', rateLimits: { authPerMinute: 1000, generalPerMinute: 10000 }, platformAdminEmails: ['admin@arunga.test'] });

test('migrates every table from SQLite to MongoDB without loss, leaves SQLite untouched, and the API works on the result', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ads-migrate-'));
  const file = join(dir, 'source.sqlite');
  try {
    // 1. Build realistic source data through the real API on SQLite.
    const sqlite = new SqliteStore(file);
    const srcApp = createApp(sqlite, cfg()).app;
    const admin = await signUp(srcApp, 'admin@arunga.test', 'Admin');
    const owner = await signUp(srcApp, 'owner@arunga.test', 'Owner');
    const org = await createOrg(owner, 'Migration Org');
    const project = await createProject(owner, org.id, 'Migrated Project');
    const member = await addOrgMember(srcApp, owner, org.id, 'member', { id: project.id, role: 'developer' });
    await owner.agent.post(`/api/v1/organizations/${org.id}/invitations`).set('x-csrf-token', owner.csrf).send({ email: 'pending@arunga.test', orgRole: 'viewer' });
    await owner.agent.patch('/api/v1/users/me').set('x-csrf-token', owner.csrf).send({ settings: { theme: 'light', soundEnabled: true } });
    await admin.agent.get('/api/v1/admin/health');
    await sqlite.close();
    const before = createHash('sha256').update(readFileSync(file)).digest('hex');
    const sizeBefore = statSync(file).size;

    // 2. Migrate.
    const mongo = await makeStore();
    const report = await migrateSqliteToMongo(file, mongo, { includeTransient: true });
    assert.equal(report.ok, true, JSON.stringify(report.tables));
    for (const t of TABLES) {
      const row = report.tables.find((x) => x.table === t)!;
      assert.equal(row.source, row.copied, t);
      assert.equal(row.verified, true, t);
    }
    assert.ok(report.tables.find((x) => x.table === 'users')!.copied >= 3);
    assert.ok(report.tables.find((x) => x.table === 'audit_events')!.copied > 5);
    assert.equal(report.platformRolesCleared, 1, 'platform roles are not carried over by default');

    // 3. Source file unchanged.
    assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'), before);
    assert.equal(statSync(file).size, sizeBefore);

    // 4. Refuses to migrate into a non-empty target.
    await assert.rejects(migrateSqliteToMongo(file, mongo), /not empty/);

    // 5. The API works against the migrated data: same passwords, roles, settings, tenancy.
    const app = createApp(mongo, cfg()).app;
    const o = request.agent(app);
    const login = await o.post('/api/v1/auth/login').send({ email: 'owner@arunga.test', password: 'correct-horse-battery-staple' });
    assert.equal(login.status, 200);
    assert.equal(login.body.user.settings.theme, 'light');
    assert.equal(login.body.user.settings.soundEnabled, true);
    const projects = await o.get(`/api/v1/projects?orgId=${org.id}`);
    assert.deepEqual(projects.body.projects.map((p: { name: string }) => p.name), ['Migrated Project']);
    const members = await o.get(`/api/v1/projects/${project.id}/members`);
    assert.deepEqual(members.body.members.map((m: { role: string }) => m.role).sort(), ['developer', 'owner']);
    const invites = await o.get(`/api/v1/organizations/${org.id}/invitations`);
    assert.ok(invites.body.invitations.some((i: { email: string; status: string }) => i.email === 'pending@arunga.test' && i.status === 'pending'));

    const m = request.agent(app);
    assert.equal((await m.post('/api/v1/auth/login').send({ email: member.email, password: 'correct-horse-battery-staple' })).status, 200);
    const mp = await m.get(`/api/v1/projects/${project.id}`);
    assert.equal(mp.body.project.myRole, 'developer');

    // Migrated admin has no platform role until granted explicitly.
    const a = request.agent(app);
    await a.post('/api/v1/auth/login').send({ email: 'admin@arunga.test', password: 'correct-horse-battery-staple' });
    assert.equal((await a.get('/api/v1/admin/health')).status, 403);

  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MongoDB collections enforce schema validation and unique indexes', { skip }, async () => {
  const store = await makeStore();
  const now = new Date().toISOString();
  const user = { id: 'u1', email: 'x@arunga.test', display_name: 'X', password_hash: 'h', platform_role: null, settings_json: '{}', status: 'active', created_at: now, updated_at: now };
  await store.insertUser(user);
  await assert.rejects(store.insertUser({ ...user, id: 'u2' }), /duplicate|E11000/i, 'email is unique');
  await assert.rejects(store.bulkInsertRaw('users', [{ ...user, id: 'u3', email: 'y@arunga.test', status: 'bogus' }]), /validation/i, 'status enum enforced');
  await assert.rejects(store.bulkInsertRaw('org_members', [{ org_id: 'o', user_id: 'u1', role: 'superuser', created_at: now }]), /validation/i, 'role enum enforced');
  await assert.rejects(store.bulkInsertRaw('projects', [{ id: 'p', org_id: 'o' }]), /validation/i, 'required fields enforced');
});
