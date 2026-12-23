# Contributing

1. Every change maps to a requirement ID in `docs/REQUIREMENTS_TRACEABILITY.md`; update its status and evidence in the same change.
2. New API routes use `route()` from `services/api/src/lib/route.ts` (validation, auth, CSRF, OpenAPI) and resolve access through `modules/access.ts`. Add a cross-tenant negative test.
3. Mutations write an audit event. Never log or audit secrets, passwords, tokens or request bodies.
4. Schema changes are new numbered migrations; never edit an applied one. Destructive migrations need owner approval and a tested recovery plan.
5. Run `npm run verify` before proposing a change. Report real results only.
6. Do not add paid services, external accounts, DNS changes, payment activation or production deployments without written owner approval.
7. Significant decisions get an ADR in `architecture/decisions/`.
