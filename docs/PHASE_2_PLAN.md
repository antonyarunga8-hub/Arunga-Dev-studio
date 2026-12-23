# Phase 2 Plan — Browser IDE foundation

Source: blueprint §5.1, §13, §15 (units 4–5), §16 (Workspaces, WorkspaceSessions, ProjectFiles), §17 (Workspaces API), directive Phase 2. **Execution is explicitly out of scope**: the IDE edits and persists real files, and build/run/terminal stay labelled "unavailable" until Phase 4 provides isolation.

## Exit criterion
Users can open a project workspace, create/edit/rename/delete/search real files, and have them persist server-side with history, under the existing RBAC and tenant isolation.

## Work items (priority order)

| # | Item | Requirement | Backend | Frontend | Permission | Tests |
|---|---|---|---|---|---|---|
| 1 | Workspace model + API | R-200 | Migration 2: `workspaces` (project_id, name, status, version), `workspace_files` (path, content, size, sha256, version, updated_by), `file_revisions` | — | `code.read` / `code.write` | CRUD + cross-tenant + permission tests |
| 2 | File operations with optimistic concurrency | R-200 | `GET/PUT/PATCH(rename)/DELETE /workspaces/:id/files/*path`; path normalisation (no `..`, no absolute paths, size and count limits); `If-Match` version | — | `code.write` | Path-traversal, size-limit, version-conflict tests |
| 3 | Storage strategy | R-200 | Content in DB up to a limit (e.g. 1 MB/file) behind a `FileStore` interface; object storage adapter later (needs approval) | — | — | Interface contract tests |
| 4 | Monaco editor, tabs, explorer tree | R-200 | — | Monaco (MIT) lazy-loaded; tree with keyboard navigation; dirty-state tracking | UI hides write controls without `code.write` | Playwright: open → edit → save → reload persists |
| 5 | Search across files | R-200 | `GET /workspaces/:id/search?q=` (literal + regex with timeout and size caps) | Search panel | `code.read` | ReDoS/limit tests |
| 6 | Command palette + editor preferences | R-200, §24 | Uses existing `/users/me` settings | Palette, font size, theme | — | Keyboard a11y test |
| 7 | In-browser diagnostics for JS/TS/JSON/CSS/HTML | R-201 | — | Monaco's built-in language workers (no server execution) | — | Tier C/B entries in the language matrix |
| 8 | File revision history + restore | R-200 | Revisions table; restore creates a new revision (never destructive) | History panel | `code.write` | Restore tests |
| 9 | Project import from a .zip upload | R-200 | Upload limits, zip-slip protection, type allow-list, no execution | Import dialog | `code.write` | Malicious zip tests |
| 10 | Terminal/build/run panels shown as "Unavailable — requires isolated execution (Phase 4)" | R-202 | — | Disabled panels with explanation | — | Visual check |
| 11 | Docs: TECHNOLOGY_AND_LANGUAGE_MATRIX, UX_AND_PLATFORM_EXPERIENCE | §34 | — | — | — | — |
| 12 | Playwright E2E harness for journeys 1–6 | §25 | — | — | — | CI once a CI provider is approved |

## Dependencies and approvals
- None required for items 1–8 and 10–12. Object storage (item 3, later) and any hosted LSP/execution need approval.
- Git (R-203) foundations wait for Phase 5's GitHub App decision; local revision history (item 8) covers history meanwhile.
