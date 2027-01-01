# Visual overview

These screenshots come from the real app, running locally on a copy of the development database on 2027-01-01. They are 1440 × 1000 JPEG images.

- The organizations, projects and figures are local development records, not customers or production use.
- Email addresses were replaced with "email hidden" in the page just before capture. Nothing else was changed.
- For the administration view, the account was given the administrator role in that database copy, using the project's `grant-role` command.

## Authentication

![Sign-in page with email and password fields beside the Arunga Dev Studio headline](../assets/screenshots/authentication/authentication-sign-in.jpg)

*Signing in.*

![Create your account form with display name, email and password fields](../assets/screenshots/authentication/authentication-create-account.jpg)

*Creating an account. Passwords need at least 12 characters.*

## Organization dashboard

![Organization page with a project list, a new project form and the roadmap status](../assets/screenshots/system/system-dashboard.jpg)

*An organization's home page. The roadmap panel separates what works from what is planned.*

## Members and invitations

![Members table with a role selector, an invitation form and an empty invitations list](../assets/screenshots/organisation/organisation-members-and-invitations.jpg)

*Managing members and roles. No invitations had been sent.*

## Audit log

![Audit log table listing a project creation and an organization creation, both successful](../assets/screenshots/organisation/organisation-audit-log.jpg)

*Each change is recorded with its actor, outcome and request ID.*

## Project

![Project page with details, members, the user's permissions and a Workspace panel reading IDE not available yet](../assets/screenshots/projects/project-overview-and-permissions.jpg)

*A project's details, members and permissions. Code, terminal, AI, Git and deployment permissions are defined for later phases; those features do not exist yet.*

## Account settings

![Settings page with accessibility options, quiet hours, password change and signed-in devices](../assets/screenshots/settings/account-settings.jpg)

*Preferences, password and active sessions.*

## Administration

![Operations page with usage figures, subsystem states, the request log and request details](../assets/screenshots/administration/administration-operations.jpg)

*Platform health and the request log. Subsystems that are not built are shown as "not implemented".*

## Not shown

- **API documentation:** the server publishes an OpenAPI document but has no documentation page to show.
- **IDE, AI, terminal, Git, desktop and mobile features:** they are not built.

## Brand files

| File | Use |
|---|---|
| [`arunga-dev-studio-logo-original.jpg`](../assets/brand/arunga-dev-studio-logo-original.jpg) | The approved logo as supplied, 1024 × 1024. Do not edit |
| [`arunga-dev-studio-logo.png`](../assets/brand/arunga-dev-studio-logo.png) | Logo with wordmark, cropped, for documents |
| [`arunga-dev-studio-mark.png`](../assets/brand/arunga-dev-studio-mark.png) | Mark only, for small spaces |
| [`icon-192.png`](../apps/web/public/icon-192.png) | App header and browser icon |

The PNG files are crops of the original on its navy background. Keep the clear space around the mark, and do not stretch or recolour it.

| Colour | Value |
|---|---|
| Deep navy | `#081426` |
| Navy blue | `#102B50` |
| Electric blue | `#287BFA` |
| Light blue | `#A8D5FF` |
| Off-white | `#F4F7FC` |
| Teal | `#0D9B91` |
