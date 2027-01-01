# Requirements-to-Implementation Matrix

Audit date: 2026-12-23. Compares the 13-page blueprint (§1–37), the documentation set, the 5 ADRs and `REQUIREMENTS_TRACEABILITY.md` against the code at the time of the audit. No requirement has been added beyond those sources. This is a snapshot of that date; for later changes, including Phase 1C, see `IMPLEMENTATION_STATUS.md` and `REQUIREMENTS_TRACEABILITY.md`.

Classification:
- **IT** — Implemented and tested (automated tests exist and pass)
- **IU** — Implemented but inadequately tested (works; manual verification only, or tests miss part of it)
- **PI** — Partially implemented
- **NI** — Not implemented
- **BL** — Blocked by an external dependency or an explicit-approval decision

Test evidence: `services/api/test/*.test.ts` (36 tests) and `packages/permissions/test/` (5 tests). All 41 pass.

## Blueprint §1–4: product, brand, users, architecture

| § | Requirement | Class | Evidence / gap |
|---|---|---|---|
| 1.1 | Three products sharing identity, orgs, permissions, audit, notifications | PI | Shared identity/orgs/RBAC/audit/notifications exist; IDE, Master Prompt and Companion products don't |
| 1.1 | Independently managed feature access and subscriptions per product | NI | No entitlement model yet (Phase 9) |
| 1.2 | No fabricated success states | IT | Admin health reports unbuilt subsystems as `not_implemented` (admin.test.ts); UI labels IDE as unavailable |
| 2.1 | Brand tokens, no scattered hard-coded colours | IU | `packages/design-tokens`; a few rgba() tints in `styles.css` derive from token values but aren't token variables |
| 2.2 | Glass, bento, asymmetric layout, restraint, fast on low-end devices | IU | Implemented in the web app; no visual-regression or performance tests |
| 2.3 | Interactive WebGL globe with fallbacks; exported asset pack | PI | CSS-only globe motif on sign-in; no Three.js globe, no PNG/JPEG/WebP/AVIF asset exports |
| 3 | Nine user types | PI | Roles cover owner, admin, member, billing, viewer, lead, developer, reviewer, stakeholder, partner, platform admin, support engineer; "client/stakeholder approvals" and "verified partner" verification aren't built |
| 3.1 | RBAC + resource-level permissions, server-side, edit ≠ deploy | IT | permissions.test.ts, tenancy.test.ts |
| 4.2 | Modular backend, versioned APIs, centralised audit, observable workflows | IT | `/api/v1`, module structure, audit and request log tests |
| 4.2 | Durable background jobs, event-driven integrations | NI | None exist yet |
| 4.2 | Graceful degradation when providers are unavailable | NI | No external providers yet |

## §5: platform applications

| § | Requirement | Class | Evidence / gap |
|---|---|---|---|
| 5.1 | Browser IDE (explorer, tabs, editing, completion, diagnostics, search, terminal, build/run, debug, tests, Git, AI, preview, API Lab, env config, collaboration, logs) | NI | Phase 2+ |
| 5.2 | Desktop IDE (Tauri 2) | BL | Rust toolchain missing; code-signing certificates |
| 5.3 | Mobile companion (Expo), FCM/APNs, store readiness | BL | Expo/EAS, Apple Developer and Google Play accounts. API foundation exists: bearer tokens for native clients (IT, auth.test.ts) |
| 5.3 | Device management and revocation | IT (API) | `/auth/sessions` list and revoke (auth.test.ts); no mobile UI |

## §6–8: Master Prompt, AI agents, preview pinning

| § | Requirement | Class | Evidence / gap |
|---|---|---|---|
| 6 | Master Prompt workflow and 28 planning outputs | BL | Needs a model provider account and approval for provider data usage |
| 6.3 | Subscription separate from inference cost; show entitlement, model, estimated/actual cost | NI | Phase 9 |
| 7.1–7.3 | 12 agents, model registry, routing | BL | Provider accounts + data-usage approval |
| 7.4 | Evidence-backed project memory | NI | |
| 7.5 | Retry/downgrade policy | NI | |
| 7.6 | Isolated runs, Proof-of-Work cards | BL | Needs isolated execution (Phase 4) |
| 8 | Preview ↔ code pinning | BL | Needs execution + preview service |

## §9–12: collaboration, developer network, chat, foundation engine

| § | Requirement | Class | Evidence / gap |
|---|---|---|---|
| 9.1 | Real-time co-editing (Yjs), presence, cursors | NI | Phase 6 |
| 9.2 | Collaboration permissions (view/comment/edit/execute/…) | PI | Permission strings for code/terminal/ai exist; no collaboration sessions |
| 9.3 | Contextual comments | NI | |
| 10 | Developer profiles, 7 verification types, matching, safety | NI / BL | Identity verification needs a provider (approval); public profiles need approval |
| 10.4 | Invitation controls, revocation, audit | IT | Org/project invitations with expiry, revoke, email binding (projects.test.ts) |
| 11 | Chat, voice/video, meetings, AI summaries | NI / BL | Media relay infrastructure needs approval |
| 12 | Project foundation engine, domain blueprints, template quality gates | NI | |

## §13–14: languages, runtimes, stack

| § | Requirement | Class | Evidence / gap |
|---|---|---|---|
| 13.1–13.2 | Tiered language matrix with conformance tests | NI | |
| 13.3 | Isolated execution (WebContainers / OCI / microVM) with limits | BL | No container runtime locally; hosted workers are paid infrastructure (approval). **No code execution exists anywhere in the platform** |
| 13.4 | xterm.js terminal + process broker, DAP/CDP | NI | Depends on 13.3 |
| 14 | Stack recommendations | PI | React, TypeScript, Vite, Zod, OpenAPI, Node/Express in use. TanStack Query, Zustand, Tailwind, Motion, Monaco, xterm, Yjs, Playwright, OpenTelemetry not yet adopted (documented in ADRs/status) |

## §15–17: service boundaries, data model, API

| § | Requirement | Class | Evidence / gap |
|---|---|---|---|
| 15 | 20 modular units, no circular dependencies | PI | Units 1, 2, 3, 11 (in-app only) and 19 exist; others not started |
| 16 | Logical schema (40 entities) | PI | 11 tables exist: Users, Sessions, Organizations, OrgMembers, Projects, ProjectMembers, Invitations, AuditEvents, Notifications, RequestLog, IdempotencyKeys. The other entities are not started |
| 16 | Stable IDs, org/project IDs, created/updated, version, status, soft archival | IT | Projects/orgs have version + status; optimistic concurrency tested |
| 16 | Retention periods, export/deletion workflows, backup/recovery tests | NI | Retention policy needs owner approval |
| 17 | `/api/v1` namespace with auth/permission/schema/rate-limit/audit/idempotency specs | IT | Generated OpenAPI with `x-*` metadata (admin.test.ts) |
| 17 | Endpoints for workspaces, AI, collaboration, GitHub, builds, preview, deploy | NI | Correctly absent from the OpenAPI document (admin.test.ts asserts this) |
| 17 | AsyncAPI for real-time events | NI | No real-time transport yet |

## §18–20: GitHub, API Lab, connectors, billing

| § | Requirement | Class | Evidence / gap |
|---|---|---|---|
| 18 | GitHub App, short-lived tokens, webhooks, PRs | BL | App registration is an owner action |
| 19 | API Lab | NI | Needs an SSRF-safe egress design |
| 19 | Connector catalogue (Daraja, Stripe, PayPal, Flutterwave, Pesapal, …) | NI / BL | Sandbox accounts are owner actions |
| 19/20 | Payments disabled until approval | IT | Hard-coded `enablePayments: false`; admin health reports `disabled` (admin.test.ts) |
| 20 | Metering, budgets, hard caps, BYOK | NI | Phase 9 |

## §21: security and trust

| § | Requirement | Class | Evidence / gap |
|---|---|---|---|
| 21.1 | Secure sessions | IT | HttpOnly, SameSite=Lax, Secure in production (verified in production smoke test), hashed tokens, revocation |
| 21.1 | Passkeys/WebAuthn, MFA, OAuth, account recovery, login notifications, suspicious-login detection | NI / BL | Recovery and login notifications need an email provider |
| 21.1 | Device management, session revocation | IT | auth.test.ts |
| 21.2 | Server-side authorisation | IT | tenancy.test.ts |
| 21.2 | CSRF, origin checks | IT | auth.test.ts |
| 21.2 | Input validation (Zod, strict objects, size limits) | IT | projects.test.ts, auth.test.ts |
| 21.2 | Rate limiting | IT (single instance) | auth.test.ts; per-process limiter, which needs Redis/Valkey once there's more than one instance |
| 21.2 | Secure headers | IT | admin.test.ts |
| 21.2 | Output encoding / XSS | IU | React escaping + CSP on API responses; no dedicated XSS test |
| 21.2 | Dependency scanning | IU | `npm audit` reports 0 known vulnerabilities; not automated in CI (no CI) |
| 21.2 | Secret scanning | IU | Manual regex scan before each commit; not automated |
| 21.2 | File upload validation, SSRF, webhook verification | NI | Those features don't exist yet |
| 21.3 | Execution security | BL | See 13.3 |
| 21.4 | Data minimisation, provider disclosure, export/deletion, retention | PI | Request log stores no bodies; audit metadata redacted. Export/deletion and retention not built |

## §22–25: admin, observability, UX, testing

| § | Requirement | Class | Evidence / gap |
|---|---|---|---|
| 22 | Operational overview from live data | IT | admin.test.ts |
| 22 | Request-level tracing with request ID, route, identity, status, duration, error class | IT | admin.test.ts |
| 22 | Trace ID / distributed tracing | NI | No OpenTelemetry yet |
| 22 | Troubleshooting catalogue | PI | Guides exist for auth, authorisation, validation, rate-limit and server errors; not for subsystems that don't exist |
| 22 | Truthful status vocabulary (queued/running/…) | NI | No jobs yet |
| 23 | OpenTelemetry, metrics, error tracking | NI | Structured JSON logs only |
| 23 | Separate liveness/readiness checks | IT | admin.test.ts |
| 23 | Incident lifecycle | NI | |
| 24 | Keyboard navigation, focus states, skip link, reduced motion, labelled forms | IU | Implemented; no automated axe or keyboard test |
| 24 | Command palette, configurable panels | NI | IDE phase |
| 24 | Sound/haptics off by default, user-controlled, quiet hours | IT (API) / IU (UI) | Defaults tested (auth.test.ts); muting during quiet hours not enforced because there's no push or sound yet |
| 25 | Unit, integration, contract tests | IT | 41 tests |
| 25 | E2E (30 journeys), security, performance, load, resilience, a11y, visual, mobile, conformance | NI | Only journeys 1–3 are covered, at API level |

## §26–37: deployment, structure, roadmap, governance

| § | Requirement | Class | Evidence / gap |
|---|---|---|---|
| 26.1–26.2 | Existing ArungaStudio constraints respected; no paid/DNS/account changes | IT (process) | Audited before each commit; no ArungaStudio files or endpoints in the repo |
| 26.3 | Future infrastructure with cost/security review | PI | `COST_AND_DEPENDENCY_REGISTER.md` lists each item; nothing provisioned |
| 27 | Monorepo structure | PI | apps/web, services/api, packages/{permissions,design-tokens}, docs, architecture. Other directories intentionally not created until they hold real code |
| 27 | LICENSE, CODE_OF_CONDUCT.md | NI | Licence choice is an owner decision |
| 28 | Roadmap phases 0–10 | PI | Phases 0–1 done; 2–10 tracked |
| 29 | Definition of done incl. deployment verified + rollback documented | PI | Deployment not yet done (see `DEPLOYMENT_AND_INFRASTRUCTURE.md`) |
| 30 | Risk register | IT (docs) | Audit §10 + threat model |
| 31 | Approval-required decisions honoured | IT (process) | Nothing requiring approval has been done |
| 32 | ADRs for initial topics | PI | 5 of 14 topics: monorepo, runtime, database (local), sessions, RBAC. Missing: browser runtime, desktop, mobile, collaboration, AI abstraction, execution isolation, job orchestration, GitHub App, secrets, observability, billing, deployment providers |
| 33 | Landing experience with 10 sections, original assets | NI | Only the sign-in hero exists |
| 34 | 21 repository documents | PI | See "Documentation gaps" below |
| 36 | 40-item acceptance checklist | PI | Items met: PRD captured in PDF + traceability, architecture documented (not formally approved), ArungaStudio protected, permissions and ownership defined, audit trail, tenant isolation |

## Documentation gaps and inconsistencies found

1. **Missing documents from §34:** PRODUCT_REQUIREMENTS, TECHNOLOGY_AND_LANGUAGE_MATRIX, COLLABORATION_AND_PARTNER_NETWORK, AI_AGENTS_AND_MASTER_PROMPT, SECURITY_AND_TRUST, PROJECT_LIFECYCLE_AND_TEMPLATES, ADMIN_AND_OBSERVABILITY, BILLING_AND_COST_GOVERNANCE, UX_AND_PLATFORM_EXPERIENCE, GITHUB_INTEGRATION, EXECUTION_RUNTIME_SECURITY, CONNECTORS_CATALOG, PRIVACY_AND_DATA_GOVERNANCE, SUPPORT_AND_INCIDENT_RESPONSE, ROADMAP_AND_ACCEPTANCE. `DEPLOYMENT_AND_INFRASTRUCTURE.md` was added in this audit. Also missing: LICENSE and CODE_OF_CONDUCT.md (§27), and `architecture/diagrams/` (the one diagram lives inline in SYSTEM_ARCHITECTURE.md).
2. **Fixed in this audit:**
   - `IMPLEMENTATION_STATUS.md` cited 37 tests; there are now 41.
   - README and `.env.example` presented `PLATFORM_ADMIN_EMAILS` as a general mechanism; it is now documented as local-only.
3. **Wording:** ADR-0003 says the production database is "pending owner approval". Still true.
4. **§16 vs schema:** the blueprint's `OrganizationMembers` is implemented as `org_members`; `Sessions`, `RequestLog` and `IdempotencyKeys` are additions not in the blueprint list. Documented in `DATABASE_SCHEMA.md`.
5. **Directive §26 vs blueprint §27 structure:** both list directories (desktop, mobile, execution-broker, …) that don't exist. They were deliberately not created empty (directive §26).
