// Test helpers. Every test app uses a real database and the real middleware
// stack — no mocked services. The store is chosen by TEST_DB_DRIVER:
//   sqlite  (default) — a fresh in-memory SQLite database per app
//   mongodb           — a fresh database per app on a local MongoDB replica set
//                       (mongodb-memory-server), or on TEST_MONGODB_URI if set.
import { after } from 'node:test';
import request from 'supertest';
import type { Agent } from 'supertest';
import { MongoClient } from 'mongodb';
import { loadConfig } from '../src/config.ts';
import type { Config } from '../src/config.ts';
import { createApp } from '../src/app.ts';
import { SqliteStore } from '../src/store/sqlite.ts';
import { MongoStore } from '../src/store/mongo.ts';
import type { Store } from '../src/store/types.ts';
import { newId } from '../src/lib/crypto.ts';

export const TEST_DRIVER = (process.env.TEST_DB_DRIVER ?? 'sqlite') as 'sqlite' | 'mongodb';

// With TEST_MONGODB_URI (e.g. a dedicated test database on a real cluster) all
// apps share one database, TEST_MONGODB_DB, which must end in "_test" and is
// emptied before each app. Otherwise a local replica set is started and each
// app gets its own throwaway database.
const EXTERNAL_URI = process.env.TEST_MONGODB_URI;
const EXTERNAL_DB = process.env.TEST_MONGODB_DB ?? 'arunga_dev_studio_test';
if (EXTERNAL_URI && !EXTERNAL_DB.endsWith('_test')) throw new Error('TEST_MONGODB_DB must end in "_test"');

let mongo: Promise<{ client: MongoClient; stop: () => Promise<void> }> | null = null;
const createdDbs: string[] = [];

async function mongoClient() {
  mongo ??= (async () => {
    let uri = EXTERNAL_URI;
    let stopServer = async () => {};
    if (!uri) {
      const { MongoMemoryReplSet } = await import('mongodb-memory-server');
      const rs = await MongoMemoryReplSet.create({
        replSet: { count: 1, storageEngine: 'wiredTiger', args: ['--wiredTigerCacheSizeGB', '0.25'] },
        instanceOpts: [{ launchTimeout: 60_000 }], // the default 10 s is too short on a slow or busy computer
      });
      uri = rs.getUri();
      stopServer = async () => { await rs.stop(); };
    }
    // An open client keeps retrying a lost connection and so keeps this process
    // alive forever: always close it, even when setup or cleanup fails.
    const client = new MongoClient(uri, { appName: 'arunga-dev-studio-tests' });
    const close = async () => {
      try { await client.close(); } finally { await stopServer(); }
    };
    try {
      await client.connect();
      if (EXTERNAL_URI) await assertTestUserIsScoped(client);
    } catch (err) {
      await close();
      throw err;
    }
    return {
      client,
      stop: async () => {
        try {
          // Remove only what these tests created.
          await Promise.all(logWrites);
          if (EXTERNAL_URI) await emptyDb(client, EXTERNAL_DB);
          for (const name of createdDbs) await client.db(name).dropDatabase().catch(() => {});
        } finally {
          await close();
        }
      },
    };
  })();
  return (await mongo).client;
}

/**
 * Safety guard for shared clusters: the test user must NOT be able to read the
 * production database. If it can (e.g. it was created with atlasAdmin), abort
 * before any test writes or cleans up anything.
 */
async function assertTestUserIsScoped(client: MongoClient) {
  const prod = process.env.PRODUCTION_DB_NAME ?? 'arunga_dev_studio';
  try {
    await client.db(prod).listCollections({}, { nameOnly: true }).toArray();
  } catch (err) {
    // Correctly scoped: MongoDB answers 13 (Unauthorized). Atlas shared clusters
    // answer 8000, which also covers other failures, so match its wording too.
    const { code, message } = err as { code?: number; message?: string };
    if (code === 13 || (code === 8000 && /not allowed to do action \[listCollections\]/.test(message ?? ''))) return;
    throw err;
  }
  throw new Error(`Refusing to run: the test database user can read "${prod}". Give it readWrite on ${EXTERNAL_DB} only.`);
}

async function emptyDb(client: MongoClient, name: string) {
  const db = client.db(name);
  for (const c of await db.listCollections({}, { nameOnly: true }).toArray()) await db.collection(c.name).drop();
}

// The server saves request-log entries just after it has answered. One that arrived
// after the shared database was emptied would recreate that collection without its
// validation rules, so wait for them first.
const logWrites = new Set<Promise<unknown>>();
function trackLogWrites(store: Store): Store {
  const insert = store.insertRequestLog.bind(store);
  store.insertRequestLog = (row) => {
    const write = insert(row);
    const settled = write.catch(() => {}).finally(() => logWrites.delete(settled));
    logWrites.add(settled);
    return write;
  };
  return store;
}
/** Resolves when every request answered so far has its request-log entry saved, however slow the database is. */
export async function logWritesSettled() {
  // An entry is started as its response finishes, which can be just after the client has it.
  await new Promise((r) => setTimeout(r, 50));
  await Promise.all(logWrites);
}

after(async () => {
  if (mongo) await (await mongo).stop();
});

export async function makeStore(): Promise<Store> {
  if (TEST_DRIVER === 'mongodb') {
    const client = await mongoClient();
    let name = EXTERNAL_DB;
    if (EXTERNAL_URI) {
      await Promise.all(logWrites);
      await emptyDb(client, name);
    } else {
      name = `ads_test_${newId().replace(/-/g, '').slice(0, 24)}`;
      createdDbs.push(name);
    }
    const store = new MongoStore(client, name);
    await store.init();
    return trackLogWrites(store);
  }
  const store = new SqliteStore(':memory:');
  await store.init();
  return trackLogWrites(store);
}

export async function makeApp(overrides: Partial<Config> = {}) {
  const store = await makeStore();
  const config = loadConfig({
    env: 'test',
    logLevel: 'error', // a 500 must leave its cause in the test output
    rateLimits: { authPerMinute: 1000, generalPerMinute: 10000 },
    platformAdminEmails: ['admin@arunga.test'],
    ...overrides,
  });
  const { app } = createApp(store, config);
  return { app, store, config };
}

/**
 * The same store, but every call first yields to the event loop, as a networked
 * database does. Without this, in-process SQLite hides check-then-act races.
 * `afterCall` runs once a call has finished, before its caller sees the result.
 */
export function overlapping(store: Store, afterCall?: (method: string) => Promise<void>): Store {
  return new Proxy(store, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      return async (...args: unknown[]) => {
        await new Promise((r) => setTimeout(r, 5));
        const out = await value.apply(target, args);
        await afterCall?.(String(key));
        return out;
      };
    },
  });
}

export interface TestUser {
  agent: Agent;
  csrf: string;
  id: string;
  email: string;
}

let n = 0;
export async function signUp(app: Parameters<typeof request.agent>[0], email?: string, displayName = 'Tester'): Promise<TestUser> {
  const agent = request.agent(app);
  const e = email ?? `user${++n}-${Date.now()}@arunga.test`;
  const res = await agent.post('/api/v1/auth/register').send({ email: e, password: 'correct-horse-battery-staple', displayName });
  if (res.status !== 201) throw new Error(`register failed ${res.status} ${JSON.stringify(res.body)}`);
  return { agent, csrf: res.body.csrfToken, id: res.body.user.id, email: e };
}

export async function createOrg(u: TestUser, name = 'Acme Labs') {
  const res = await u.agent.post('/api/v1/organizations').set('x-csrf-token', u.csrf).send({ name });
  if (res.status !== 201) throw new Error(`org failed ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.organization as { id: string; slug: string; version: number };
}

export async function createProject(u: TestUser, orgId: string, name = 'Core Platform') {
  const res = await u.agent.post('/api/v1/projects').set('x-csrf-token', u.csrf).send({ orgId, name });
  if (res.status !== 201) throw new Error(`project failed ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.project as { id: string; version: number; slug: string };
}

/** Invite + accept, returning the new member. */
export async function addOrgMember(app: Parameters<typeof request.agent>[0], owner: TestUser, orgId: string, orgRole = 'member', project?: { id: string; role: string }) {
  const member = await signUp(app);
  const inv = await owner.agent
    .post(`/api/v1/organizations/${orgId}/invitations`)
    .set('x-csrf-token', owner.csrf)
    .send({ email: member.email, orgRole, ...(project ? { projectId: project.id, projectRole: project.role } : {}) });
  if (inv.status !== 201) throw new Error(`invite failed ${inv.status} ${JSON.stringify(inv.body)}`);
  const acc = await member.agent.post('/api/v1/invitations/accept').set('x-csrf-token', member.csrf).send({ token: inv.body.acceptToken });
  if (acc.status !== 200) throw new Error(`accept failed ${acc.status} ${JSON.stringify(acc.body)}`);
  return member;
}
