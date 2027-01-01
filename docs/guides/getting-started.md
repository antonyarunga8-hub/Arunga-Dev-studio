# Getting started

## Prerequisites

- Node.js 23.6 or later (developed on 26.15). The API runs TypeScript directly in Node, so older versions do not work.
- npm, which comes with Node.js.
- Git.

No database server is needed: local development uses a SQLite file.

## Install and run

```powershell
git clone https://github.com/antonyarunga8-hub/Arunga-Dev-studio.git
cd Arunga-Dev-studio
npm install
Copy-Item .env.example .env
```

On macOS or Linux, use `cp .env.example .env` for the last step.

Start the API and the web app in two terminals:

```powershell
npm run dev:api
```

```powershell
npm run dev:web
```

Open <http://localhost:5173>. The web app passes `/api` requests to the API on port 4000. Create an account, then your first organization and project.

## Settings

The API reads `.env` in the repository root. Never commit that file.

| Variable | Default | Purpose |
|---|---|---|
| `NODE_ENV` | `development` | `development`, `test` or `production`; any other value is refused |
| `API_PORT` | `4000` | Port of the API. `PORT` takes precedence when a host sets it |
| `ALLOWED_ORIGINS` | `http://localhost:5173` | Web origins that may change data, separated by commas |
| `DATABASE_DRIVER` | `sqlite` | `sqlite` or `mongodb` |
| `DATABASE_PATH` | `./data/dev-studio.sqlite` | SQLite file, relative to `services/api` |
| `MONGODB_URI`, `MONGODB_DB_NAME` | none | Needed with MongoDB; see [Databases](databases.md) |
| `SESSION_TTL_DAYS` | `14` | Session lifetime, 1–365 days |
| `PLATFORM_ADMIN_EMAILS` | none | Local and test use only; see below |
| `TRUST_PROXY` | `0`, or `1` in production | Number of reverse proxies in front of the API, 0–10 |
| `WEB_DIST_PATH` | none | Folder of the built web app, when the API should serve it |

`ENABLE_PAYMENTS` is ignored: payments are switched off in the code.

### A local administrator

Put a test email address in `PLATFORM_ADMIN_EMAILS`, restart the API, then register with that address. Production ignores this setting. There, and for an account that already exists, run:

```powershell
npm run grant-role -w @arunga/api -- <email> platform_admin
```

## Commands

Run these from the repository root.

| Command | What it does |
|---|---|
| `npm run typecheck` | Checks types in every workspace |
| `npm test` | Runs all tests; the API tests use SQLite |
| `npm run build` | Builds the web app into `apps/web/dist` |
| `npm run verify` | All three of the above |
| `npm run openapi -w @arunga/api` | Updates `docs/openapi.json` from the routes |
| `npm run test:mongodb -w @arunga/api` | Runs the API tests on MongoDB. Read [the notes on test databases](../MONGODB_MIGRATION.md) first: the test database is emptied |

## Try the production build locally

One Node process can serve both the API and the built web app. To try this in development mode:

```powershell
npm run build
$env:WEB_DIST_PATH='../../apps/web/dist'; $env:ALLOWED_ORIGINS='http://localhost:4000'; npm start
```

Then open <http://localhost:4000>. Real production settings are in [Deployment and infrastructure](../DEPLOYMENT_AND_INFRASTRUCTURE.md). Nothing is deployed yet.

## Your first change

1. Read [Contributing](../../CONTRIBUTING.md) and the [architecture](../SYSTEM_ARCHITECTURE.md).
2. Find the code:
   - `apps/web/src/pages/`: screens
   - `services/api/src/modules/`: API routes
   - `services/api/src/store/`: database access, for SQLite and MongoDB
   - `packages/permissions/`: roles and permissions, shared by both
3. Add routes with `route()` and check access with `requireOrg` or `requireProject`. Pass the `by` value they return to the change, so the role is checked again when it is saved.
4. Implement store changes for both databases, and add tests.
5. Run `npm run verify`.
