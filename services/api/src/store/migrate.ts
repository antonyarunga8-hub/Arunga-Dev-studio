// One-way copy of a SQLite database into an empty MongoDB database.
// - The SQLite file is opened read-only and never modified. All tables are read
//   from one snapshot; a write to the file during the run fails the migration.
// - Everything is checked before the first write, including that references
//   between records are intact. A dry run stops there, so it creates nothing in
//   the target, not even collections.
// - Refuses to write into a MongoDB database that already holds data. The one
//   exception is `resume`, which finishes an interrupted run: every document
//   already present must be an exact copy of a source row.
// - Never deletes or overwrites anything in the target.
// - Verifies every table afterwards (row counts and a full content comparison)
//   and returns a checksum of each table's content for the manifest.
// - Works in batches, so memory use does not grow with the size of the tables
//   (except request_log, see compareLog).
// - Sessions, request logs and idempotency records are left out by default:
//   people sign in again, and the rest expires within weeks anyway.
// - Platform roles are cleared by default: production grants them with the
//   audited grant-role script, and local accounts may have known passwords.
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { KEYS, TABLES } from './types.ts';
import type { Row, Store, TableName } from './types.ts';

/** Short-lived records, copied only with `includeTransient`. */
export const TRANSIENT: readonly TableName[] = ['sessions', 'request_log', 'idempotency_keys'];

export interface TableReport {
  table: TableName;
  source: number;
  alreadyPresent: number;
  copied: number;
  /** null for a dry run: nothing was copied, so nothing was compared. */
  verified: boolean | null;
  /** SHA-256 over every source row, in order, as copied. */
  sha256: string;
}
export interface MigrationReport {
  dryRun: boolean;
  tables: TableReport[];
  /** Tables left out, with the number of rows not copied. */
  excluded: { table: TableName; source: number }[];
  /** Oddities in the source that do not stop the copy but need a decision. */
  warnings: string[];
  platformRolesCleared: number;
  /** Real run: every table verified. Dry run: the checks passed and a real run may start. */
  ok: boolean;
}

export interface MigrationOptions {
  keepPlatformRoles?: boolean;
  includeTransient?: boolean;
  dryRun?: boolean;
  /** Finish an interrupted run of the same source with the same options. */
  resume?: boolean;
  batchSize?: number;
}

const fingerprint = (r: Row) => JSON.stringify(Object.keys(r).sort().map((k) => [k, r[k]]));

class Source {
  private db: DatabaseSync;
  private keepPlatformRoles: boolean;
  private batchSize: number;
  private version: number;

  constructor(path: string, keepPlatformRoles: boolean, batchSize: number) {
    this.db = new DatabaseSync(path, { readOnly: true });
    this.keepPlatformRoles = keepPlatformRoles;
    this.batchSize = batchSize;
    this.version = this.dataVersion();
    this.db.exec('BEGIN'); // one consistent snapshot across all tables
  }
  /** Changes when another connection commits to the file. */
  private dataVersion() { return Number((this.db.prepare('PRAGMA data_version').get() as Row).data_version); }
  private number(sql: string) { return Number((this.db.prepare(sql).get() as Row).n); }

  count(table: TableName) { return this.number(`SELECT COUNT(*) AS n FROM ${table}`); }
  platformRoles() { return this.number('SELECT COUNT(*) AS n FROM users WHERE platform_role IS NOT NULL'); }

  /** The rows as they are stored in the target, in batches. */
  * batches(table: TableName): Generator<Row[]> {
    const page = this.db.prepare(`SELECT rowid AS _rowid, * FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`);
    for (let last = -1; ;) {
      const rows = page.all(last, this.batchSize) as Row[];
      if (!rows.length) return;
      last = Number(rows.at(-1)!._rowid);
      yield rows.map((r) => {
        const { _rowid, ...row } = r;
        if (table === 'request_log') delete row.id; // the rowid
        if (table === 'users' && !this.keepPlatformRoles) row.platform_role = null;
        return row;
      });
    }
  }

  checkReferences() {
    const broken = this.db.prepare('PRAGMA foreign_key_check').all() as Row[];
    if (!broken.length) return;
    const pairs = [...new Set(broken.map((b) => `${b.table} → ${b.parent}`))];
    throw new Error(`The source has ${broken.length} record(s) that refer to missing records (${pairs.join(', ')}). Nothing was written`);
  }

  warnings(): string[] {
    const checks: [string, string][] = [
      ['organization(s) without an owner', "SELECT COUNT(*) AS n FROM organizations o WHERE NOT EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = o.id AND m.role = 'owner')"],
      ['project(s) without an owner', "SELECT COUNT(*) AS n FROM projects p WHERE NOT EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = p.id AND m.role = 'owner')"],
      ['project membership(s) of people who are not in the organization; they regain that role if they rejoin', 'SELECT COUNT(*) AS n FROM project_members m JOIN projects p ON p.id = m.project_id WHERE NOT EXISTS (SELECT 1 FROM org_members o WHERE o.org_id = p.org_id AND o.user_id = m.user_id)'],
      ['pending invitation(s) sent by people who have left the organization', "SELECT COUNT(*) AS n FROM invitations i WHERE i.status = 'pending' AND NOT EXISTS (SELECT 1 FROM org_members o WHERE o.org_id = i.org_id AND o.user_id = i.invited_by)"],
    ];
    return checks.map(([what, sql]) => [this.number(sql), what] as const).filter(([n]) => n > 0).map(([n, what]) => `${n} ${what}`);
  }

  /** Ends the snapshot. True if the file was written to since it was opened. */
  changed() {
    this.db.exec('COMMIT');
    return this.dataVersion() !== this.version;
  }
  close() { this.db.close(); }
}

interface Comparison { source: number; missing: number; mismatched: number; unexpected: number; sha256: string }

/** Compares a table with the target in batches; `onMissing` receives the rows the target lacks. */
async function compare(source: Source, target: Store, table: TableName, onMissing?: (rows: Row[]) => Promise<void>): Promise<Comparison> {
  if (table === 'request_log') return compareLog(source, target, onMissing);
  const hash = createHash('sha256');
  const out = { source: 0, missing: 0, mismatched: 0 };
  const before = await target.rawCount(table);
  const keyOf = (r: Row) => JSON.stringify(KEYS[table].map((k) => r[k]));
  for (const rows of source.batches(table)) {
    // An empty target has nothing to look up.
    const present = new Map(before === 0 ? [] : (await target.rawByKeys(table, rows)).map((r) => [keyOf(r), fingerprint(r)]));
    const missing: Row[] = [];
    for (const row of rows) {
      const expected = fingerprint(row);
      hash.update(expected).update('\n');
      const found = present.get(keyOf(row));
      if (found === undefined) missing.push(row);
      else if (found !== expected) out.mismatched++;
    }
    out.source += rows.length;
    out.missing += missing.length;
    if (missing.length) await onMissing?.(missing);
  }
  return { ...out, unexpected: before - (out.source - out.missing), sha256: hash.digest('hex') };
}

/**
 * request_log has no key and may hold identical rows, so it is compared as a
 * multiset. This keeps a digest of every target row in memory.
 */
async function compareLog(source: Source, target: Store, onMissing?: (rows: Row[]) => Promise<void>): Promise<Comparison> {
  const digest = (f: string) => createHash('sha256').update(f).digest('base64');
  const present = new Map<string, number>();
  for (const r of await target.debugFind('request_log')) {
    const d = digest(fingerprint(r));
    present.set(d, (present.get(d) ?? 0) + 1);
  }
  const hash = createHash('sha256');
  const out = { source: 0, missing: 0 };
  for (const rows of source.batches('request_log')) {
    const missing = rows.filter((row) => {
      const f = fingerprint(row);
      hash.update(f).update('\n');
      const d = digest(f);
      const n = present.get(d) ?? 0;
      if (n > 0) present.set(d, n - 1);
      return n === 0;
    });
    out.source += rows.length;
    out.missing += missing.length;
    if (missing.length) await onMissing?.(missing);
  }
  return { ...out, mismatched: 0, unexpected: [...present.values()].reduce((a, b) => a + b, 0), sha256: hash.digest('hex') };
}

export async function migrateSqliteToMongo(sqlitePath: string, target: Store, opts: MigrationOptions = {}): Promise<MigrationReport> {
  if (target.driver !== 'mongodb') throw new Error('Target store must be MongoDB');
  const source = new Source(sqlitePath, opts.keepPlatformRoles ?? false, opts.batchSize ?? 500);
  try {
    return await migrate(source, target, opts);
  } finally {
    source.close();
  }
}

async function migrate(source: Source, target: Store, opts: MigrationOptions): Promise<MigrationReport> {
  const included = TABLES.filter((t) => opts.includeTransient || !TRANSIENT.includes(t));
  const excluded = TABLES.filter((t) => !included.includes(t));

  // 1. Check everything before writing anything.
  source.checkReferences();
  for (const table of TABLES) {
    const n = await target.rawCount(table);
    if (n > 0 && !opts.resume) {
      throw new Error(`Target collection "${table}" is not empty (${n} documents); refusing to overwrite. To finish an interrupted migration, use --resume`);
    }
    if (n > 0 && excluded.includes(table)) {
      throw new Error(`Cannot resume: target collection "${table}" has ${n} document(s), which this migration does not copy. The target may already be in use, or the first run used --include-transient. Nothing was written`);
    }
  }
  const report: MigrationReport = {
    dryRun: opts.dryRun ?? false,
    tables: [],
    excluded: excluded.map((table) => ({ table, source: source.count(table) })),
    warnings: source.warnings(),
    platformRolesCleared: opts.keepPlatformRoles ? 0 : source.platformRoles(),
    ok: true,
  };
  for (const table of included) {
    const c = await compare(source, target, table);
    if (c.unexpected > 0 || c.mismatched > 0) {
      throw new Error(`Cannot resume: target collection "${table}" has ${c.unexpected + c.mismatched} document(s) whose content does not match the source. Nothing was written`);
    }
    report.tables.push({ table, source: c.source, alreadyPresent: c.source - c.missing, copied: 0, verified: null, sha256: c.sha256 });
  }
  if (report.dryRun) return report;

  // 2. Copy what is missing, then compare every table in full.
  try {
    await target.init();
    for (const entry of report.tables) {
      await compare(source, target, entry.table, async (rows) => {
        await target.bulkInsertRaw(entry.table, rows);
        entry.copied += rows.length;
      });
    }
    for (const entry of report.tables) {
      const after = await compare(source, target, entry.table);
      entry.verified = after.missing === 0 && after.mismatched === 0 && after.unexpected === 0;
      if (!entry.verified) report.ok = false;
    }
  } catch (err) {
    throw new Error(
      `${err instanceof Error ? err.message : String(err)}\nThe copy is incomplete. Nothing was deleted; fix the cause and run the same command again with --resume.`,
      { cause: err },
    );
  }
  if (source.changed()) {
    report.ok = false;
    report.warnings.push('The SQLite file was changed during the migration, and those changes were not copied. Stop everything that writes to it and migrate into a new, empty database');
  }
  return report;
}
