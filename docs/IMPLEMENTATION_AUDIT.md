# Implementation Audit — Arunga Dev Studio

Audit date: 2026-12-23
Auditor: Claude (AI engineering agent), working in the owner's local workspace.
Source of truth: `Arunga Dev studio.pdf` (13 pages, sections 1–37, v1.0 dated 23 Dec 2026) plus the owner's Master Build Directive.

## 1. Repository access and current state

| Item | Finding | Evidence |
|---|---|---|
| Local workspace | `C:\Users\anton\OneDrive\Documents\Arunga Dev Studio` | Directory listing |
| Contents before work began | One file: `Arunga Dev studio.pdf` (134,600 bytes). No code, manifests, lockfiles, workflows, tests or docs. | `ls -la` |
| Git | Not a git repository before this work. A local repository was initialised on branch `main`. | `git init -b main` |
| Remote GitHub repo `antonyarunga8-hub/Arunga-Dev-studio` | Reachable anonymously; `git ls-remote` returned **no refs** (empty repository). Matches PDF §37. | `git ls-remote` exit 0, empty output |
| Push access | **Not available.** `gh` CLI is not installed and no credentials were provided. Nothing has been pushed. | `command -v gh` → missing |
| Existing ArungaStudio code | **Not accessible** in this workspace. Not inspected, not modified. | — |

Conclusion: the project is greenfield. The empty repository is **not** treated as permission to create accounts, provision infrastructure or touch ArungaStudio production.

## 2. Existing functionality inventory

None. No Dev Studio functionality existed before this work.

## 3. Existing infrastructure inventory (from PDF §26.1 — not independently verified)

| Service | Plan | Used by | Dev Studio status |
|---|---|---|---|
| Firebase Hosting | Spark (free) | ArungaStudio | Not used, not modified |
| Render | Free (cold starts, ephemeral disk) | ArungaStudio backend | Not used, not modified |
| MongoDB Atlas | M0 | ArungaStudio | Not used, not modified |
| Firebase Auth / Storage | — | ArungaStudio | Not used, not modified |
| Payment flags | `ENABLE_GENERAL_PAYMENTS=false`, `VITE_ENABLE_PAYMENTS=false` | ArungaStudio | Untouched; Dev Studio ships payments disabled too |

## 4. Local toolchain (baseline)

| Tool | Version | Notes |
|---|---|---|
| Node.js | 26.15.0 | Native TypeScript type stripping and built-in `node:sqlite` available |
| npm | 11.21.3 | Used for workspaces |
| Python | 3.15.3 | Used only to extract PDF text (pypdf installed into a scratch dir, not the repo) |
| Git | 2.56.1 | |
| pnpm, Docker, Rust/Cargo, Java, Go, gh | **Missing** | Docker absence blocks isolated container execution (Phase 4); Rust absence blocks Tauri desktop builds (Phase 8); Java/Android SDK absence blocks local Android builds |

Baseline build/test: not applicable — there was no code to build or test.

## 5. Security and dependency findings

- No pre-existing code, so no inherited vulnerabilities.
- **Workspace is inside OneDrive.** `node_modules` and the local SQLite database will be synced to OneDrive. Risks: slow installs, sync conflicts on the database file, and dev data leaving the machine. Recommendation: move the repo outside OneDrive or exclude `node_modules/` and `services/api/data/` from sync. Not changed without owner approval.
- No secrets were found or created. `.env` is git-ignored; only `.env.example` is committed.

## 6. Missing credentials and external dependencies

| Dependency | Needed for | Status |
|---|---|---|
| GitHub push credentials / GitHub App registration | Pushing code; Phase 5 GitHub integration | BLOCKED — owner approval + account action |
| Production database for Dev Studio (separate from ArungaStudio's M0) | Hosted environments | BLOCKED — new account/paid-tier decision |
| AI model provider API keys | Phase 3 orchestration | BLOCKED — provider accounts, data-usage approval |
| Email/SMS provider | Invitation and login emails | BLOCKED — invitations currently return a one-time link to the inviter |
| Container runtime / microVM hosts | Phase 4 isolated execution | BLOCKED locally (no Docker) |
| Rust toolchain | Phase 8 Tauri desktop | Missing locally |
| Expo / EAS account, Apple Developer, Google Play Console | Phase 8 mobile builds and store submission | BLOCKED — external accounts |
| Redis/Valkey, object storage, observability backend | Scale-out phases | Not yet needed; see cost register |

## 7. Proposed architecture

See `docs/SYSTEM_ARCHITECTURE.md` and ADRs in `architecture/decisions/`. Summary:

- npm-workspaces monorepo: `services/api` (modular Express 5 API, TypeScript run natively by Node 26), `apps/web` (React + Vite + TypeScript), `packages/permissions` (shared RBAC), `packages/design-tokens`.
- Persistence behind a small data-access layer using built-in `node:sqlite` for local development and tests (ADR-0003). Production database choice is pending owner approval.
- Server-side sessions (opaque token, hashed at rest), scrypt password hashing, CSRF tokens, Origin checks, rate limiting, request IDs, structured redacting logs, persisted request log and audit events.

## 8. Repository structure (actual, not aspirational)

Only directories with real content are created. Folders from PDF §27 that have no implementation yet (desktop, mobile, execution-broker, etc.) are tracked in `docs/IMPLEMENTATION_STATUS.md` as `NOT_STARTED` rather than created empty.

## 9. Initial implementation plan

1. Phase 0 (this pass): audit, ADRs, threat model, cost register, data/API contracts, requirements traceability.
2. Phase 1 (this pass): authentication, organizations, RBAC, projects, project members, invitations, audit, notifications, settings, core API, admin request/audit views, web UI for these.
3. Phase 2 next: workspaces + file persistence + Monaco IDE.

## 10. Risk register (initial)

| Risk | Impact | Mitigation | Owner action |
|---|---|---|---|
| Scope is ~10 phases; a single pass cannot deliver it | High | Phased delivery with honest status per requirement | None |
| OneDrive-synced repo | Medium | Move repo or exclude folders | Owner decision |
| SQLite is single-node | Medium | Data-access layer isolates SQL; production DB ADR pending | Approve production DB |
| In-memory rate limiter is per-process | Medium | Documented; replace with Redis/Valkey when multi-instance | Approve when scaling |
| No email provider | Medium | Invite link returned to inviter only | Approve provider |
| Unsafe code execution (future) | Critical | No code execution exists in the API process; Phase 4 requires isolated workers | Approve infrastructure |
| Cross-tenant exposure | Critical | Server-side checks on every route + automated isolation tests | — |

## 11. Explicit approval requirements (nothing below has been done)

Pushing to GitHub; creating a GitHub App; any paid infrastructure; a production database; AI provider accounts and sending code/prompts to them; email/SMS providers; Expo/Apple/Google developer accounts; DNS; payment activation; production deployment; moving the repository out of OneDrive.
