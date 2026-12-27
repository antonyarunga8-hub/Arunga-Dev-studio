// Copies a local SQLite database into an EMPTY MongoDB database and verifies it.
// Usage:
//   MONGODB_URI=... MONGODB_DB_NAME=... node scripts/migrate-sqlite-to-mongo.ts <sqlite-file> [--dry-run] [--keep-platform-roles]
// The SQLite file is opened read-only. The connection string is read from the
// environment and is never printed. Do not import local test accounts into a
// public deployment (see docs/MONGODB_MIGRATION.md).
import { existsSync } from 'node:fs';
import { MongoStore } from '../src/store/mongo.ts';
import { migrateSqliteToMongo } from '../src/store/migrate.ts';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
const uri = process.env.MONGODB_URI;
const dbName = process.env.MONGODB_DB_NAME || 'arunga_dev_studio';
if (!file || !existsSync(file) || !uri) {
  console.error('Usage: MONGODB_URI=... [MONGODB_DB_NAME=...] node scripts/migrate-sqlite-to-mongo.ts <sqlite-file> [--dry-run] [--keep-platform-roles]');
  process.exit(2);
}
const store = new MongoStore(uri, dbName);
try {
  await store.init();
  const report = await migrateSqliteToMongo(file, store, {
    dryRun: args.includes('--dry-run'),
    keepPlatformRoles: args.includes('--keep-platform-roles'),
  });
  console.table(report.tables);
  console.log(`Platform roles cleared: ${report.platformRolesCleared}`);
  console.log(report.ok ? 'Migration verified.' : 'MIGRATION NOT VERIFIED — inspect the table above.');
  process.exitCode = report.ok ? 0 : 1;
} catch (err) {
  console.error(`Migration failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await store.close();
}
