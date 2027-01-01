# System Architecture

Describes what exists as of 2027-01-01. Planned components are marked **(planned)**.

## Overview

```mermaid
flowchart LR
  subgraph Clients
    W["apps/web<br/>React 19 + Vite 8"]
    M["Mobile companion<br/>(planned, Expo)"]
    D["Desktop IDE<br/>(planned, Tauri 2)"]
  end
  subgraph API["services/api — Express 5, TypeScript on Node 26"]
    MW["Middleware: request ID · helmet · request log · rate limit · JSON · origin guard · session"]
    R["Route registry<br/>validation · auth · CSRF · idempotency"]
    MOD["Modules: auth · users/notifications · organizations/invitations/audit · projects · admin/health"]
    AC["access.ts — RBAC + tenant checks"]
    ST["Store interface — store/types.ts"]
  end
  P["packages/permissions"]
  DB[("SQLite via node:sqlite<br/>default, migrations")]
  MDB[("MongoDB<br/>hosted use")]
  W -- "/api/v1 (cookie + CSRF)" --> MW --> R --> MOD --> AC
  M -. bearer .-> MW
  D -. bearer .-> MW
  AC --> P
  W --> P
  MOD --> ST
  ST --> DB
  ST --> MDB
  EXEC["Execution workers (planned)"]:::planned
  AI["AI orchestrator (planned)"]:::planned
  GH["GitHub App (planned)"]:::planned
  classDef planned stroke-dasharray: 4 4;
```

## Request lifecycle
1. `requestContext` assigns/accepts `X-Request-Id`.
2. `helmet` sets security headers. `requestLog` registers a finish hook that stores method, matched route, status, duration, user and error code of API requests (never bodies). What it stores is limited, because anyone can send requests.
3. Rate limiters (general, then auth-specific paths).
4. JSON body parser (100 kB limit) → `originGuard` (state-changing requests from non-allow-listed origins rejected) → `loadSession` (cookie or bearer; hashed token lookup).
5. Route wrapper (`lib/route.ts`): auth mode, CSRF for cookie sessions, Zod validation of body/query, optional idempotency (the key is claimed before the handler runs; the handler saves its answer with its change, using `replayOf`).
6. Handler: resolves resource access via `modules/access.ts`, performs the change. Its audit events and notifications are saved in the same transaction (`Effects` in `store/types.ts`).
7. `errorHandler` produces `{ error: { code, message, requestId, details? } }`. Database outages become 503 `UNAVAILABLE`.

## Module boundaries (blueprint §15 mapping)

| Blueprint unit | Current module | State |
|---|---|---|
| 1 Identity & auth | `modules/auth.ts` | Implemented |
| 2 Organizations & membership | `modules/organizations.ts` | Implemented |
| 3 Project management | `modules/projects.ts` | Implemented (core) |
| 11 Messaging & notifications | `modules/users.ts` (in-app notifications) | Partial |
| 19 Admin & audit | `modules/admin.ts`, `modules/audit.ts` | Implemented (Phase 1 views) |
| 4–10, 12–18, 20 | — | Not started |

Modules share one process and database for now (ADR-0001, blueprint §4.2 "modular before microservices"). Execution and AI workloads will be separate processes by design — never inside the API process.

## Configuration
`services/api/src/config.ts`, from environment (`.env.example`). Payments are hard-disabled in code.

## Running locally
See [Getting started](guides/getting-started.md). The two databases are described in [MONGODB_MIGRATION.md](MONGODB_MIGRATION.md).
