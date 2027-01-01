# SQLite → MongoDB migration (owner decision: Option C, 2026-12-23)

Status: data layer **IMPLEMENTED**. API suite passes on SQLite (80 passed, 4 MongoDB-only tests skipped), 2026-12-30. On MongoDB Atlas all 55 tests of commit `e84bd26` passed in one run on 2026-12-29. **The Phase 1C changes passed on MongoDB file by file** on 2026-12-30: all 11 test files, 3 of them after a rerun. That is not equivalent to one uninterrupted full run, which has not been done for Phase 1C (see "Phase 1C on MongoDB, file by file"). No real data has been migrated, and this is not a statement of deployment readiness (see "Verification").

## Design

All database access now goes through one async interface, `Store` (`services/api/src/store/types.ts`). There are two implementations:

| Driver | File | Used for |
|---|---|---|
| `sqlite` (default) | `src/store/sqlite.ts` | Local development and the default test run. Same migration-managed schema as before; the existing local database file is reused unchanged |
| `mongodb` | `src/store/mongo.ts` | Hosted environments (Atlas M0). Selected with `DATABASE_DRIVER=mongodb`, `MONGODB_URI`, `MONGODB_DB_NAME`; there is no default name, and `NODE_ENV` must be set explicitly |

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

Every collection is created with a `$jsonSchema` validator (`validationLevel: strict`, `validationAction: error`): required fields, string or number types, and enum values. `MONGO_SCHEMA_VERSION` is recorded in `schema_migrations`. When a release raises it, the next start updates the validators of existing collections; changes must be additive so the previous release still runs. Updating validators needs the `dbAdmin` role, which the app's own user does not have: start such a release once with a separate, temporary user, then remove that user. Startup changes nothing when the rules already match. Unique-index violations surface as `DuplicateKeyError` and map to HTTP 409, as SQLite UNIQUE errors did.

### Joins, transactions and atomicity

| Operation | SQLite | MongoDB |
|---|---|---|
| Session lookup (session JOIN user) | one query | two point reads by unique index |
| Member lists, audit actor email, request-log user email | JOIN | `$in` lookup on users by `_id` |
| Create org + owner membership; create project + owner | transaction | multi-document transaction (M0 is a 3-node replica set) |
| Change or remove a member (expected role + last-owner rule; org removal also drops project memberships, revokes invitations, and refuses or transfers projects only that person owned) | transaction | transaction; when an owner is lost it also increments `_lock` on the organization or project, so concurrent changes conflict and retry. `_lock` is internal and never returned |
| Add to a project, create a project, or send an invitation (only while the person is in the organization) | check and write in a transaction | transaction that also increments `_lock` on the membership, so a concurrent removal conflicts |
| Audit events and notifications | same transaction as the change | same transaction as the change |
| Every change that depends on a role (`Effects.by`: the caller is active and still has the roles that allowed it) | checked first in the same transaction | the same, incrementing `_lock` on the account and memberships it checks, so a concurrent suspension, removal or role change conflicts |
| Accept invitation (only while pending and unexpired; no role changes for existing members) | conditional `UPDATE`, then `INSERT OR IGNORE`, in a transaction | conditional update, then `upsert` with `$setOnInsert`, in a transaction |
| Change password + revoke other sessions | transaction | transaction |
| Optimistic concurrency (`version`) | `UPDATE … WHERE version = ?` | `updateOne({_id, version})` + `$inc` |
| Idempotency key | claimed by insert before the work, then completed in the transaction of the change, or released | same; the unique index decides between concurrent claims |

## Data migration tool

`node scripts/migrate-sqlite-to-mongo.ts <sqlite-file> (--dry-run | --target=<database>) [--resume] [--include-transient] [--keep-platform-roles]` reads `MONGODB_URI` and `MONGODB_DB_NAME` from the environment and never prints the connection string. It:

- needs `--target` for a real run, equal to `MONGODB_DB_NAME`, to confirm which database is written to;
- opens the SQLite file **read-only** (the file's checksum is verified unchanged in tests), reads all tables from one snapshot, and reports failure if the file is written to during the run;
- refuses a source whose records refer to missing records, and warns about organizations or projects without an owner, project memberships of people outside the organization, and pending invitations from people who have left;
- checks every table before the first write, and refuses a database that already has documents (no overwrite);
- with `--dry-run`, stops after those checks and writes nothing, not even empty collections. It reports what would be copied, not a verified copy;
- with `--resume`, finishes an interrupted run using the same file and options. It adds only missing documents, and refuses if any document already present differs from the source;
- never deletes or overwrites anything in the target;
- copies 8 tables. `sessions`, `request_log` and `idempotency_keys` are left out unless `--include-transient` is given, so people sign in again;
- works in batches, then verifies each copied table by row count and a full content comparison;
- writes `migration-manifest-<time>.json` after a real run: counts, a SHA-256 of each table's content, warnings and options, without connection details or personal data (Git ignores it);
- **clears platform roles by default**, because production grants them only through the audited `grant-role` script.

**The local development database will not be imported into production.** It holds only local test accounts, whose passwords must not be considered secret. Nothing has been discarded: the file stays on disk, untouched, and the tool can import any real data later.

## Verification

| Check | Result |
|---|---|
| Type-check | clean |
| API suite on SQLite (`npm test -w @arunga/api`) | 108 passed, 0 failed, 4 skipped (MongoDB-only tests), 2027-01-01, including the fixes from the pull request review |
| Phase 1C changes on MongoDB | passed **file by file**, 2026-12-30: all 11 files, 3 of them after a rerun (see below). An uninterrupted full run followed (see below). The 55-test run in the next row is for the code before Phase 1C |
| API suite on MongoDB (`npm run test:mongodb -w @arunga/api`) | 55 passed, 0 failed, 0 skipped, in one 25.6-minute run on 2026-12-29 (code committed as `e84bd26`). Atlas M0, MongoDB 8.0, database `arunga_dev_studio_test`; the database was empty afterwards |
| Uninterrupted full run including Phase 1C | 84 passed, 0 failed, 0 skipped, in one 34-minute run on 2026-12-30 (commit `7f7ba77`, driver 6.22.0) |
| Driver 7.10.1 and request-log limits (after `7f7ba77`) | 88 passed, 0 failed, 0 skipped, in one uninterrupted 33-minute run on 2026-12-30 |
| Idempotency and session fixes (after `3760b0e`) | 94 passed, 0 failed, 0 skipped, in one complete 37-minute run on 2026-12-31, during which the test computer slept for 7 seconds. A run the day before was cut off when the test computer slept (83 passed; the other 11 lost their connection) |
| Invitation, suspension and startup fixes (`db9064f`) | All 98 tests passed on MongoDB, but not in one run. The full run on 2026-12-31 failed: 78 passed and 20 failed on an unstable connection (17 could not connect, 1 timed out, 1 failed right after it, and 1 was a request-log test that waited too briefly). After that test was fixed, all 20 passed on a stable connection, 2027-01-01. The app code was the same in both |
| Role recheck in every change (after `08a0b3e`) | 102 passed, 0 failed, 0 skipped, in one complete 6-minute run of commit `cadc5bf` on a local MongoDB 7.0.24 replica set with one member, 2027-01-01. On Atlas, 38 related tests passed; the full suite has not been run there since this fix |
| Pull request review fixes (after `975e7b4`) | 112 of 112 passed in one run on a local MongoDB 7.0.24, 2027-01-01 (4.5 minutes). Not run on Atlas |
| Migration rules: dry run, refusal, resume (`test/migration-safety.test.ts`) | passed on MongoDB in the same run; also passes with an in-memory SQLite stand-in as the target |
| Migration test (`test/migration.test.ts`, MongoDB-only) | passed on MongoDB in the same run, using generated test data |

The test user has only `readWrite` on `arunga_dev_studio_test`, restricted to the one cluster. Before the run, reads of `arunga_dev_studio` and of the system databases were confirmed to be refused.

Earlier attempts did not finish cleanly, although no test failed on an assertion:

- **Lost connection (2026-12-27):** 8 tests failed on connection errors and the run then hung. The most likely cause is that the developer's public IP address changed and was no longer on the Atlas access list. The hang is fixed in `e84bd26`.
- **Low memory (2026-12-29):** the test computer ran out of memory as the last file loaded, so its 7 tests did not run.
- **Unexplained error (2026-12-29):** in the rerun of those 7 tests, one failed because a sign-up returned a 500 while memory was critically low. The cause was not recorded. The test passed when rerun and in the full run. Tests now print the cause of any unexpected 500.

- **Lost connection (2026-12-29, Phase 1C):** 76 of 89 results were failures. (The runner also counts each file's cleanup step.) All but one came from the unreliable internet connection of the test computer. The other was a refused `collMod`. The most likely trigger was the test setup: a request-log entry saved late recreated its collection without rules just after the database was emptied. The helper now waits for those writes. Looking into it also showed a real fault: a repeated or simultaneous first start used `collMod`, which the least-privilege user may not run. That is fixed and covered by `test/mongo-startup.test.ts`, which needs no server.

### Phase 1C on MongoDB, file by file (2026-12-30, UTC)

**This is not equivalent to one uninterrupted full-suite run.** Each file ran in its own process after a connection check, with pauses between files, and three files needed a rerun. No full run of the Phase 1C code has succeeded on MongoDB.

First pass:

| File | Start | End | Duration | Passed | Failed | Skipped | Failure |
|---|---|---|---|---|---|---|---|
| `store.test.ts` | 04:10:13 | 04:12:13 | 120 s | 4 | 1 | 0 | App defect (error message), fixed |
| `stabilisation.test.ts` | 04:12:45 | 04:20:58 | 493 s | 17 | 1 | 0 | Test fault, corrected |
| `migration.test.ts` | 04:21:33 | 04:22:46 | 73 s | 2 | 0 | 0 | — |
| `migration-safety.test.ts` | 04:23:19 | 04:31:47 | 508 s | 11 | 0 | 0 | — |
| `concurrency.test.ts` | 04:46:00 | 04:52:29 | 389 s | 8 | 0 | 0 | — |
| `admin.test.ts` | 04:53:07 | 04:56:02 | 175 s | 6 | 0 | 0 | — |
| `auth.test.ts` | 04:56:35 | 05:00:45 | 249 s | 12 | 0 | 0 | — |
| `hardening.test.ts` | 05:01:45 | 05:03:11 | 86 s | 4 | 0 | 0 | — |
| `mongo-startup.test.ts` | 05:04:35 | 05:04:42 | 7 s | 3 | 0 | 0 | — |
| `projects.test.ts` | 05:06:12 | 05:11:12 | 299 s | 7 | 0 | 0 | — |
| `tenancy.test.ts` | 05:11:45 | 05:17:46 | 360 s | 6 | 1 | 0 | Infrastructure: connection timeout; retry cut off by computer standby |

Rerun of the three files with a failure, after the corrections below:

| File | Start | End | Duration | Passed | Failed | Skipped |
|---|---|---|---|---|---|---|
| `stabilisation.test.ts` | 07:50:30 | 07:58:42 | 492 s | 18 | 0 | 0 |
| `tenancy.test.ts` | 07:59:13 | 08:02:39 | 206 s | 7 | 0 | 0 |
| `store.test.ts` | 08:03:10 | 08:04:30 | 80 s | 5 | 0 | 0 |

First pass: 80 of 83 tests passed. After the rerun, each of the 83 has passed. Three of them, in `mongo-startup.test.ts`, use a stand-in and no server; a fourth was added there afterwards and passes. The eight files that passed first time ran before the correction to `mongo.ts`, which only changes how a refused `collMod` is reported.

- **`store.test.ts`, app defect:** when the database user may not update validation rules, the app should name the role it needs. It recognised only MongoDB's refusal code (13), not the one Atlas shared clusters use (8000), so it showed the raw error. It did refuse to start, and recorded no version. Fixed; the offline test failed before the fix and passes now.
- **`stabilisation.test.ts`, test fault:** "no change is saved without its audit entry" used `collMod` to make audit writes fail, which the test user may not run, so it stopped before checking anything. It now recreates the collection instead, and the rerun verified the guarantee on MongoDB.
- **`tenancy.test.ts`, infrastructure:** a sign-up returned 503 after a connection timeout, so the test of access across organizations stopped before its checks. It passed in the rerun.
- **Interrupted rerun:** a first rerun started at 05:33:47. The computer went into standby at 05:34 and cut the network, so `tenancy.test.ts` was stopped without a usable result (ended 06:24:37) and the other two did not start.

Not verified: migrating real data, behaviour under production load, and restoring from a backup.

To run it without a network connection, leave `TEST_MONGODB_URI` unset and set `TEST_DB_DRIVER=mongodb`, `MONGOMS_RUNTIME_DOWNLOAD=false` and `MONGOMS_SYSTEM_BINARY` (the path of a `mongod` program, 7.0 or later). This does not test Atlas permissions or network delays.

To run the MongoDB suite, put the settings below in `.env.test` in the repository root (never commit it) and run `npm run test:mongodb -w @arunga/api`. Set `TEST_DB_DRIVER=mongodb`, then either point `TEST_MONGODB_URI` at a server or leave it unset to let `mongodb-memory-server` download MongoDB (about 600 MB). The test database name must end in `_test`, and it is emptied before each test. For Atlas, the computer's current IP address must be on the access list. Each test is limited to 3 minutes.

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
- The server deletes requests after 30 days (sooner above 100,000 rows), idempotency records after 48 hours and audit events after 1 year. It does this at start and every hour, only while running. Notifications, sessions and invitations are not deleted yet.
- No backups: take regular `mongodump` exports until a paid tier is approved.
