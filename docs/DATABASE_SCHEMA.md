# Database Schema

Engine: SQLite via `node:sqlite` (ADR-0003). Source of truth: `services/api/src/db/migrations.ts` (migration 1 `platform_foundation`). Forward-only migrations tracked in `schema_migrations`. Timestamps are ISO-8601 UTC strings. IDs are UUIDv4.

| Table | Tenant/owner key | Key fields | Uniqueness / indexes | Access policy | Retention | Audit |
|---|---|---|---|---|---|---|
| `users` | self | email (NOCASE), display_name, password_hash (scrypt), platform_role, settings_json, status | email unique | Self via `/users/me`; admins see email only in admin views | Until account deletion (workflow NOT_STARTED) | register, update |
| `sessions` | user_id | token_hash (SHA-256), csrf_token, user_agent, ip, expires_at, revoked_at | token_hash unique; idx user_id | Owner lists/revokes own | Revoked/expired rows kept (cleanup job PROPOSED) | login, logout, revoke |
| `organizations` | id | name, slug, status, version | slug unique | Members only | Indefinite | create, update |
| `org_members` | org_id | user_id, role ∈ owner/admin/member/billing/viewer | PK(org_id,user_id); idx user_id | Members read; `org.member.manage` writes | Deleted on removal | role_change, remove |
| `projects` | org_id | name, slug, description, status active/archived, version | UNIQUE(org_id, slug); idx org_id | Project members + org owner/admin | Archive only (hard delete NOT_STARTED) | create, update, archive |
| `project_members` | project_id | user_id, role ∈ owner/lead/developer/reviewer/stakeholder/partner | PK; idx user_id | `project.read`; `project.member.manage` writes | Deleted on removal | add, role_change, remove |
| `invitations` | org_id | email, org_role, project_id?, project_role?, token_hash, status, expires_at | token_hash unique; idx org_id | `org.invite`; invitee by email | Kept as history | create, revoke, accept |
| `audit_events` | org_id (nullable for platform events) | actor, action, outcome success/denied/failure, target, request_id, ip, metadata_json (redacted) | idx (org_id, occurred_at), occurred_at | `audit.read` per org; platform admins all | 1 year | — (is the audit) |
| `notifications` | user_id | kind, title, body, link, read_at | idx (user_id, created_at) | Recipient only | Indefinite (pruning PROPOSED) | — |
| `request_log` | — | request_id, method, route, status, duration_ms, user_id, error_code, ip | idx occurred_at, request_id | Platform roles only | 30 days, at most 100,000 rows after each purge | — |
| `idempotency_keys` | user_id | key, method, path, request_hash, status, response_json | PK(user_id, key) | Internal; status 0 = request in progress | 48 hours | — |

Retention is enforced by the server when it starts and every hour (`RETENTION_DAYS` and `REQUEST_LOG_MAX_ROWS` in `store/types.ts`), with both databases.

Entities from blueprint §16 not yet present (Workspaces, ProjectFiles, AgentRuns, UsageRecords, …) will be added by new migrations in their phases.
