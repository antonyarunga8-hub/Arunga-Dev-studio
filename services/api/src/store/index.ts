import { MongoDriverError, MongoError, MongoNetworkError, MongoServerSelectionError } from 'mongodb';
import type { Config } from '../config.ts';
import { MongoStore } from './mongo.ts';
import { SqliteStore } from './sqlite.ts';
import type { Store } from './types.ts';

export type { Store } from './types.ts';

/** True when the database could not be reached, as opposed to refusing an operation. */
export function isDatabaseUnavailable(err: unknown): boolean {
  if (err instanceof MongoNetworkError || err instanceof MongoServerSelectionError) return true;
  if (err instanceof MongoDriverError && /^Mongo(NotConnected|TopologyClosed|ClientClosed|WaitQueueTimeout)Error$/.test(err.name)) return true;
  if (err instanceof MongoError && (err.hasErrorLabel('TransientTransactionError') || err.hasErrorLabel('RetryableWriteError') || err.hasErrorLabel('UnknownTransactionCommitResult'))) return true;
  // node:sqlite: closed, or locked by another process for longer than busy_timeout.
  return err instanceof Error && /database is (not open|locked)/.test(err.message);
}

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
