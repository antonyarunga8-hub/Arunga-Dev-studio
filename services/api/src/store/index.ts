import type { Config } from '../config.ts';
import { MongoStore } from './mongo.ts';
import { SqliteStore } from './sqlite.ts';
import type { Store } from './types.ts';

export type { Store } from './types.ts';

/** Creates and initialises the configured store. */
export async function createStore(config: Config): Promise<Store> {
  const store: Store = config.databaseDriver === 'mongodb'
    ? new MongoStore(requireUri(config.mongodbUri), config.mongodbDbName)
    : new SqliteStore(config.databasePath);
  await store.init();
  return store;
}

function requireUri(uri: string | null): string {
  if (!uri) throw new Error('MONGODB_URI is required when DATABASE_DRIVER=mongodb');
  return uri;
}
