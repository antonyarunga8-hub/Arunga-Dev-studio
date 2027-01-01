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
| 3 | Spoofing | Stolen session after password change | Password change revokes other sessions; a sign-in or second password change that overlaps it, or a suspension, is refused (the hash and status are rechecked in the same transaction) | auth/stabilisation tests | Login notifications |
| 4 | Tampering | CSRF | SameSite=Lax + per-session CSRF token + Origin allow-list | auth.test.ts | — |
| 5 | Tampering | Lost update | Optimistic concurrency (`version`) on org/project edits | projects.test.ts | — |
| 6 | Tampering | Duplicate creates on retry | Idempotency-Key with request hash, claimed before the work starts and completed in the same transaction as the change; kept 48 hours | projects/stabilisation tests | The web client reuses the key when the same input is sent again after an error, but not after the page is reloaded |
| 7 | Repudiation | Actions without trace | Append-only audit for every mutation and for denials (at most 30 per user and minute), with request ID. A change and its audit entry are saved together or not at all. Administrators' reads of user activity are audited. Kept for 1 year | projects/tenancy/stabilisation tests | Hash-chained audit, off-host copy |
| 8 | Info disclosure | Cross-tenant access / enumeration | Resource-level checks; 404 for invisible resources | tenancy.test.ts | Re-run on every new route (test pattern established) |
| 9 | Info disclosure | Secrets in logs/audit | Key-based redaction in logger and audit metadata; no bodies in request log | auth/admin tests | Pattern-based secret scanning of values |
| 10 | Info disclosure | Token leakage from DB | Session and invitation tokens stored as SHA-256 hashes; invitation tokens left out of idempotency records | auth/projects/concurrency tests | — |
| 11 | DoS | Large bodies, request floods | 100 kB JSON limit; general rate limit; the request log is bounded: API requests only, short fields, one entry per minute for a rate-limited client, 600 entries per minute in total (at most 60 per client and 300 for requests without an account, server errors excepted), 100,000 rows after each hourly purge | `request-log.test.ts` | Upstream proxy limits in hosting; the limits are per server process; a flood from many addresses or accounts can still crowd other requests out of the stored log (the console log still has them) |
| 12 | Elevation | Privilege escalation via role edits | Only owners grant/revoke owner; last-owner protection, checked atomically with the change; admins cannot invite admins | tenancy/projects/concurrency tests | — |
| 13 | Elevation | Invitation hijack | Token bound to invited email; single use; expiry; revocable; status rechecked atomically on accept; removing a member revokes the invitations they sent or were sent; demoting one revokes those they may no longer send | projects/concurrency/stabilisation tests | — |
| 14 | Elevation | Code.write → deploy | Permission model separates them | permissions.test.ts | Enforce on deploy routes when built |

## Mandatory controls for future subsystems (not yet built)
- **Execution (Phase 4):** never in the API process; OCI/microVM with CPU/mem/disk/pid/time limits, default-deny egress, no host FS, short-lived scoped credentials, cleanup, audit.
- **AI (Phase 3):** disclosure + org opt-in before sending code to any provider; no secrets in prompts; per-run budget; isolated branch/worktree per run.
- **GitHub (Phase 5):** GitHub App only, short-lived installation tokens, webhook HMAC verification, no PATs.
- **BYOK / secrets (Phase 9):** envelope encryption in a dedicated secrets store; never in browser storage or logs; no silent platform-key fallback.
- **API Lab / connectors:** SSRF-safe egress proxy (block private/link-local/metadata ranges), webhook signature verification, sandbox/live separation.
- **Mobile:** tokens in Keychain/Keystore; lock-screen notifications hide content by default.

## Post-commit security review (2026-12-23)

Reviewed: authentication and sessions, CSRF, rate limiting, tenant isolation, org/project RBAC, audit logging, admin access, input validation, API security, production error handling, sensitive-data exposure.

### Fixed during the review (tests added in `hardening.test.ts`)
| Finding | Severity | Fix |
|---|---|---|
| `PLATFORM_ADMIN_EMAILS` granted platform admin to whoever registered that email first. With no email verification, a public deployment could be taken over by registering the address before the owner | **High** (public deployment) | Ignored when `NODE_ENV=production`; operators use `npm run grant-role -w @arunga/api -- <email> platform_admin`, which writes an audit event |
| Accepting a project invitation used `INSERT OR REPLACE`, so an existing project owner/lead could be silently downgraded (possibly leaving no owner) | Medium | `INSERT OR IGNORE`; role changes go through the members API, which has last-owner protection |
| Production could start with development defaults (relative SQLite path, no allowed origins, `http://` origins) | Medium | `assertProductionSafe` refuses to start |

### Confirmed adequate (with test evidence)
Hashed session tokens; HttpOnly + SameSite=Lax + Secure in production (production smoke test); CSRF token on every cookie-authenticated mutation; Origin allow-list; 404 for cross-tenant resources (10 probes); role-escalation guards; append-only redacted audit including denials; admin routes return 401/403 to non-platform users; Zod validation with strict objects and a 100 kB body limit; 500s return no internals; no request bodies in the request log.

### Residual risks (accepted for now, tracked)
1. **No email verification.** Anyone can register any address. Invitations still need the one-time token, but `/invitations/mine` reveals pending invitation org names to whoever holds the address. Fix: email verification (needs an email provider, which needs approval).
2. **Bearer tokens obtainable from a browser** by sending `client: "mobile"` at login; such a token is readable by script. It still requires the password. Fix: restrict native issuance to a dedicated native auth flow (PKCE) when mobile ships.
3. **Per-process rate limiter.** Single instance only.
4. ~~Unbounded request log and idempotency table.~~ Resolved in Phase 1C: requests are kept 30 days, idempotency records 48 hours, audit events 1 year. Notifications, old sessions and old invitations are still kept indefinitely.
5. **No account lockout or MFA.**
6. **No automated dependency/secret scanning in CI.** There is no CI yet.
7. **Code execution:** none exists. The UI labels the workspace "not available yet". No execution path will ship without the isolated environment described above.

## Phase 1C stabilisation (2026-12-29)

Each defect was reproduced before it was fixed, and has a test in `stabilisation.test.ts` or `apps/web/test/`, except the stale-page and blank-page faults, which were checked by hand in a browser. All are verified on SQLite. The API tests also passed on MongoDB, file by file, on 2026-12-30; that is not equivalent to one uninterrupted full-suite run. See MONGODB_MIGRATION.md.

| Finding | Fix |
|---|---|
| A removed member could rejoin with an older invitation, and invitations sent by a removed administrator kept working | Removal revokes both; the inviter's membership is rechecked when an invitation is saved |
| An unknown `NODE_ENV` (such as `prod`) silently used development rules | Refused at startup. With MongoDB, `NODE_ENV` and the database name must be explicit |
| A failed write of a replay record after a disconnect could stop the server | The write is awaited and its failure logged |
| Two overlapping requests with one `Idempotency-Key` could both create a record | The key is claimed first |
| A change could be saved without its audit entry | Both are written in one transaction |
| A person removed from an organization at the same moment could still be added to a project | Membership is checked in the same transaction |
| Removing an organization member could leave a project without an owner | Refused, or transferred to an organization owner on request (ADR-0005) |
| Support engineers could read the full audit log, and administrators' reads left no trace | Audit log is for administrators only; reads are audited |
| No way to block an account | Administrators can suspend and reinstate accounts; suspension ends every session |
| Database outages were reported as 500, and liveness depended on the database | 503 with `Retry-After`; liveness is independent |
| An expired session showed errors instead of the sign-in page; a malformed address blanked the app; fast switching showed another organization's data | Fixed in the web client |

## Phase 1D findings (2026-12-30)

Found by the Phase 1D review, reproduced, then fixed. Tests: `request-log.test.ts` and the `1D-` tests in `stabilisation.test.ts`, passed on SQLite and MongoDB.

| Finding | Fix |
|---|---|
| Rate-limited requests could fill the database through the request log | See row 11 |
| A database failure just after a change was saved gave its `Idempotency-Key` back, so a retry repeated the change | The answer is saved in the same transaction as the change, and no reads follow it |
| Signing in with the old password during a password change or suspension left a session that survived it; two overlapping password changes could both use the old password | See row 3 |
| An administrator demoted while a request was running could still send that invitation | The role is rechecked when the invitation is saved |
| The same applied to every other change to an organization, project, member or account status, for anyone demoted, removed or suspended while the request was running | Each such change names the caller and the roles it was allowed for (`Effects.by`), which the store checks first, in the same transaction |
| Invitations sent by a suspended person kept working | Suspension withdraws them; reinstating does not bring them back |
| A server whose port was in use reported that it had started, and exited without an error | It logs the failure and exits with code 1 |
| Clicking Create again after a lost answer could create a duplicate, because the web client made a new key each time | The key is kept until the creation succeeds |

No Phase 1D finding is still open. New routes that depend on a role must pass `by` from `requireOrg` or `requireProject` in their change, or they reopen this gap.

## Pull request review (2027-01-01)

Reproduced, then fixed. Tests: `review.test.ts`, `request-log.test.ts` and, for sign-out, `apps/web/test/`; the API tests passed on SQLite and on a local MongoDB 7.0.24; not run on Atlas.

| Finding | Fix |
|---|---|
| A suspended owner counted as the remaining owner, so the last active owner of an organization or project could leave | Only owners whose account is active count |
| One client could use up the whole stored request log | See row 11 |
| Of two profile updates at the same time, one was lost | Only the submitted fields are changed, in the transaction |
| Signed-in visitors got a JSON error instead of the web app while the database was unreachable | The session is looked up for API requests only |
| After a database outage, a retry with the same `Idempotency-Key` was refused for up to 5 minutes | The server remembers keys it could not give back, and gives them back before the next request that uses them |
| Pending invitations stayed valid after their sender was demoted | A role change withdraws those the new role may not send, in the same transaction |
| Refused requests were audited without a limit, so one member could fill the database | At most 30 refusals are saved per user and minute. The entry that reaches the limit says so (`refusalLimitReached`), and the user's next saved refusal gives the number left out (`omittedBefore`) |
| The web client showed a failed sign-out as successful | The user stays signed in and is told so, with a retry. Also checked by hand in a browser |
| The production check accepted a MongoDB address that turned TLS off | Options that turn off TLS or its certificate checks are refused |

Remaining limits: refusals are counted per server process and user, so several accounts together can save more, and the number left out is lost if the server restarts or the user has no further refusal within a day. Released keys are remembered per server process too.
