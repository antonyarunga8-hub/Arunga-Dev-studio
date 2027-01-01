# Requirements Traceability Register

Last updated: 2026-12-23. Source: blueprint PDF §1–37 and the Master Build Directive.

Status values: `PROPOSED` · `NOT_STARTED` · `IN_PROGRESS` · `IMPLEMENTED` · `VERIFIED` · `BLOCKED` · `FAILED` · `DEPLOYED` · `DEFERRED_WITH_APPROVAL`.
`VERIFIED` here means **local automated tests and/or a recorded local browser check** — nothing is CI-verified or deployed (no CI, no hosting).

Evidence keys: `T:<file>` = automated test file under `services/api/test/` or `packages/permissions/test/`; `B1` = local browser walkthrough on 2026-12-23 (register → create org → create project → admin console); `TC` = `tsc --noEmit` clean; `BUILD` = `vite build` clean.

## Phase 0 — Discovery and architecture

| ID | Requirement | Surface | Pri | Status | Evidence / implementation | Blockers |
|---|---|---|---|---|---|---|
| R-000 | Inspect repository and infrastructure; record audit | Docs | P0 | VERIFIED | `docs/IMPLEMENTATION_AUDIT.md` | — |
| R-001 | Requirements traceability register | Docs | P0 | IMPLEMENTED | this file | — |
| R-002 | Architecture + ADRs | Docs | P0 | IMPLEMENTED | `docs/SYSTEM_ARCHITECTURE.md`, `architecture/decisions/0001–0005` | — |
| R-003 | Threat model | Docs | P0 | IMPLEMENTED | `docs/SECURITY_THREAT_MODEL.md` | — |
| R-004 | Data model contract | Docs/API | P0 | IMPLEMENTED (Phase 1 entities); PROPOSED (rest) | `docs/DATABASE_SCHEMA.md`, migration 1 | — |
| R-005 | OpenAPI contract, versioned routes | API | P0 | VERIFIED | Generated from route registry at `GET /api/v1/openapi.json`; snapshot `docs/openapi.json`; T:admin.test.ts | — |
| R-006 | AsyncAPI event contracts | API | P1 | NOT_STARTED | No real-time transport yet | Phase 6 |
| R-007 | Cost and dependency register | Docs | P0 | IMPLEMENTED | `docs/COST_AND_DEPENDENCY_REGISTER.md` | — |
| R-008 | Design tokens (brand §2.1) | UX | P0 | IMPLEMENTED | `packages/design-tokens/` used by web CSS | — |
| R-009 | Protect existing ArungaStudio | All | P0 | VERIFIED | Separate repo/app/DB; no ArungaStudio services touched (audit §3) | — |

## Phase 1 — Platform foundation

Data model for all rows below: migration 1 (`services/api/src/db/migrations.ts`). Permissions: `packages/permissions`.

| ID | Requirement | Frontend | Backend | Permission | Status | Evidence | Gaps |
|---|---|---|---|---|---|---|---|
| R-100 | Email/password registration | `pages/Auth.tsx` | `POST /auth/register` | public, rate-limited | VERIFIED | T:auth.test.ts, B1 | Email verification not implemented (no email provider) |
| R-101 | Secure password storage | — | scrypt, `lib/crypto.ts` | — | VERIFIED | T:auth.test.ts (hash format, never returned) | — |
| R-102 | Sign-in with generic failure + audit | Auth page | `POST /auth/login` | public, rate-limited | VERIFIED | T:auth.test.ts | Suspicious-login detection, login notifications: NOT_STARTED |
| R-103 | Secure server-side sessions, revocation | Settings › devices | sessions table, `DELETE /auth/sessions/:id`, logout | session | VERIFIED | T:auth.test.ts | — |
| R-104 | CSRF protection | `api.ts` sends token | `X-CSRF-Token` check in `lib/route.ts` | — | VERIFIED | T:auth.test.ts | — |
| R-105 | Origin allow-list | — | `originGuard` | — | VERIFIED | T:auth.test.ts | — |
| R-106 | Rate limiting | — | `rateLimiter` (in-memory) | — | VERIFIED (single instance) | T:auth.test.ts | Multi-instance needs Redis/Valkey (approval) |
| R-107 | Bearer tokens for native clients | — | `client: mobile|desktop` on login | session | VERIFIED | T:auth.test.ts | Mobile/desktop apps NOT_STARTED |
| R-108 | Password change revokes other sessions | Settings | `POST /auth/password` | session | VERIFIED | T:auth.test.ts, T:stabilisation.test.ts (overlapping sign-ins) | Account recovery (reset by email) BLOCKED: email provider |
| R-109 | Passkeys/WebAuthn, MFA, OAuth | — | — | — | NOT_STARTED | — | Phase 1b; OAuth needs provider apps (approval) |
| R-110 | User profile + settings (sound/haptics off by default, quiet hours, reduced motion) | `pages/Account.tsx` | `GET/PATCH /users/me` | session | VERIFIED | T:auth.test.ts, B1 | Quiet-hours enforcement on push delivery: Phase 8 |
| R-111 | Organizations CRUD (create, read, rename w/ optimistic concurrency) | Workspace | `/organizations` | org.read / org.update | VERIFIED | T:tenancy, B1 | Org deletion/archival: NOT_STARTED |
| R-112 | Org membership, role change, removal, last-owner protection, project ownership transfer on removal | OrgMembersPage | `/organizations/:id/members` | org.member.manage | VERIFIED | T:tenancy.test.ts, T:stabilisation.test.ts | Phase 1C changes passed on MongoDB, file by file, 2026-12-30 |
| R-113 | Invitations (create, list, revoke, accept by matching email, expiry) | InviteForm / AcceptInvitePage | `/organizations/:id/invitations`, `/invitations/accept` | org.invite | VERIFIED | T:projects.test.ts | Email delivery BLOCKED (manual one-time link shown instead) |
| R-114 | RBAC with resource-level checks, server-side | Permission-driven UI | `modules/access.ts` | all | VERIFIED | T:tenancy.test.ts, T:permissions.test.ts | Custom roles: PROPOSED |
| R-115 | Tenant isolation (no cross-org visibility; 404 not 403) | — | `requireOrg`, `projectAccess` | all | VERIFIED | T:tenancy.test.ts (10 cross-tenant probes) | — |
| R-116 | Edit ≠ deploy (code.write never implies deployment.approve) | — | permissions package | — | VERIFIED | T:permissions.test.ts, T:tenancy.test.ts | — |
| R-117 | Projects: create, read, update (versioned), archive/unarchive | Workspace | `/projects` | project.* | VERIFIED | T:projects.test.ts, B1 | Hard delete: NOT_STARTED (needs retention policy approval) |
| R-118 | Project members (add org members only, roles, last-owner protection) | ProjectPage | `/projects/:id/members` | project.member.manage | VERIFIED | T:tenancy.test.ts | — |
| R-119 | Idempotent create operations, including overlapping retries | `create()` in `api.ts` | `Idempotency-Key` in `lib/route.ts` | — | VERIFIED | T:projects.test.ts, T:stabilisation.test.ts, T:apps/web/test/client.test.ts | Phase 1C changes passed on MongoDB, file by file, 2026-12-30 |
| R-120 | Audit trail (append-only, redacted metadata, denials recorded, saved with the change) | OrgAuditPage | `modules/audit.ts` | audit.read | VERIFIED | T:projects.test.ts, T:tenancy.test.ts, T:stabilisation.test.ts | Phase 1C changes passed on MongoDB, file by file, 2026-12-30. Tamper-evidence (hash chain) PROPOSED; export NOT_STARTED |
| R-121 | In-app notifications | NotificationsPage, badge | `/notifications` | session | VERIFIED | T:projects.test.ts | Push (FCM/APNs), email: Phase 8 / BLOCKED |
| R-122 | Consistent error envelope with request ID | `ErrorBox` | `errorHandler` | — | VERIFIED | T:projects/admin tests | — |
| R-123 | Request IDs + correlation (accept inbound X-Request-Id) | shown in errors | `requestContext` | — | VERIFIED | T:admin.test.ts | Distributed tracing (OpenTelemetry) NOT_STARTED |
| R-124 | Structured, redacting logs | — | `lib/logger.ts` | — | IMPLEMENTED | Redaction tested indirectly (T:auth audit check) | Log shipping backend: approval |
| R-125 | Admin: health overview from live data, honest subsystem status | AdminPage | `/admin/health` | platform role | VERIFIED | T:admin.test.ts, B1 | — |
| R-126 | Admin: request search + per-request lifecycle + troubleshooting guide | AdminPage | `/admin/requests`, `/admin/requests/:id` | platform role | VERIFIED | T:admin.test.ts | Jobs/AI/builds views arrive with those subsystems |
| R-127 | Liveness/readiness health checks | — | `/health/live`, `/health/ready` | public | VERIFIED | T:admin.test.ts | Dependency/provider checks when providers exist |
| R-128 | Security headers | — | helmet | — | VERIFIED | T:admin.test.ts | CSP for the web app's hosting: with deployment |
| R-129 | Loading / empty / error / retry states | `ui.tsx` | — | — | IMPLEMENTED | B1 (manual) | No automated UI tests yet (Playwright NOT_STARTED) |
| R-130 | Accessibility basics (skip link, labels, focus ring, reduced motion, keyboard) | styles.css, components | — | — | IMPLEMENTED | Manual only | Automated a11y audit (axe) NOT_STARTED |
| R-131 | Account deletion workflow | — | — | — | NOT_STARTED | — | Needs retention policy decision |
| R-133 | Production-safe startup + no email-based admin bootstrap in production | — | `assertProductionSafe`, `grant-role` script | — | VERIFIED | T:hardening.test.ts, production smoke test | — |
| R-134 | Same-origin serving of the web app by the API | — | `WEB_DIST_PATH` in `app.ts` | — | VERIFIED | T:hardening.test.ts, production smoke test | — |
| R-135 | Retention: requests 30 days, idempotency records 48 hours, audit 1 year | — | `purgeExpired`, `server.ts` | — | VERIFIED | T:stabilisation.test.ts (deletion; the hourly timer is not tested) | Phase 1C changes passed on MongoDB, file by file, 2026-12-30 |
| R-136 | Admin: suspend and reinstate accounts; restricted, audited support access | AdminPage | `/admin/users/*`, `/admin/audit` | platform_admin | VERIFIED | T:stabilisation.test.ts, manual browser check | Phase 1C changes passed on MongoDB, file by file, 2026-12-30 |
| R-132 | Payments disabled | — | `config.enablePayments = false` hard-coded | — | VERIFIED | `/admin/health` reports `disabled` | Activation requires approval |

## Phases 2–10 — not started (preserved scope)

Every capability below is preserved from the blueprint. None is implemented; none is represented in the UI as working.

| ID | Requirement group (blueprint §) | Phase | Status | Key dependencies / blockers |
|---|---|---|---|---|
| R-200 | Workspaces, file persistence, file explorer, tabs, Monaco, search, command palette, editor prefs (§5.1) | 2 | NOT_STARTED | Object storage decision for hosted mode |
| R-201 | LSP integration, formatting, diagnostics (§13) | 2 | NOT_STARTED | Language servers run in execution workers (Phase 4) |
| R-202 | Terminal UI (xterm.js) + secure process broker (§13.4) | 2/4 | NOT_STARTED | Isolated execution infrastructure (approval) |
| R-203 | Git foundations in IDE | 2/5 | NOT_STARTED | — |
| R-300 | Model registry with timestamped provider data (§7.2) | 3 | NOT_STARTED | Provider accounts + data-usage approval |
| R-301 | Provider-independent routing, orchestrator, 12 specialist agents (§7.1) | 3 | NOT_STARTED | as above |
| R-302 | Evidence-backed project memory (§7.4) | 3 | NOT_STARTED | — |
| R-303 | Retry/downgrade policy (§7.5) | 3 | NOT_STARTED | — |
| R-304 | Isolated AI runs, checkpoints, Proof-of-Work cards (§7.6) | 3 | NOT_STARTED | Execution isolation |
| R-305 | Master Prompt 22-stage workflow, versioned blueprints, approve/freeze/export (§6) | 3 | NOT_STARTED | Model access |
| R-306 | Master Prompt subscription separate from inference cost (§6.3) | 3/9 | NOT_STARTED | Pricing approval |
| R-400 | Execution broker, OCI/microVM isolation, resource limits (§13.3, §21.3) | 4 | BLOCKED | No container runtime locally; hosted workers need paid infra approval |
| R-401 | Builds, tests, logs (§5.1) | 4 | NOT_STARTED | R-400 |
| R-402 | Live preview + preview↔source pinning (§8) | 4 | NOT_STARTED | R-400 |
| R-403 | Debugging (DAP/CDP) | 4 | NOT_STARTED | R-400 |
| R-404 | Language matrix with conformance tests (§13.2) | 4 | NOT_STARTED | R-400 |
| R-405 | Project foundation engine / templates (§12) | 4 | NOT_STARTED | — |
| R-500 | GitHub App, short-lived tokens, webhooks, PRs, CI status, quality gates (§18) | 5 | BLOCKED | GitHub App registration (owner action) |
| R-600 | Real-time co-editing (Yjs), presence, cursors, follow, handover (§9.1) | 6 | NOT_STARTED | WebSocket hosting |
| R-601 | Contextual comments, threads, mentions, reactions (§9.3) | 6 | NOT_STARTED | — |
| R-602 | Chat, channels, DMs; voice/video/screen share (§11) | 6 | NOT_STARTED | Media infrastructure (TURN) — approval |
| R-603 | Permissioned shared terminal / workspace control (§9.2) | 6 | NOT_STARTED | R-202 |
| R-700 | Developer profiles, 7 verification categories, explainable matching, moderation (§10) | 7 | NOT_STARTED | Identity verification provider (approval); public profiles (approval) |
| R-800 | Tauri 2 desktop IDE (§5.2) | 8 | BLOCKED | Rust toolchain not installed; signing certs |
| R-801 | Android + iOS companion (Expo), FCM/APNs, deep links, device revocation (§5.3) | 8 | BLOCKED | Expo/EAS, Apple Developer, Google Play accounts |
| R-900 | Entitlements, metering, budgets, hard spend caps, statements (§20) | 9 | NOT_STARTED | — |
| R-901 | BYOK with encrypted storage, no silent fallback (§20) | 9 | NOT_STARTED | Secrets manager decision |
| R-902 | API Lab (§19) | 9 | NOT_STARTED | SSRF-safe egress proxy |
| R-903 | Connector catalog incl. M-Pesa Daraja, Stripe, PayPal, Flutterwave, Pesapal (§19) | 9 | NOT_STARTED | Provider sandbox accounts; payments stay disabled |
| R-1000 | Load/resilience tests, backups + restore tests, DR, OpenTelemetry, incident workflow (§23, §25) | 10 | NOT_STARTED | Hosting + observability backend (approval) |
| R-1001 | Marketing site with cinematic WebGL globe + 10 sections, original assets (§2.3, §33) | UX | NOT_STARTED | Lightweight CSS globe used on sign-in only; WebGL globe and exported asset pack pending |
| R-1002 | Remaining 21-document package (§34) | Docs | IN_PROGRESS | See `IMPLEMENTATION_STATUS.md` |
