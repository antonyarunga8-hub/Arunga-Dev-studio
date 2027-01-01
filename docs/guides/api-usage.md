# API usage

All routes start with `/api/v1`. The full reference is the [API specification](../API_SPECIFICATION.md). A running server also describes its routes in OpenAPI format at `/api/v1/openapi.json`, and [a copy](../openapi.json) is in this repository. There is no interactive API page yet.

## Check the server

```bash
curl http://localhost:4000/api/v1/health/ready
```

## Sign in

**Web clients** use an HttpOnly cookie. Requests that change data must also send the `X-CSRF-Token` header, whose value comes from the sign-in response or `GET /auth/session`. Their origin must be listed in `ALLOWED_ORIGINS`.

**Other clients** ask for a token by sending `"client": "mobile"` or `"desktop"`:

```bash
curl -X POST http://localhost:4000/api/v1/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"<email>","password":"<password>","client":"desktop"}'
```

Send the returned `accessToken` with each request:

```bash
curl http://localhost:4000/api/v1/organizations \
  -H "Authorization: Bearer <accessToken>"
```

Treat the token like a password. End the session with `POST /auth/logout`.

## Create a project safely

An `Idempotency-Key` lets you repeat a request without creating a duplicate. Use a new key for each new project, and the same key when retrying:

```bash
curl -X POST http://localhost:4000/api/v1/projects \
  -H "Authorization: Bearer <accessToken>" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: <unique value>" \
  -d '{"orgId":"<organization id>","name":"<name>","description":"<description>"}'
```

## Update without overwriting others

Edits to organizations and projects include the `version` you last read. If someone changed the record since, the answer is `409 VERSION_CONFLICT`: read it again, then retry.

## Errors

Every error has the same form:

```json
{ "error": { "code": "NOT_FOUND", "message": "…", "requestId": "…" } }
```

Quote the `requestId` when reporting a problem; an administrator can look it up in the request log.

| Status | Meaning |
|---|---|
| 401 | Not signed in, or the session ended |
| 403 | Not allowed, or the CSRF token or origin is wrong |
| 404 | Does not exist, or you may not see it |
| 409 | Conflict with existing data or a newer version |
| 400, 422 | The request is not valid |
| 429 | Too many requests; wait for the time in `Retry-After` |
| 503 | The database cannot be reached; retry later |

Limits per IP address: 10 requests a minute for sign-in routes and 600 for the rest. Request bodies may be up to 100 kB.
