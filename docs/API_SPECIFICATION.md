# API Specification

- Base path: `/api/v1`. Machine-readable contract: `GET /api/v1/openapi.json` (generated from the live route registry, so it lists only endpoints that exist). Snapshot: `docs/openapi.json` (regenerate with `npm run openapi -w @arunga/api`).
- Auth: HttpOnly cookie `ads_session` (web) or `Authorization: Bearer` (native clients). Cookie sessions must send `X-CSRF-Token` (from `GET /auth/session` or the login/register response) on POST/PATCH/DELETE.
- Errors: `{ "error": { "code", "message", "requestId", "details?" } }`. Codes: `VALIDATION_FAILED` (422/400), `UNAUTHENTICATED` (401), `FORBIDDEN` / `CSRF_FAILED` / `ORIGIN_REJECTED` (403), `NOT_FOUND` (404 — also returned for resources in other tenants), `CONFLICT` / `VERSION_CONFLICT` (409), `IDEMPOTENCY_MISMATCH` (422), `PAYLOAD_TOO_LARGE` (413), `RATE_LIMITED` (429, with `Retry-After`), `INTERNAL` (500).
- Idempotency: `POST /organizations`, `POST /projects`, `POST /organizations/:orgId/invitations` accept `Idempotency-Key`; replays return the original response with `Idempotent-Replayed: true`. One exception: an invitation's `acceptToken` is returned only by the first response and is never stored, so a replay omits it. If the token was lost, revoke the invitation and create a new one.
- Rate limits: auth endpoints 10/min/IP, everything else 600/min/IP (configurable; single-process).
- Every endpoint in the OpenAPI document carries `x-auth`, `x-permission`, `x-audit-events`, `x-rate-limit` and `x-csrf` extensions.

## Endpoints (Phase 1)

| Method | Route | Auth | Permission | Audit |
|---|---|---|---|---|
| POST | /auth/register | public | — | auth.register |
| POST | /auth/login | public | — | auth.login |
| GET | /auth/session | session | — | — |
| POST | /auth/logout | session | — | auth.logout |
| GET | /auth/sessions | session | own | — |
| DELETE | /auth/sessions/:sessionId | session | own | auth.session.revoke |
| POST | /auth/password | session | own | auth.password.change |
| GET/PATCH | /users/me | session | own | user.update |
| GET | /notifications | session | own | — |
| POST | /notifications/:id/read, /notifications/read-all | session | own | — |
| GET/POST | /organizations | session | — / (any user) | org.create |
| GET/PATCH | /organizations/:orgId | session | org.read / org.update | org.update |
| GET | /organizations/:orgId/members | session | org.read | — |
| PATCH/DELETE | /organizations/:orgId/members/:userId | session | org.member.manage | org.member.* |
| GET/POST | /organizations/:orgId/invitations | session | org.invite | invitation.create |
| POST | /organizations/:orgId/invitations/:id/revoke | session | org.invite | invitation.revoke |
| GET | /invitations/mine | session | own email | — |
| POST | /invitations/accept | session | invited email | invitation.accept |
| GET | /organizations/:orgId/audit | session | audit.read | — |
| GET | /projects?orgId= | session | org.read (+ membership filter) | — |
| POST | /projects | session | project.create | project.create |
| GET/PATCH | /projects/:projectId | session | project.read / project.update | project.update |
| POST | /projects/:projectId/archive, /unarchive | session | project.archive | project.archive/unarchive |
| GET/POST | /projects/:projectId/members | session | project.read / project.member.manage | project.member.add |
| PATCH/DELETE | /projects/:projectId/members/:userId | session | project.member.manage (self-removal allowed) | project.member.* |
| GET | /health/live, /health/ready | public | — | — |
| GET | /admin/health, /admin/requests, /admin/requests/:requestId, /admin/audit | session | platform role | — |

Long-running operations (builds, AI runs, deployments) will return job IDs with real status endpoints when those subsystems exist; none exist yet.
