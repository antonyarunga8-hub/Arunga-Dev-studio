<p align="center">
  <img src="assets/brand/arunga-dev-studio-logo.png" alt="Arunga Dev Studio logo" width="360">
</p>

<h1 align="center">Arunga Dev Studio</h1>

<p align="center"><strong>Think. Build. Collaborate. Ship.</strong></p>

Arunga Dev Studio is a security-first developer platform. Today it provides accounts, organizations, projects, role-based access and audit history through a web app and an API. It is being built towards an integrated, cross-platform environment for AI-assisted software development, where teams plan, write, review and ship code in one place.

> **Status:** the platform foundation works and has been tested locally. The browser IDE, AI agents, code execution and Git integration are **planned, not built**. Nothing is deployed, and the project is not presented as ready for production. See [Implementation status](docs/IMPLEMENTATION_STATUS.md).

**Contents:** [Capabilities](#capabilities) · [Screenshots](#screenshots) · [Technology](#technology) · [Architecture](#architecture) · [Security](#security-and-reliability) · [Get started](#get-started) · [Database](#database-and-migration) · [Documentation](#documentation) · [Roadmap](#roadmap) · [Contributing](#contributing-and-licence)

## Capabilities

### Implemented and verified locally

- **Accounts and sessions:** registration, sign-in, password change, and a list of signed-in devices that can be revoked
- **Organizations:** members, roles, and single-use invitation links
- **Projects:** create, edit, archive and restore, with project members and roles
- **Access control:** five organization roles and six project roles, checked by the server
- **Audit log:** changes and refused actions, with the person, outcome and request ID
- **Administration:** platform health, request log, and account suspension
- **Settings and notifications:** accessibility options, quiet hours and in-app messages
- **API:** versioned routes with an OpenAPI description generated from the code
- **Storage:** SQLite or MongoDB behind one interface

### Implemented, needs further verification

- **MongoDB on Atlas:** the full test suite passes on a local MongoDB server, but the current code has not had a full run on Atlas
- **SQLite to MongoDB migration:** tested with generated data; no real data has been migrated
- **Production mode:** smoke-tested locally; never deployed

### In development

No further feature is partly built. The next phase, a browser IDE, has a [written plan](docs/PHASE_2_PLAN.md) and has not started.

### Planned

The browser IDE, AI-assisted development, isolated code execution, Git integration, live collaboration, and desktop and mobile apps. See the [roadmap](#roadmap).

## Screenshots

Taken from the real app running locally, with development records. Email addresses are hidden.

![Organization page with a project list, a new project form and the roadmap status](assets/screenshots/system/system-dashboard.jpg)

*Organization dashboard. The roadmap panel separates what works from what is planned.*

![Project page with details, members, the user's permissions and a Workspace panel reading IDE not available yet](assets/screenshots/projects/project-overview-and-permissions.jpg)

*Project page with members and permissions. The workspace is labelled as not available yet.*

![Operations page with usage figures, subsystem states, the request log and request details](assets/screenshots/administration/administration-operations.jpg)

*Platform administration: health, subsystem states and the request log.*

More screens are in the [visual overview](docs/VISUAL_OVERVIEW.md).

## Technology

| Area | Used |
|---|---|
| Language | TypeScript 5.9 |
| Runtime | Node.js 23.6 or later (developed on 26.15), which runs the API's TypeScript directly |
| Web app | React 19.3, Vite 8.4 |
| API | Express 5.3, Zod 4.6 for validation, Helmet 8.3 for security headers |
| Databases | SQLite through Node's built-in `node:sqlite`; MongoDB through the official driver 7.10 |
| Tests | Node's built-in test runner, Supertest 7.3, mongodb-memory-server 12.1 |
| Repository | npm workspaces |

## Architecture

```mermaid
flowchart LR
  W["Web app<br/>React + Vite"] -->|"/api/v1"| MW["Middleware<br/>security headers, limits, sessions"]
  MW --> R["Routes<br/>validation, CSRF, idempotency"]
  R --> M["Modules<br/>accounts, organizations, projects, admin"]
  M --> AC["Access checks"]
  AC --> P["Shared permissions"]
  W --> P
  M --> S["Store interface"]
  S --> SQ[("SQLite")]
  S --> MG[("MongoDB")]
  T["Migration tool"] --> MG
  SQ -->|"read-only"| T
```

| Part | Role |
|---|---|
| [`apps/web`](apps/web/) | The web app |
| [`services/api`](services/api/) | The API: accounts and sessions, organizations, projects, audit, administration |
| [`packages/permissions`](packages/permissions/) | Roles and permissions, shared by the web app and the API |
| [`packages/design-tokens`](packages/design-tokens/) | Brand colours |
| [`docs`](docs/) and [`architecture/decisions`](architecture/decisions/) | Documentation and recorded decisions |

- **Sign-in:** the web app uses an HttpOnly cookie with a CSRF token. Other clients can use bearer tokens.
- **Access:** each request is checked against the person's role in that organization or project, and the role is checked again when the change is saved.
- **Storage:** routes call one `Store` interface, so both databases follow the same rules. A change and its audit entry are saved together.
- **API description:** a running server publishes it at `/api/v1/openapi.json`.
- **Tests:** they cover the API, the permissions and the web client. The API tests can run on either database.

More detail is in [System architecture](docs/SYSTEM_ARCHITECTURE.md).

## Security and reliability

- Passwords are hashed with scrypt. Session and invitation tokens are stored only as hashes.
- Organizations are isolated from each other, and the tests check this.
- Requests that change data are validated, rate-limited and protected against cross-site forgery.
- Repeated create requests can be sent safely with an idempotency key, and edits detect conflicting changes.
- Production refuses to start with unsafe development settings.

**Arbitrary code execution is not enabled and must remain disabled until properly isolated execution infrastructure and security controls are implemented and verified.** Payments are also switched off in the code.

Known gaps include email verification, password reset, two-step sign-in, continuous integration and tested backups. See the [security overview](docs/guides/security.md) and the [threat model](docs/SECURITY_THREAT_MODEL.md).

## Get started

You need Git and Node.js 23.6 or later, which includes npm.

```powershell
git clone https://github.com/antonyarunga8-hub/Arunga-Dev-studio.git
cd Arunga-Dev-studio
npm install
Copy-Item .env.example .env
```

On macOS or Linux, use `cp .env.example .env`. Then start the API and the web app in two terminals:

```powershell
npm run dev:api
```

```powershell
npm run dev:web
```

Open <http://localhost:5173> and create an account. The example settings use a local SQLite file, so there is no database to set up. Never commit `.env`.

| Command | What it does |
|---|---|
| `npm run typecheck` | Checks types |
| `npm test` | Runs the tests, using SQLite |
| `npm run build` | Builds the web app for production |
| `npm run verify` | All three |

[Getting started](docs/guides/getting-started.md) explains every setting, local administrator accounts and a first change. Production settings are in [Deployment and infrastructure](docs/DEPLOYMENT_AND_INFRASTRUCTURE.md).

## Database and migration

SQLite is the default. To use MongoDB, set `DATABASE_DRIVER`, `MONGODB_URI`, `MONGODB_DB_NAME` and `NODE_ENV`.

The migration tool copies a SQLite database to MongoDB:

- A **dry run** makes the checks and writes nothing.
- **Checks before writing** cover every table. The tool refuses a target that already has documents.
- **Conflicts stop it:** it never overwrites or deletes anything in the target.
- **Resume** finishes an interrupted run by adding only what is missing.

Follow [Databases](docs/guides/databases.md) for the steps. [SQLite → MongoDB migration](docs/MONGODB_MIGRATION.md) has the design, limits and test results.

## Documentation

| Guides | Reference |
|---|---|
| [All guides](docs/guides/README.md) | [Implementation status](docs/IMPLEMENTATION_STATUS.md) |
| [Getting started](docs/guides/getting-started.md) | [System architecture](docs/SYSTEM_ARCHITECTURE.md) |
| [User guide](docs/guides/user-guide.md) | [API specification](docs/API_SPECIFICATION.md) |
| [Roles and permissions](docs/guides/roles-and-permissions.md) | [Database schema](docs/DATABASE_SCHEMA.md) |
| [Databases](docs/guides/databases.md) | [MongoDB migration](docs/MONGODB_MIGRATION.md) |
| [API usage](docs/guides/api-usage.md) | [Threat model](docs/SECURITY_THREAT_MODEL.md) |
| [Security overview](docs/guides/security.md) | [Test strategy](docs/TEST_STRATEGY.md) |
| [Platforms](docs/guides/platforms.md) | [Deployment and infrastructure](docs/DEPLOYMENT_AND_INFRASTRUCTURE.md) |
| [Troubleshooting](docs/guides/troubleshooting.md) | [Requirements traceability](docs/REQUIREMENTS_TRACEABILITY.md) and [matrix](docs/REQUIREMENTS_IMPLEMENTATION_MATRIX.md) |
| [Visual overview](docs/VISUAL_OVERVIEW.md) | [Costs and dependencies](docs/COST_AND_DEPENDENCY_REGISTER.md), [initial audit](docs/IMPLEMENTATION_AUDIT.md) |

## Roadmap

| Area | Status |
|---|---|
| Platform foundation | Implemented, verified locally |
| Browser development environment; workspaces and files | Planned next ([Phase 2 plan](docs/PHASE_2_PLAN.md)) |
| AI-assisted development, code review and test generation | Planned |
| Secure terminal and build workflows | Planned; needs isolated execution first |
| Git and GitHub integration | Planned |
| Live collaboration and developer network | Planned |
| Windows, macOS and Linux apps | Planned |
| Android and iOS apps | Planned |
| Billing and connectors; production hardening | Planned |

The web app remains a first-class platform throughout. There are no dates: several phases need approvals, accounts or infrastructure that do not exist yet.

## Contributing and licence

Read [Contributing](CONTRIBUTING.md) before proposing a change, and report vulnerabilities through the [security policy](SECURITY.md).

No licence has been chosen for this repository. Until one is added, no permission to use, copy, modify or distribute the code is granted beyond what GitHub's terms allow.

Arunga Dev Studio is separate from the ArungaStudio website and shares none of its services.
