// Copies a local SQLite database into an EMPTY MongoDB database and verifies it.
// Usage:
//   MONGODB_URI=... MONGODB_DB_NAME=... node scripts/migrate-sqlite-to-mongo.ts <sqlite-file> (--dry-run | --target=<database>) [options]
// --dry-run            checks the source and target and writes nothing
// --target=<database>  required for a real run; must repeat MONGODB_DB_NAME, to
//                      confirm which database is written to
// --resume             finishes an interrupted run (same file, same options)
// --include-transient  also copies sessions, request logs and idempotency records
// --keep-platform-roles
// A real run writes migration-manifest-<time>.json to the current folder: what
// was copied, with checksums, and no connection details or personal data.
// The SQLite file is opened read-only. The connection string is read from the
// environment and is never printed. Do not import local test accounts into a
// public deployment (see docs/MONGODB_MIGRATION.md).
import { existsSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { MongoStore } from '../src/store/mongo.ts';
import { migrateSqliteToMongo } from '../src/store/migrate.ts';

const FLAGS = ['--dry-run', '--resume', '--include-transient', '--keep-platform-roles'];
const args = process.argv.slice(2);
const files = args.filter((a) => !a.startsWith('--'));
const confirmed = args.find((a) => a.startsWith('--target='))?.slice('--target='.length);
const unknown = args.filter((a) => a.startsWith('--') && !a.startsWith('--target=') && !FLAGS.includes(a));
const uri = process.env.MONGODB_URI;
const dbName = process.env.MONGODB_DB_NAME;
const dryRun = args.includes('--dry-run');
// An unknown flag is an error: a mistyped --dry-run must not start a real run.
if (unknown.length) console.error(`Unknown option: ${unknown.join(', ')}`);
if (unknown.length || files.length !== 1 || !existsSync(files[0]) || !uri || !dbName) {
  console.error('Usage: MONGODB_URI=... MONGODB_DB_NAME=... node scripts/migrate-sqlite-to-mongo.ts <sqlite-file> (--dry-run | --target=<database>) [--resume] [--include-transient] [--keep-platform-roles]');
  process.exit(2);
}
if (confirmed === undefined ? !dryRun : confirmed !== dbName) {
  console.error(`MONGODB_DB_NAME is "${dbName}". To write to that database, add --target=${dbName}; to only check, use --dry-run.`);
  process.exit(2);
}
const options = {
  dryRun,
  resume: args.includes('--resume'),
  includeTransient: args.includes('--include-transient'),
  keepPlatformRoles: args.includes('--keep-platform-roles'),
};
const startedAt = new Date().toISOString();
// The store is not initialised here: that would create collections in a dry run.
const store = new MongoStore(uri, dbName);
try {
  const report = await migrateSqliteToMongo(files[0], store, options);
  console.table(report.tables.map(({ sha256, ...t }) => ({ ...t, sha256: sha256.slice(0, 12) })));
  if (report.excluded.length) console.log(`Not copied: ${report.excluded.map((t) => `${t.table} (${t.source})`).join(', ')}`);
  for (const w of report.warnings) console.log(`WARNING: ${w}`);
  if (dryRun) {
    const toCopy = report.tables.reduce((n, t) => n + t.source - t.alreadyPresent, 0);
    console.log(`Platform roles that would be cleared: ${report.platformRolesCleared}`);
    console.log(`Dry run: nothing was written to "${dbName}". ${toCopy} documents would be copied.`);
  } else {
    const manifest = `migration-manifest-${startedAt.replace(/[:.]/g, '-')}.json`;
    writeFileSync(manifest, JSON.stringify({ startedAt, finishedAt: new Date().toISOString(), sourceFile: basename(files[0]), targetDatabase: dbName, options, ...report }, null, 2) + '\n', { flag: 'wx' });
    console.log(`Platform roles cleared: ${report.platformRolesCleared}`);
    console.log(`Manifest: ${manifest}`);
    console.log(report.ok ? 'Migration verified.' : 'MIGRATION NOT VERIFIED — see the table and warnings above.');
  }
  process.exitCode = report.ok ? 0 : 1;
} catch (err) {
  console.error(`Migration failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await store.close();
}
