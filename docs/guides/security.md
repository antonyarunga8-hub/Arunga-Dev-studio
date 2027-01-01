# Security overview

This is a summary. The [threat model](../SECURITY_THREAT_MODEL.md) lists each threat, control, test and remaining risk. To report a vulnerability, follow the [security policy](../../SECURITY.md).

## What protects the platform

- **Passwords** are hashed with scrypt and must have at least 12 characters.
- **Sessions** use HttpOnly cookies, which are also Secure in production. Only hashes of session and invitation tokens are stored.
- **Requests that change data** need a CSRF token and an allowed origin when a cookie is used.
- **Permissions** are checked by the server on every request, and again in the same transaction as the change.
- **Organizations** are isolated from each other. What you may not see looks as if it does not exist.
- **Audit entries** are saved together with the change, or neither is saved.
- **Limits** apply to request rates, request sizes and the stored request log.
- **Production** refuses to start with development defaults.

## Code execution is off

Arbitrary code execution is not enabled. It must remain disabled until properly isolated execution infrastructure and security controls are implemented and verified. Terminals, builds and AI runs are not available for the same reason.

Payments are also switched off in the code.

## Known gaps

- No email verification, password reset, two-step sign-in or account lockout
- Rate limits are counted per server process, so they suit a single instance
- No continuous integration, and no automated dependency or secret scanning
- No tested backup and restore

The platform is not deployed and is not presented as ready for production.

## For contributors

- Never commit `.env`, `.env.test`, database files, credentials or connection strings.
- Never log passwords, tokens or request bodies.
- Add a test that another organization cannot reach each new route.
