# Security Threat Model — Phase 1 scope

Date: 2026-12-23 · Method: STRIDE per trust boundary · Scope: what exists today (web app, API, SQLite). Future subsystems are listed at the end with the controls they must ship with.

## Assets
User credentials; session tokens; organization/project data and membership; audit trail; invitation tokens; (future) source code, secrets, model-provider keys, payment data.

## Trust boundaries
1. Browser ↔ API (HTTP, cookie session). 2. Native client ↔ API (bearer token — clients not built yet). 3. API ↔ database (same host, file). 4. (Future) API ↔ execution workers, AI providers, GitHub, payment providers.

## Threats and controls

| # | STRIDE | Threat | Control (implemented) | Test | Residual risk / next step |
|---|---|---|---|---|---|
| 1 | Spoofing | Credential stuffing / brute force | Per-IP auth rate limit; scrypt; generic error; failures audited | auth.test.ts | Per-account lockout, MFA, passkeys (R-109); distributed limiter |
| 2 | Spoofing | Session theft via XSS | HttpOnly cookie; React escaping; helmet CSP on API; CSRF token kept in memory only | auth.test.ts | Production CSP on web host |
| 3 | Spoofing | Stolen session after password change | Password change revokes other sessions | auth.test.ts | Login notifications |
| 4 | Tampering | CSRF | SameSite=Lax + per-session CSRF token + Origin allow-list | auth.test.ts | — |
| 5 | Tampering | Lost update | Optimistic concurrency (`version`) on org/project edits | projects.test.ts | — |
| 6 | Tampering | Duplicate creates on retry | Idempotency-Key with request hash | projects.test.ts | Key expiry job |
| 7 | Repudiation | Actions without trace | Append-only audit for every mutation and every denial, with request ID | projects/tenancy tests | Hash-chained audit, off-host copy |
| 8 | Info disclosure | Cross-tenant access / enumeration | Resource-level checks; 404 for invisible resources | tenancy.test.ts | Re-run on every new route (test pattern established) |
| 9 | Info disclosure | Secrets in logs/audit | Key-based redaction in logger and audit metadata; no bodies in request log | auth/admin tests | Pattern-based secret scanning of values |
| 10 | Info disclosure | Token leakage from DB | Session and invitation tokens stored as SHA-256 hashes | auth/projects tests | — |
| 11 | DoS | Large bodies, request floods | 100 kB JSON limit; general rate limit | — | Upstream proxy limits in hosting |
| 12 | Elevation | Privilege escalation via role edits | Only owners grant/revoke owner; last-owner protection; admins cannot invite admins | tenancy/projects tests | — |
| 13 | Elevation | Invitation hijack | Token bound to invited email; single use; expiry; revocable | projects.test.ts | — |
| 14 | Elevation | Code.write → deploy | Permission model separates them | permissions.test.ts | Enforce on deploy routes when built |

## Mandatory controls for future subsystems (not yet built)
- **Execution (Phase 4):** never in the API process; OCI/microVM with CPU/mem/disk/pid/time limits, default-deny egress, no host FS, short-lived scoped credentials, cleanup, audit.
- **AI (Phase 3):** disclosure + org opt-in before sending code to any provider; no secrets in prompts; per-run budget; isolated branch/worktree per run.
- **GitHub (Phase 5):** GitHub App only, short-lived installation tokens, webhook HMAC verification, no PATs.
- **BYOK / secrets (Phase 9):** envelope encryption in a dedicated secrets store; never in browser storage or logs; no silent platform-key fallback.
- **API Lab / connectors:** SSRF-safe egress proxy (block private/link-local/metadata ranges), webhook signature verification, sandbox/live separation.
- **Mobile:** tokens in Keychain/Keystore; lock-screen notifications hide content by default.
