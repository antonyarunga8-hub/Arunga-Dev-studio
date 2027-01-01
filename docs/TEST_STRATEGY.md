# Test Strategy

## Current automated tests (run with `npm test` at the repo root)

| Layer | Tool | Location | What it covers |
|---|---|---|---|
| Unit | `node:test` | `packages/permissions/test/` | Role→permission mapping invariants (edit ≠ deploy, no role → no access) |
| API integration | `node:test` + Supertest, real in-memory SQLite, real middleware | `services/api/test/` | Auth/sessions/CSRF/origin/rate limit; tenant isolation; RBAC; projects; invitations; idempotency; audit; admin tracing; OpenAPI; security headers |
| Stabilisation | as above, plus a child process for the crash test | `stabilisation.test.ts` | One test per server defect found in the Phase 1B audit: overlapping requests, outages, retention, support access, account suspension |
| Review findings | `node:test` | `review.test.ts` | One test per server defect found in the pull request review, for both databases |
| Migration | `node:test` | `migration-safety.test.ts`, `migration.test.ts` | Dry run, refusal, resume, batches, source checks, command-line confirmation; the full copy needs MongoDB |
| Web client logic | `node:test` | `apps/web/test/` | Address matching, lost-session detection |
| Contract | OpenAPI generated from route registry | `admin.test.ts` | Implemented routes carry auth/permission/audit metadata; unimplemented domains absent |
| Type safety | `tsc --noEmit` | all workspaces | |
| Build | `vite build` | `apps/web` | |

The API suite also runs on MongoDB (`npm run test:mongodb -w @arunga/api`, about 25 minutes on Atlas; see MONGODB_MIGRATION.md).

Tests use the real database and HTTP stack. Concurrency and outage tests wrap the store to delay or fail chosen calls, and migration safety tests use in-memory SQLite in place of MongoDB unless the MongoDB suite is running. The web client's session test uses a stand-in for `fetch`.

## Rules
- Every new protected route gets a cross-tenant negative test (pattern in `tenancy.test.ts`).
- Negative paths are tested as carefully as success paths.
- Test results are only reported from actual runs.

## Not yet in place (planned)
Playwright end-to-end journeys (the 30 journeys in the directive §23 — journeys 1–3 are covered at API level only), axe accessibility checks, visual regression, load (k6/autocannon), resilience, backup-restore, mobile platform tests, runtime conformance tests, CI pipeline (no CI configured; GitHub push not authorized).
