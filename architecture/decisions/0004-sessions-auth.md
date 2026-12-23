# ADR-0004: Server-side sessions with scrypt password hashing

- Status: Accepted (Phase 1). Passkeys/WebAuthn, MFA and OAuth: PROPOSED for a later phase.
- Date: 2026-12-23

## Context
Web, desktop and mobile clients need authentication. Firebase Auth belongs to ArungaStudio and must not be reused without explicit authorisation.

## Decision
- Email + password, hashed with Node `crypto.scrypt` (N=16384, r=8, p=1, 16-byte salt, 64-byte key), constant-time comparison.
- Opaque 256-bit session tokens; only a SHA-256 hash is stored. Cookie `ads_session`: HttpOnly, SameSite=Lax, Secure in production, 14-day expiry with server-side revocation.
- CSRF: per-session token returned by `GET /api/v1/auth/session`, required in `X-CSRF-Token` for every state-changing authenticated request; plus Origin allow-list check.
- Mobile/desktop (later) will use bearer tokens stored in OS secure storage, issued by the same session service.

## Alternatives
JWT access/refresh (harder revocation); Firebase Auth (would couple Dev Studio to ArungaStudio's project — needs approval); external IdP (account creation required).

## Consequences
Session lookups hit the database on each request. Acceptable at current scale.

## Cost / Approval
None.
