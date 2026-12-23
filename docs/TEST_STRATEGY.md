# Test Strategy

## Current automated tests (run with `npm test` at the repo root)

| Layer | Tool | Location | What it covers |
|---|---|---|---|
| Unit | `node:test` | `packages/permissions/test/` | Role→permission mapping invariants (edit ≠ deploy, no role → no access) |
| API integration | `node:test` + Supertest, real in-memory SQLite, real middleware | `services/api/test/` | Auth/sessions/CSRF/origin/rate limit; tenant isolation; RBAC; projects; invitations; idempotency; audit; admin tracing; OpenAPI; security headers |
| Contract | OpenAPI generated from route registry | `admin.test.ts` | Implemented routes carry auth/permission/audit metadata; unimplemented domains absent |
| Type safety | `tsc --noEmit` | all workspaces | |
| Build | `vite build` | `apps/web` | |

No test doubles are used for the database or HTTP stack.

## Rules
- Every new protected route gets a cross-tenant negative test (pattern in `tenancy.test.ts`).
- Negative paths are tested as carefully as success paths.
- Test results are only reported from actual runs.

## Not yet in place (planned)
Playwright end-to-end journeys (the 30 journeys in the directive §23 — journeys 1–3 are covered at API level only), axe accessibility checks, visual regression, load (k6/autocannon), resilience, backup-restore, mobile platform tests, runtime conformance tests, CI pipeline (no CI configured; GitHub push not authorized).
