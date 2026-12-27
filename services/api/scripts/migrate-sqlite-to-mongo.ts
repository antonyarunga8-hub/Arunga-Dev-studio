// Copies a local SQLite database into an EMPTY MongoDB database and verifies it.
// Usage:
//   MONGODB_URI=... MONGODB_DB_NAME=... node scripts/migrate-sqlite-to-mongo.ts <sqlite-file> [--dry-run] [--resume] [--keep-platform-roles]
// --dry-run  checks the source and target and writes nothing
// --resume   finishes an interrupted run (same file, same options)
// The SQLite file is opened read-only. The connection string is read from the
// environment and is never printed. Do not import local test accounts into a
// public deployment (see docs/MONGODB_MIGRATION.md).
import { existsSync } from 'node:fs';
import { MongoStore } from '../src/store/mongo.ts';
import { migrateSqliteToMongo } from '../src/store/migrate.ts';

const FLAGS = ['--dry-run', '--resume', '--keep-platform-roles'];
const args = process.argv.slice(2);
const files = args.filter((a) => !a.startsWith('--'));
const unknown = args.filter((a) => a.startsWith('--') && !FLAGS.includes(a));
const uri = process.env.MONGODB_URI;
const dbName = process.env.MONGODB_DB_NAME || 'arunga_dev_studio';
// An unknown flag is an error: a mistyped --dry-run must not start a real run.
if (unknown.length) console.error(`Unknown option: ${unknown.join(', ')}`);
if (unknown.length || files.length !== 1 || !existsSync(files[0]) || !uri) {
  console.error('Usage: MONGODB_URI=... [MONGODB_DB_NAME=...] node scripts/migrate-sqlite-to-mongo.ts <sqlite-file> [--dry-run] [--resume] [--keep-platform-roles]');
  process.exit(2);
}
// The store is not initialised here: that would create collections in a dry run.
const store = new MongoStore(uri, dbName);
try {
  const report = await migrateSqliteToMongo(files[0], store, {
    dryRun: args.includes('--dry-run'),
    resume: args.includes('--resume'),
    keepPlatformRoles: args.includes('--keep-platform-roles'),
  });
  console.table(report.tables);
  if (report.dryRun) {
    const toCopy = report.tables.reduce((n, t) => n + t.source - t.alreadyPresent, 0);
    console.log(`Platform roles that would be cleared: ${report.platformRolesCleared}`);
    console.log(`Dry run: nothing was written to "${dbName}". ${toCopy} documents would be copied.`);
  } else {
    console.log(`Platform roles cleared: ${report.platformRolesCleared}`);
    console.log(report.ok ? 'Migration verified.' : 'MIGRATION NOT VERIFIED — inspect the table above.');
  }
  process.exitCode = report.ok ? 0 : 1;
} catch (err) {
  console.error(`Migration failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await store.close();
}
