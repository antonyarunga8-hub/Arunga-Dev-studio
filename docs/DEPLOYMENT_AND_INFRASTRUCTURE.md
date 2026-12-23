# Deployment and Infrastructure

**Status (2026-12-23): NOT DEPLOYED.** No hosting, database or DNS has been provisioned for Arunga Dev Studio. See "Blockers" below.

## Deployable shape (implemented and smoke-tested locally)

One Node.js ≥ 23.6 process serves both:
- the API at `/api/v1/*`, and
- the built web app (`apps/web/dist`) with history-API fallback, when `WEB_DIST_PATH` is set.

Same-origin serving keeps the session cookie first-party (`SameSite=Lax`, `Secure`, `HttpOnly`) without relaxing CORS or cookie policy. Splitting the web app and API across two sites (for example `*.web.app` and `*.onrender.com`) would make the cookie cross-site, and the browser would not send it on API calls. Supporting that would need `SameSite=None` plus CORS credentials, which weakens CSRF defences and is not done.

### Build and start
```
npm ci
npm run build                       # typecheck + vite build
NODE_ENV=production \
DATABASE_PATH=<absolute path on a persistent disk> \
ALLOWED_ORIGINS=https://<public origin> \
WEB_DIST_PATH=../../apps/web/dist \
npm start
```
Health checks: `GET /api/v1/health/live` (liveness), `GET /api/v1/health/ready` (database + schema version).
First admin: register through the site, then on the host run `npm run grant-role -w @arunga/api -- <email> platform_admin`.

### Environment variables
| Variable | Required in production | Notes |
|---|---|---|
| `NODE_ENV` | `production` | Enables the safety checks and Secure cookies |
| `PORT` | set by host | Falls back to `API_PORT`, then 4000 |
| `DATABASE_PATH` | yes | Must be on **persistent** storage |
| `ALLOWED_ORIGINS` | yes | `https://` origins only |
| `WEB_DIST_PATH` | yes for single-service | `../../apps/web/dist` relative to `services/api` |
| `SESSION_TTL_DAYS` | no | Default 14 |
| `PLATFORM_ADMIN_EMAILS` | — | Ignored in production |

There are no secrets in Phase 1: no API keys or third-party credentials are needed.

## Database strategy
The production database must not be the local development SQLite file, and must survive restarts and redeploys. Options:

| Option | Code change | Persistence | Cost / account | Notes |
|---|---|---|---|---|
| A. SQLite on a host's persistent disk | None | Yes | Persistent disks are generally a paid feature on PaaS hosts — verify | Single instance; simplest; backups = file snapshots |
| B. PostgreSQL adapter + managed Postgres | New adapter + migrations (moderate) | Yes | Free tiers exist on some providers, but usually need a new account, or expire (verify current terms) | Best long-term fit for relational RBAC/billing |
| C. MongoDB adapter + new free M0 cluster in a **separate** Atlas project | Larger rewrite of data layer | Yes | Existing Atlas account, but a new project; must not touch ArungaStudio's cluster | Needs owner approval to use that account |
| D. Free PaaS instance with ephemeral disk + SQLite | None | **No** — data wiped on restart/redeploy | Free | Only acceptable as a clearly labelled demo; not production |

## Blockers
To be completed after the hosting-access check in the delivery report.

## Rollback
Each deploy is one git commit. Roll back by redeploying the previous commit. Schema migrations are forward-only and additive, so older code runs against a newer schema. A destructive migration would need a backup and an approved recovery plan first.
