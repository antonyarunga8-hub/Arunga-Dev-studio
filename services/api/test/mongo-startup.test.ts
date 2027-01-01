// Startup of the MongoDB store when collections already exist. The app's database
// user has only `readWrite`, which does not include collMod. A stand-in for the
// driver is used so that this runs without a MongoDB server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MongoServerError } from 'mongodb';
import type { MongoClient } from 'mongodb';
import { MongoStore, MONGO_SCHEMA_VERSION } from '../src/store/mongo.ts';
import { TABLES } from '../src/store/types.ts';

type Options = Record<string, unknown>;

function fakeServer(refusalCode = 13) {
  const collections = new Map<string, Options>();
  const state = { version: null as number | null, collMods: [] as string[], failCreate: null as string | null, collections };
  const db = {
    collection: (name: string) => ({
      findOne: async () => (state.version === null ? null : { _id: state.version }),
      createIndexes: async () => [],
      updateOne: async (filter: { _id: number }) => { if (name === 'schema_migrations') state.version = filter._id; },
    }),
    listCollections: (filter: { name?: string } = {}) => ({
      toArray: async () => [...collections].filter(([name]) => !filter.name || filter.name === name).map(([name, options]) => ({ name, options: structuredClone(options) })),
    }),
    createCollection: async (name: string, options: Options) => {
      if (state.failCreate === name) throw new Error('connection lost');
      if (collections.has(name)) throw new MongoServerError({ message: 'already exists', code: 48 });
      collections.set(name, structuredClone(options));
    },
    command: async (c: Options) => {
      state.collMods.push(String(c.collMod));
      throw new MongoServerError({ message: 'user is not allowed to do action [collMod] on [studio_test.users]', code: refusalCode });
    },
  };
  return { state, store: new MongoStore({ db: () => db } as unknown as MongoClient, 'studio_test') };
}

test('an interrupted first start can be repeated without extra database permissions', async () => {
  const { state, store } = fakeServer();
  state.failCreate = TABLES[5];
  await assert.rejects(store.init(), /connection lost/);
  assert.equal(state.version, null);
  state.failCreate = null;
  await store.init();
  assert.deepEqual([state.version, state.collMods, state.collections.size], [MONGO_SCHEMA_VERSION, [], TABLES.length]);
});

test('two servers can start on an empty database at the same time', async () => {
  const { state, store } = fakeServer();
  await Promise.all([store.init(), store.init()]);
  assert.deepEqual([state.version, state.collMods], [MONGO_SCHEMA_VERSION, []]);
});

// MongoDB refuses with code 13; Atlas shared clusters refuse with 8000.
for (const code of [13, 8000]) {
  test(`a schema upgrade the database user may not perform is refused with an explanation and not recorded (code ${code})`, async () => {
    const { state, store } = fakeServer(code);
    await store.init();
    state.version = null;
    state.collections.set('users', {});
    await assert.rejects(store.init(), /"users".*dbAdmin/s);
    assert.deepEqual([state.version, state.collMods], [null, ['users']]);
  });
}
