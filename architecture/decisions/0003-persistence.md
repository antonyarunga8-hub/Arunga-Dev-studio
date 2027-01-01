# ADR-0003: Data-access layer on built-in SQLite for local and test; production database pending

- Status: Accepted for local/test. Production choice: PROPOSED — requires owner approval.
- Date: 2026-12-23
- Update 2026-12-29: the owner chose MongoDB in a separate Atlas project (2026-12-23). Both databases are used through the `Store` interface; see `docs/MONGODB_MIGRATION.md`. No production database is in use yet.

## Context
The blueprint suggests MongoDB/Mongoose "where suitable". The only MongoDB available is ArungaStudio's Atlas M0, which must not be shared or disrupted. Creating a new Atlas project, or any hosted database, is an external-account/cost decision. Docker is not installed, so a local MongoDB/Postgres container is unavailable.

## Decision
- All persistence goes through `services/api/src/db/` (migrations + repositories). No route handler writes SQL directly to unrelated tables.
- Local development and automated tests use Node's built-in `node:sqlite` (real, durable, transactional — not a mock).
- Schema changes are numbered, forward-only migrations recorded in `schema_migrations`. No destructive migration without approval and a tested recovery plan.

## Alternatives for production (owner decides)
1. PostgreSQL (managed: Neon/Supabase/Render free tiers exist; relational fit for RBAC, tenancy, billing ledger).
2. MongoDB Atlas — a **separate** project/cluster from ArungaStudio.
3. SQLite on a persistent volume (single-instance only; Render Free has ephemeral disk, so unsuitable there).

## Consequences
Single-writer database locally. Multi-instance deployment requires a production database and a shared rate-limit/session store.

## Security
Database file is git-ignored. Encryption at rest depends on the production provider.

## Cost / Approval
Local: none. Production: requires approval (see COST_AND_DEPENDENCY_REGISTER.md).
