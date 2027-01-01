# Troubleshooting

## Starting

| Problem | What to do |
|---|---|
| Syntax error or unknown file extension `.ts` when the API starts | Check `node --version`. You need 23.6 or later |
| The port is already in use | Stop the other program, or change `API_PORT`. The web app's development server expects the API on port 4000 |
| `NODE_ENV must be one of…` | Use `development`, `test` or `production` |
| `Unsafe production configuration` | The message lists each setting to correct. For local work, use `NODE_ENV=development` |
| `WEB_DIST_PATH has no index.html` | Run `npm run build`, and check that the path is relative to `services/api` |

## Signing in and using the app

| Problem | What to do |
|---|---|
| `ORIGIN_REJECTED` | Add the web app's exact address, including its port, to `ALLOWED_ORIGINS` and restart the API |
| "Invalid email or password" | Check both. Suspended accounts see the same message |
| You forgot the password | There is no reset yet. In local development, register another account |
| 429, or too many attempts | Wait a minute |
| The **Admin** link is missing | The account has no platform role; see [a local administrator](getting-started.md#a-local-administrator) |
| An invitation link does not work | Sign in with the invited email address. The link may also be used, revoked or older than 7 days |
| A page shows "not found" for something that exists | Your account may not have access to it |

## MongoDB

| Problem | What to do |
|---|---|
| `NODE_ENV` or `MONGODB_DB_NAME must be set` | Set both explicitly; neither has a default with MongoDB |
| 503 `UNAVAILABLE` | The database cannot be reached. Check the network and the connection string |
| Atlas refuses the connection, often with a TLS error | Your current IP address may not be on the Atlas access list |
| Transactions are not supported | Use a replica set; a standalone server does not work |
| Startup asks for a database role | Start that release once with a temporary user that has `dbAdmin` |
| The migration tool refuses to start | Its message gives the reason. See [Databases](databases.md#move-data-from-sqlite-to-mongodb) |

## Reporting a problem

Include the request ID from the error message, what you did and what you expected. Leave out passwords, tokens and connection strings. Report security problems [privately](../../SECURITY.md).
