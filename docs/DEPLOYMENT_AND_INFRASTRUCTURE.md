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
| `NODE_ENV` | `production` | Enables the safety checks and Secure cookies. Any value other than `development`, `test` or `production` is refused at startup |
| `PORT` | set by host | Falls back to `API_PORT`, then 4000 |
| `DATABASE_PATH` | yes, with SQLite | Must be on **persistent** storage |
| `DATABASE_DRIVER`, `MONGODB_URI`, `MONGODB_DB_NAME` | with MongoDB | No default database name; `NODE_ENV` must also be set explicitly. `MONGODB_URI` is a secret |
| `ALLOWED_ORIGINS` | yes | `https://` origins only |
| `WEB_DIST_PATH` | yes for single-service | `../../apps/web/dist` relative to `services/api` |
| `SESSION_TTL_DAYS` | no | Default 14; whole number, 1–365 |
| `TRUST_PROXY` | no | Number of reverse proxies, 0–10. Default 1 in production |
| `PLATFORM_ADMIN_EMAILS` | — | Ignored in production |

With SQLite there are no secrets: no API keys or third-party credentials are needed. With MongoDB, `MONGODB_URI` contains the database password and belongs in the host's secret settings.

### Health checks
Use `/api/v1/health/live` to decide whether to restart the process: it does not depend on the database. `/api/v1/health/ready` answers 503 while the database cannot be reached; other requests then get 503 `UNAVAILABLE` with `Retry-After`.

## Database strategy

**Update (2027-01-01):** the owner chose option C on 2026-12-23. Its code is implemented (see [MONGODB_MIGRATION.md](MONGODB_MIGRATION.md)). No production database, database user or host has been set up, so the service is still not deployed. The options and blockers below are the record of that day.

The production database must not be the local development SQLite file, and must survive restarts and redeploys. Options:

| Option | Code change | Persistence | Cost / account | Notes |
|---|---|---|---|---|
| A. SQLite on a host's persistent disk | None | Yes | Persistent disks are generally a paid feature on PaaS hosts — verify | Single instance; simplest; backups = file snapshots |
| B. PostgreSQL adapter + managed Postgres | New adapter + migrations (moderate) | Yes | Free tiers exist on some providers, but usually need a new account, or expire (verify current terms) | Best long-term fit for relational RBAC/billing |
| C. MongoDB adapter + new free M0 cluster in a **separate** Atlas project | Larger rewrite of data layer | Yes | Existing Atlas account, but a new project; must not touch ArungaStudio's cluster | Needs owner approval to use that account |
| D. Free PaaS instance with ephemeral disk + SQLite | None | **No** — data wiped on restart/redeploy | Free | Only acceptable as a clearly labelled demo; not production |

## Blockers (hosting-access check, 2026-12-23)

| Need | What exists | Why it doesn't suffice | Owner decision needed |
|---|---|---|---|
| A Node.js host for the single service | Render Free (existing ArungaStudio account, per blueprint §26.1). No Render CLI or API key on this machine; creating a service is a dashboard action | Render Free's filesystem is ephemeral: the SQLite file is wiped on restart, spin-down and redeploy, so all accounts and projects would be lost | Approve one of the database options (A–D), and either create the Render service yourself or let me drive the dashboard in the browser while you're signed in |
| Persistent production database | None for Dev Studio. ArungaStudio's Atlas M0 must not be used | Options A–C all involve cost, a new account or a new project, and B/C need a data-layer adapter | Choose A, B or C (or D as an explicitly labelled, data-losing demo) |
| Static hosting for the web app | Firebase CLI is signed in on this machine (ArungaStudio's account) | Static hosting can't run the API, and a separate API site breaks the first-party session cookie. Using ArungaStudio's Firebase project is out of bounds, and a new Firebase project only solves the static half | Not needed if the single-service model is used |

Nothing has been provisioned. No accounts, projects, services, databases or DNS records were created.

## Rollback
Each deploy is one git commit. Roll back by redeploying the previous commit. Schema migrations are forward-only and additive, so older code runs against a newer schema. A destructive migration would need a backup and an approved recovery plan first.
