# Roles and permissions

The server checks permissions on every request. The web app uses them only to decide which controls to show. The definitions are in [`packages/permissions`](../../packages/permissions/).

## Organization roles

| Role | Can do |
|---|---|
| owner | Everything in the organization and all its projects |
| admin | The same, except managing billing, inviting administrators, and granting or changing ownership |
| member | See the organization, create projects, and open projects they belong to |
| billing | See the organization. Billing permissions are reserved; there are no billing features yet |
| viewer | See the organization, and open projects they belong to |

## Project roles

Organization owners and administrators have full access to every project without a project role. Everyone else needs one.

| Role | Works today | Reserved for later phases |
|---|---|---|
| owner | View, edit, archive, restore, manage members | All project permissions |
| lead | View, edit, archive, restore, manage members | All except deleting the project |
| developer | View | Read, write and run code; terminal; AI runs; commit and push; create deployments |
| reviewer | View | Read code and Git history; approve AI changes |
| stakeholder | View | None |
| partner | View | Read and write code; read Git history and commit; AI runs |

Writing code never includes approving a deployment. Project roles count only while the person belongs to the organization.

## Platform roles

| Role | Can do |
|---|---|
| platform_admin | See health, the request log, audit events and accounts; suspend and reinstate accounts |
| support_engineer | See health and the request log, without audit events |

Platform roles are granted with the `grant-role` command, which writes an audit event. See [Getting started](getting-started.md#a-local-administrator).

## What a refused person sees

- **404 Not found** for organizations and projects they cannot see, so their existence is not revealed
- **403 Forbidden** when they can see it but may not do that action
