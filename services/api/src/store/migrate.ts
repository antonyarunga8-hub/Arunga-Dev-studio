// One-way copy of a SQLite database into an empty MongoDB database.
// - The SQLite file is opened read-only and never modified.
// - Refuses to write into a MongoDB database that already holds data.
// - Verifies every table afterwards (row counts and a full content comparison).
// - Platform roles are cleared by default: production grants them with the
//   audited grant-role script, and local accounts may have known passwords.
import { DatabaseSync } from 'node:sqlite';
import { TABLES } from './types.ts';
import type { Row, Store, TableName } from './types.ts';

export interface MigrationReport {
  tables: { table: TableName; source: number; copied: number; verified: boolean }[];
  platformRolesCleared: number;
  ok: boolean;
}

export interface MigrationOptions {
  keepPlatformRoles?: boolean;
  dryRun?: boolean;
  batchSize?: number;
}

/** SQLite column values → document values (BigInt → number, drop request_log rowid). */
function normalise(table: TableName, row: Row): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) {
    if (table === 'request_log' && k === 'id') continue;
    out[k] = typeof v === 'bigint' ? Number(v) : v;
  }
  return out;
}

const canonical = (rows: Row[]) =>
  rows.map((r) => JSON.stringify(Object.keys(r).sort().map((k) => [k, r[k]]))).sort();

export async function migrateSqliteToMongo(sqlitePath: string, target: Store, opts: MigrationOptions = {}): Promise<MigrationReport> {
  if (target.driver !== 'mongodb') throw new Error('Target store must be MongoDB');
  const src = new DatabaseSync(sqlitePath, { readOnly: true });
  const batchSize = opts.batchSize ?? 500;
  const report: MigrationReport = { tables: [], platformRolesCleared: 0, ok: true };
  try {
    for (const table of TABLES) {
      const existing = await target.debugFind(table);
      if (existing.length > 0) throw new Error(`Target collection "${table}" is not empty (${existing.length} documents); refusing to overwrite`);
    }
    for (const table of TABLES) {
      const order = table === 'request_log' ? 'ORDER BY id' : '';
      let rows = (src.prepare(`SELECT * FROM ${table} ${order}`).all() as Row[]).map((r) => normalise(table, r));
      if (table === 'users' && !opts.keepPlatformRoles) {
        rows = rows.map((u) => {
          if (u.platform_role) report.platformRolesCleared++;
          return { ...u, platform_role: null };
        });
      }
      if (!opts.dryRun) {
        for (let i = 0; i < rows.length; i += batchSize) await target.bulkInsertRaw(table, rows.slice(i, i + batchSize));
      }
      let verified = opts.dryRun ?? false;
      let copied = 0;
      if (!opts.dryRun) {
        const after = await target.debugFind(table);
        copied = after.length;
        const a = canonical(rows);
        const b = canonical(after.map((r) => normalise(table, r)));
        verified = a.length === b.length && a.every((x, i) => x === b[i]);
      }
      report.tables.push({ table, source: rows.length, copied, verified });
      if (!verified) report.ok = false;
    }
  } finally {
    src.close();
  }
  return report;
}
