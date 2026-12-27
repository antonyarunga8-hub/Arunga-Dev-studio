# SQLite → MongoDB migration (owner decision: Option C, 2026-12-23)

Status: data layer **IMPLEMENTED**. SQLite suite **VERIFIED** (52 passed, 3 MongoDB-only tests skipped, 2026-12-27). MongoDB suite: pending a reachable MongoDB server (see "Verification").

## Design

All database access now goes through one async interface, `Store` (`services/api/src/store/types.ts`). There are two implementations:

| Driver | File | Used for |
|---|---|---|
| `sqlite` (default) | `src/store/sqlite.ts` | Local development and the default test run. Same migration-managed schema as before; the existing local database file is reused unchanged |
| `mongodb` | `src/store/mongo.ts` | Hosted environments (Atlas M0). Selected with `DATABASE_DRIVER=mongodb`, `MONGODB_URI`, `MONGODB_DB_NAME` (default `arunga_dev_studio`) |

API contracts, status codes, the error envelope, RBAC and tenant-isolation rules are unchanged. The route handlers are the same code for both drivers; only the store differs.

## Table → collection mapping

Field names are kept identical (snake_case) so both stores return the same records. Tables with an `id` column store it as `_id` (a UUIDv7 string, time-ordered). Timestamps stay ISO-8601 strings, which sort the same way as in SQLite.

| SQLite table | Collection | Key | Unique indexes (mirror SQLite constraints) | Other indexes | Validated enums |
|---|---|---|---|---|---|
| users | users | `_id` | `email` | — | status, platform_role |
| sessions | sessions | `_id` | `token_hash` | `user_id` | — |
| organizations | organizations | `_id` | `slug` | — | status |
| org_members | org_members | (org_id, user_id) | `{org_id, user_id}` | `user_id` | role (5 org roles) |
| projects | projects | `_id` | `{org_id, slug}` | `{org_id, updated_at}` | status |
| project_members | project_members | (project_id, user_id) | `{project_id, user_id}` | `user_id` | role (6 project roles) |
| invitations | invitations | `_id` | `token_hash` | `{org_id, created_at}`, `{email, status}` | org_role, project_role, status |
| audit_events | audit_events | `_id` | — | `{org_id, occurred_at}`, `occurred_at`, `request_id` | outcome |
| notifications | notifications | `_id` | — | `{user_id, created_at}` | — |
| request_log | request_log | ObjectId | — | `occurred_at`, `request_id` | — |
| idempotency_keys | idempotency_keys | (user_id, idem_key) | `{user_id, idem_key}` | — | — |
| schema_migrations | schema_migrations | version | — | — | — |

Every collection is created with a `$jsonSchema` validator (`validationLevel: strict`, `validationAction: error`): required fields, string or number types, and enum values. Unique-index violations surface as `DuplicateKeyError` and map to HTTP 409, as SQLite UNIQUE errors did.

### Joins, transactions and atomicity

| Operation | SQLite | MongoDB |
|---|---|---|
| Session lookup (session JOIN user) | one query | two point reads by unique index |
| Member lists, audit actor email, request-log user email | JOIN | `$in` lookup on users by `_id` |
| Create org + owner membership; create project + owner | transaction | multi-document transaction (M0 is a 3-node replica set) |
| Change or remove a member (expected role + last-owner rule; org removal also drops project memberships) | transaction | transaction; when an owner is lost it also increments `_lock` on the organization or project, so concurrent changes conflict and retry. `_lock` is internal and never returned |
| Accept invitation (only while pending and unexpired; no role changes for existing members) | conditional `UPDATE`, then `INSERT OR IGNORE`, in a transaction | conditional update, then `upsert` with `$setOnInsert`, in a transaction |
| Change password + revoke other sessions | transaction | transaction |
| Optimistic concurrency (`version`) | `UPDATE … WHERE version = ?` | `updateOne({_id, version})` + `$inc` |
| Idempotency replay record | `INSERT OR IGNORE` | insert, ignore duplicate key |

## Data migration tool

`node scripts/migrate-sqlite-to-mongo.ts <sqlite-file> [--dry-run] [--resume] [--keep-platform-roles]` reads `MONGODB_URI` and `MONGODB_DB_NAME` from the environment and never prints them. It:

- opens the SQLite file **read-only** (the file's checksum is verified unchanged in tests);
- checks every table before the first write, and refuses a database that already has documents (no overwrite);
- with `--dry-run`, stops after those checks and writes nothing, not even empty collections. It reports what would be copied, not a verified copy;
- with `--resume`, finishes an interrupted run using the same file and options. It adds only missing documents, and refuses if any document already present differs from the source;
- never deletes or overwrites anything in the target;
- copies all 11 tables in batches, then verifies each one by row count and a full content comparison;
- **clears platform roles by default**, because production grants them only through the audited `grant-role` script.

**The local development database will not be imported into production.** It holds only local test accounts, and one of those has a password that was once published in the README's git history. Nothing has been discarded: the file stays on disk, untouched, and the tool can import any real data later.

## Verification

| Check | Result |
|---|---|
| Type-check | clean |
| API suite on SQLite (`npm test -w @arunga/api`) | 52 passed, 3 skipped (MongoDB-only tests), 2026-12-27 |
| API suite on MongoDB (`TEST_DB_DRIVER=mongodb`) | pending: the local in-memory replica set needs a 600 MB server download, which was too slow on this connection. Will run against a dedicated `arunga_dev_studio_test` database with its own user on the Atlas cluster |
| Migration rules: dry run, refusal, resume (`test/migration-safety.test.ts`) | passed with an in-memory SQLite stand-in as the target; pending on MongoDB |
| Migration test (`test/migration.test.ts`) | pending (MongoDB-only) |

To run the MongoDB suite locally, set `TEST_DB_DRIVER=mongodb` and either let `mongodb-memory-server` download MongoDB, or point `TEST_MONGODB_URI` at a server. The test database name must end in `_test`, and it is emptied before each test.

## Atlas M0 (Free) limitations

Source: MongoDB docs, "Atlas Free Cluster Limits", read 2026-12-23. **This is a free starter tier, not high-availability production infrastructure.**

| Area | Limit |
|---|---|
| Storage | 0.5 GB (data + indexes), not expandable |
| Throughput | 100 operations/second, then throttled/queued |
| Connections | 500 max |
| Data transfer | 10 GB in + 10 GB out per rolling 7 days, then throttled |
| Backups | No standard cloud backups (private-preview snapshots only). Use `mongodump` for exports |
| Inactivity | Paused automatically after **30 days with zero connections**; may be deactivated when idle per the Terms of Service |
| Version | MongoDB 8.0, upgraded by Atlas; not selectable |
| Topology | 3-node replica set; one free cluster per project |
| Not available | Private endpoints, network peering, server-side JavaScript, auditing, Performance Advisor, log download |

Consequences for this app:
- `request_log` and `audit_events` grow without bound. Retention or TTL indexes are needed before 0.5 GB becomes a problem; this is tracked in the threat model.
- No backups: take regular `mongodump` exports until a paid tier is approved.
