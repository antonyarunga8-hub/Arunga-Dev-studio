# Implementation Status

As of 2027-01-01. Detailed per-requirement status: `REQUIREMENTS_TRACEABILITY.md`.

| Phase | Status | Summary |
|---|---|---|
| 0 Discovery & architecture | IMPLEMENTED | Audit, ADR-0001…0005, threat model, cost register, schema, OpenAPI, traceability |
| 1 Platform foundation | VERIFIED locally | Auth, sessions, CSRF, RBAC, tenant isolation, orgs, invitations, projects, members, audit, notifications, settings, admin console, health. Phase 1C stabilisation (2026-12-29) fixed the defects listed in SECURITY_THREAT_MODEL.md. Tests: 108 API tests pass on SQLite and 4 MongoDB-only tests are skipped; 5 permissions and 4 web client tests pass. The full MongoDB suite passed in one complete run on 2026-12-31 (94 of 94, driver 7.10.1, commit `313728e`); with the later invitation, suspension and startup fixes, all 98 tests had passed on MongoDB across two runs, not in one; with the role recheck added after that, 102 of 102 passed in one run on a local MongoDB 7.0.24, and 38 related tests on Atlas (commit `cadc5bf`, 2027-01-01; see MONGODB_MIGRATION.md); with the pull request review fixes, 112 of 112 passed in one run on the local MongoDB (2027-01-01), not run on Atlas; browser walkthrough done; post-commit security review fixed 3 issues (see SECURITY_THREAT_MODEL.md). Gaps: email delivery (blocked), MFA/passkeys/OAuth, account deletion, backups, CI, Playwright/a11y automation |
| 2 Browser IDE | NOT_STARTED | |
| 3 AI & Master Prompt | NOT_STARTED | Blocked on provider accounts + data-usage approval |
| 4 Execution & preview | BLOCKED | No container runtime; hosted workers need approval |
| 5 GitHub & quality | BLOCKED | GitHub App registration + push access |
| 6 Collaboration | NOT_STARTED | |
| 7 Developer network | NOT_STARTED | |
| 8 Desktop & mobile | BLOCKED | Rust toolchain; Expo/Apple/Google accounts |
| 9 Billing & connectors | NOT_STARTED | Payments remain disabled |
| 10 Production hardening | NOT_STARTED | |

Verification level: **local only**. The work up to Phase 1D and the pull request review was merged into `main` on 2027-01-01 (pull request 1, `464570c`). The full suite has not been run on Atlas with this code. Nothing is CI-verified, staged or deployed.

## Documentation package (§34)
Present: README, the [guides](guides/README.md), [VISUAL_OVERVIEW](VISUAL_OVERVIEW.md), MONGODB_MIGRATION, REQUIREMENTS_IMPLEMENTATION_MATRIX, PHASE_2_PLAN, DEPLOYMENT_AND_INFRASTRUCTURE, SYSTEM_ARCHITECTURE, DATABASE_SCHEMA, API_SPECIFICATION, TEST_STRATEGY, IMPLEMENTATION_AUDIT, REQUIREMENTS_TRACEABILITY, IMPLEMENTATION_STATUS, SECURITY_THREAT_MODEL, COST_AND_DEPENDENCY_REGISTER, SECURITY.md, CONTRIBUTING.md, `.env.example`, ADRs.
Not yet written (they will describe real implementations as each phase lands, rather than imaginary systems now): PRODUCT_REQUIREMENTS, TECHNOLOGY_AND_LANGUAGE_MATRIX, COLLABORATION_AND_PARTNER_NETWORK, AI_AGENTS_AND_MASTER_PROMPT, SECURITY_AND_TRUST, PROJECT_LIFECYCLE_AND_TEMPLATES, ADMIN_AND_OBSERVABILITY, BILLING_AND_COST_GOVERNANCE, UX_AND_PLATFORM_EXPERIENCE, GITHUB_INTEGRATION, EXECUTION_RUNTIME_SECURITY, CONNECTORS_CATALOG, PRIVACY_AND_DATA_GOVERNANCE, SUPPORT_AND_INCIDENT_RESPONSE, ROADMAP_AND_ACCEPTANCE. Their requirements are preserved in the blueprint PDF and the traceability register.
