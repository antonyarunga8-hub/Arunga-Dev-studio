# Arunga Dev Studio

**Think. Build. Collaborate. Ship.** — an AI-native software engineering ecosystem (IDE, Master Prompt, mobile Companion).

> **Current state (2026-12-23):** Phase 0 (architecture) and Phase 1 (platform foundation) are implemented and verified **locally**. The IDE, AI agents, execution, GitHub, collaboration, desktop and mobile apps are **not built yet**. See [`docs/IMPLEMENTATION_STATUS.md`](docs/IMPLEMENTATION_STATUS.md). This product is separate from the ArungaStudio website and does not use its Firebase, Render or MongoDB resources.

## What works today
Accounts and sessions (cookie + CSRF for web, bearer for native clients), organizations, role-based access control with tenant isolation, invitations, projects and project members, audit log, in-app notifications, user settings (sound/haptics off by default, quiet hours, reduced motion), and a platform admin console with request tracing — all backed by a real database and covered by automated tests.

## Repository layout
```
apps/web/              React 19 + Vite 8 web app
services/api/          Express 5 API (TypeScript run natively by Node 26), SQLite, tests
packages/permissions/  Shared RBAC definitions + tests
packages/design-tokens Brand colour tokens (CSS + TS)
docs/                  Audit, traceability, architecture, schema, API, threat model, cost register
architecture/decisions ADRs
```

## Requirements
Node.js ≥ 23.6 (developed on 26.15). npm.

## Run locally
```powershell
npm install
Copy-Item .env.example .env   # then set PLATFORM_ADMIN_EMAILS if you want an admin account
npm run dev:api               # http://localhost:4000  (SQLite file in services/api/data/)
npm run dev:web               # http://localhost:5173  (proxies /api to :4000)
```
If you run the web app on another port, add that origin to `ALLOWED_ORIGINS`.

For a local admin account, put your test email in `PLATFORM_ADMIN_EMAILS` in `.env`, then register with it. Any email listed in `PLATFORM_ADMIN_EMAILS` receives the platform-admin role when it registers — **local/test only; ignored in production**. In production grant roles with `npm run grant-role -w @arunga/api -- <email> platform_admin`.

## Production mode
One Node process serves both the API and the built web app (same origin, so the session cookie stays first-party):
```powershell
npm run build
$env:NODE_ENV='production'; $env:DATABASE_PATH='<persistent path>'; $env:ALLOWED_ORIGINS='https://<your site>'; $env:WEB_DIST_PATH='../../apps/web/dist'; npm start
```
Production refuses to start with development defaults, and the server refuses to start with an unknown `NODE_ENV` or an invalid numeric setting.

## Verify
```powershell
npm run verify    # typecheck all workspaces, run all tests, build the web app
```

## Key documents
[Audit](docs/IMPLEMENTATION_AUDIT.md) · [Traceability](docs/REQUIREMENTS_TRACEABILITY.md) · [Architecture](docs/SYSTEM_ARCHITECTURE.md) · [API](docs/API_SPECIFICATION.md) · [Schema](docs/DATABASE_SCHEMA.md) · [Threat model](docs/SECURITY_THREAT_MODEL.md) · [Costs & dependencies](docs/COST_AND_DEPENDENCY_REGISTER.md) · [Tests](docs/TEST_STRATEGY.md) · [Requirements matrix](docs/REQUIREMENTS_IMPLEMENTATION_MATRIX.md) · [Phase 2 plan](docs/PHASE_2_PLAN.md) · [Deployment](docs/DEPLOYMENT_AND_INFRASTRUCTURE.md)
