# Cost and Dependency Register

Date: 2026-12-23. **No spending has occurred and no accounts have been created.** Prices are deliberately not stated as facts: each must be checked on the provider's pricing page on the day of the decision and recorded here with the date and URL.

## Currently used (all free, local)

| Dependency | Purpose | Licence | Cost | Approval |
|---|---|---|---|---|
| Node.js 26 (incl. `node:sqlite`, `node:test`) | API runtime, DB, tests | MIT | 0 | n/a |
| express 5, helmet 8, zod 4 | HTTP, headers, validation | MIT | 0 | n/a |
| mongodb 7 (driver); mongodb-memory-server 12 (tests only) | MongoDB storage and its tests | Apache-2.0 / MIT | 0 | n/a |
| React 19, Vite 8, @vitejs/plugin-react 6 | Web app | MIT | 0 | n/a |
| TypeScript 5.9, supertest | Type checking, API tests | Apache-2.0 / MIT | 0 | n/a |

`npm audit` reported 0 known vulnerabilities on 2026-12-30, after `mongodb` was upgraded from 6.22.0 to 7.10.1 (CVE-2026-126837, critical, and CVE-2026-126835; neither is fixed in version 6). `mongodb-memory-server` was upgraded to 12.1.0 for the same reason.

## Required for later phases (each needs owner approval)

| Dependency | Why | Alternatives | Free option exists? | Security notes | Status |
|---|---|---|---|---|---|
| Production database for Dev Studio (separate from ArungaStudio's M0) | Hosted persistence | Managed Postgres; separate MongoDB Atlas project; SQLite on persistent volume | Several providers have free tiers — verify limits | Encryption at rest, backups, network allow-list | PROPOSED |
| API hosting | Run services/api | Render, Fly.io, Railway, a VPS | Render Free has cold starts + ephemeral disk (unsuitable for SQLite) | TLS, secrets injection | PROPOSED |
| Web hosting | Serve apps/web | Firebase Hosting (new site), Cloudflare Pages, Netlify | Yes | CSP headers | PROPOSED |
| Redis / Valkey | Shared rate limiting, presence, queues | Postgres-backed queues | Some free tiers | Auth + TLS | PROPOSED (needed at >1 instance) |
| Object storage | Project files, artifacts | S3-compatible (R2, B2, S3), Firebase Storage (new bucket) | Free tiers exist | Signed URLs, per-tenant prefixes | PROPOSED (Phase 2) |
| Execution workers (OCI / Firecracker) | Isolated code execution | Self-hosted Docker+gVisor, Fly Machines, managed sandboxes | Unlikely at useful scale | Critical: isolation, egress control | PROPOSED (Phase 4) |
| AI model providers | Agents, Master Prompt | Anthropic, OpenAI, Google, open models | Pay-per-token | Data-usage terms; disclosure | PROPOSED (Phase 3) |
| Email provider | Invitations, verification, recovery | Resend, Postmark, SES, SendGrid | Limited free tiers | SPF/DKIM — involves DNS (approval) | PROPOSED |
| GitHub App | Repo integration | — | Free to register | Private key in secrets manager | PROPOSED (Phase 5) |
| Expo EAS, Apple Developer Program, Google Play Console | Mobile builds/stores | Local builds (needs Xcode/Android SDK) | Apple and Google programs have fees — verify | Signing keys custody | PROPOSED (Phase 8) |
| Observability backend | Traces, metrics, errors | Grafana Cloud, Sentry, self-hosted OTel collector | Free tiers exist | PII scrubbing | PROPOSED (Phase 10) |
| Secrets manager | BYOK, provider keys | Cloud KMS/Secret Manager, Doppler, Vault | Varies | Envelope encryption | PROPOSED (Phase 9) |
| Payment providers (Daraja, Stripe, PayPal, Flutterwave, Pesapal) | Sandbox connectors only | — | Sandboxes free | Live mode stays disabled | PROPOSED; live activation DEFERRED_WITH_APPROVAL |
