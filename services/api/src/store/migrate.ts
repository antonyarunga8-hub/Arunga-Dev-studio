// One-way copy of a SQLite database into an empty MongoDB database.
// - The SQLite file is opened read-only and never modified.
// - Everything is checked before the first write. A dry run stops there, so it
//   creates nothing in the target, not even collections.
// - Refuses to write into a MongoDB database that already holds data. The one
//   exception is `resume`, which finishes an interrupted run: every document
//   already present must be an exact copy of a source row.
// - Never deletes or overwrites anything in the target.
// - Verifies every table afterwards (row counts and a full content comparison).
// - Platform roles are cleared by default: production grants them with the
//   audited grant-role script, and local accounts may have known passwords.
import { DatabaseSync } from 'node:sqlite';
import { TABLES } from './types.ts';
import type { Row, Store, TableName } from './types.ts';

export interface MigrationReport {
  dryRun: boolean;
  /** `verified` is null for a dry run: nothing was copied, so nothing was compared. */
  tables: { table: TableName; source: number; alreadyPresent: number; copied: number; verified: boolean | null }[];
  platformRolesCleared: number;
  /** Real run: every table verified. Dry run: the checks passed and a real run may start. */
  ok: boolean;
}

export interface MigrationOptions {
  keepPlatformRoles?: boolean;
  dryRun?: boolean;
  /** Finish an interrupted run of the same source with the same options. */
  resume?: boolean;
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

const fingerprint = (r: Row) => JSON.stringify(Object.keys(r).sort().map((k) => [k, r[k]]));

/**
 * Compares rows as multisets (request_log may hold identical rows): source rows
 * missing from the target, and how many target rows match no source row.
 */
function compare(table: TableName, source: Row[], target: Row[]): { missing: Row[]; unexpected: number } {
  const present = new Map<string, number>();
  for (const r of target) {
    const f = fingerprint(normalise(table, r));
    present.set(f, (present.get(f) ?? 0) + 1);
  }
  const missing = source.filter((r) => {
    const f = fingerprint(r);
    const n = present.get(f) ?? 0;
    if (n > 0) present.set(f, n - 1);
    return n === 0;
  });
  return { missing, unexpected: [...present.values()].reduce((a, b) => a + b, 0) };
}

function readSource(path: string, keepPlatformRoles: boolean) {
  const src = new DatabaseSync(path, { readOnly: true });
  try {
    src.exec('BEGIN'); // one consistent snapshot across all tables
    let platformRolesCleared = 0;
    const tables = TABLES.map((table) => {
      const order = table === 'request_log' ? 'ORDER BY id' : '';
      const rows = (src.prepare(`SELECT * FROM ${table} ${order}`).all() as Row[]).map((r) => normalise(table, r));
      if (table === 'users' && !keepPlatformRoles) {
        for (const u of rows) {
          if (u.platform_role) platformRolesCleared++;
          u.platform_role = null;
        }
      }
      return { table, rows };
    });
    return { tables, platformRolesCleared };
  } finally {
    src.close();
  }
}

export async function migrateSqliteToMongo(sqlitePath: string, target: Store, opts: MigrationOptions = {}): Promise<MigrationReport> {
  if (target.driver !== 'mongodb') throw new Error('Target store must be MongoDB');
  const dryRun = opts.dryRun ?? false;
  const batchSize = opts.batchSize ?? 500;
  const source = readSource(sqlitePath, opts.keepPlatformRoles ?? false);

  // 1. Check every table before writing to any of them.
  const plan: { table: TableName; rows: Row[]; missing: Row[] }[] = [];
  for (const { table, rows } of source.tables) {
    const existing = await target.debugFind(table);
    if (existing.length > 0 && !opts.resume) {
      throw new Error(`Target collection "${table}" is not empty (${existing.length} documents); refusing to overwrite. To finish an interrupted migration, use --resume`);
    }
    const { missing, unexpected } = compare(table, rows, existing);
    if (unexpected > 0) {
      throw new Error(`Cannot resume: target collection "${table}" has ${unexpected} document(s) whose content does not match the source. Nothing was written`);
    }
    plan.push({ table, rows, missing });
  }

  const report: MigrationReport = {
    dryRun,
    tables: plan.map((p) => ({ table: p.table, source: p.rows.length, alreadyPresent: p.rows.length - p.missing.length, copied: 0, verified: null })),
    platformRolesCleared: source.platformRolesCleared,
    ok: true,
  };
  if (dryRun) return report;

  // 2. Copy what is missing, then compare each table in full.
  try {
    await target.init();
    for (const [i, { table, rows, missing }] of plan.entries()) {
      for (let at = 0; at < missing.length; at += batchSize) await target.bulkInsertRaw(table, missing.slice(at, at + batchSize));
      const after = compare(table, rows, await target.debugFind(table));
      const entry = report.tables[i];
      entry.copied = missing.length;
      entry.verified = after.missing.length === 0 && after.unexpected === 0;
      if (!entry.verified) report.ok = false;
    }
  } catch (err) {
    throw new Error(
      `${err instanceof Error ? err.message : String(err)}\nThe copy is incomplete. Nothing was deleted; fix the cause and run the same command again with --resume.`,
      { cause: err },
    );
  }
  return report;
}
