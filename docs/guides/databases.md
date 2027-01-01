# Databases

The API supports two databases behind one interface. Routes, rules and responses are the same for both.

| | SQLite | MongoDB |
|---|---|---|
| Use | Default, for local development and tests | Intended for hosting |
| Setup | None; the file is created on first start | A replica set is required, because changes use transactions. Atlas clusters are replica sets |
| Checked | Full API suite | Full API suite on a local MongoDB 7.0.24. The current code has not had a full run on Atlas |

## Use MongoDB

Set these in `.env`. All of them are required:

```ini
NODE_ENV=development
DATABASE_DRIVER=mongodb
MONGODB_URI=<your connection string>
MONGODB_DB_NAME=<your database name>
```

`MONGODB_URI` contains a password. Keep it in `.env` or the host's secret settings, and never commit it.

- Give the database user `readWrite` on this one database only.
- On Atlas, allow only the IP addresses that need access.
- Production refuses connection strings without TLS, or with certificate checks turned off.
- The first start creates the collections, validation rules and indexes.
- A release that changes validation rules must be started once with a temporary user that also has `dbAdmin`.

## Move data from SQLite to MongoDB

The tool opens the SQLite file read-only, and never deletes or overwrites anything in the target. Before you begin, stop the API so the file does not change, and keep a copy of it.

Run these from `services/api`, with `MONGODB_URI` and `MONGODB_DB_NAME` set in `.env`.

**1. Dry run.** It checks the source and target and writes nothing:

```powershell
node --env-file=../../.env scripts/migrate-sqlite-to-mongo.ts <sqlite-file> --dry-run
```

**2. Read the result.** The tool refuses:

- a target that already contains documents
- records that refer to missing records
- options it does not know

It also warns about problems such as a project without an owner.

**3. Migrate.** `--target` must match `MONGODB_DB_NAME`, to confirm where the data goes:

```powershell
node --env-file=../../.env scripts/migrate-sqlite-to-mongo.ts <sqlite-file> --target=<database>
```

**4. If it was interrupted,** run the same command with `--resume`, using the same file and options. It adds only missing documents, and stops if any existing one differs from the source.

After copying, the tool compares every table with the source and writes a manifest with counts and checksums.

By default, sessions, request logs and idempotency records are left out, so everyone signs in again. Platform roles are cleared too; grant them again with `grant-role`. `--include-transient` and `--keep-platform-roles` change this.

No real data has been migrated with this tool yet. It has been tested with generated data. The design, limits and test history are in [SQLite → MongoDB migration](../MONGODB_MIGRATION.md).

## Backups

The app does not make backups, and restoring one has not been tested. For SQLite, stop the API and copy the database file together with any `-wal` and `-shm` files. For MongoDB, use `mongodump`; the free Atlas tier has no standard backups.
