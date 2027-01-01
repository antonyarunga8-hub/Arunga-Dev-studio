# User guide

## Your account

**Create an account** with a display name, an email address and a password of at least 12 characters. Email addresses are not verified yet.

**Sign in** on the same page. After too many attempts you need to wait a minute.

There is no password reset by email and no two-step sign-in yet, so keep your password in a password manager.

### Settings

- **Display name**
- **Accessibility and feedback**: reduced motion, sound and haptics (both off by default), and editor font size. The font size is stored for the planned editor.
- **Quiet hours**: a period in which notifications, sound and haptics are muted
- **Password**: changing it signs out your other devices
- **Signed-in devices**: every active session. Select **Revoke** to end one

**Notifications** shows messages inside the app. Nothing is sent by email.

## Organizations

An organization owns projects, members and an audit log. Whoever creates it becomes its owner.

### Invite someone

1. Open the organization and select **Members & invitations**.
2. Enter the person's email address, choose a role and select **Create invitation**.
3. Copy the link and send it yourself. It is shown only once, and the app sends no email.

The link works once, for 7 days, and only for an account with the invited email address. If you lose it, revoke the invitation and create another.

### Change or remove members

- Only an owner can make someone an owner, change an owner, or invite administrators.
- An organization always keeps at least one active owner.
- Removing someone also removes them from the organization's projects and withdraws their pending invitations.
- If they are the only owner of a project, an organization owner is asked to take over that project first.

### Audit log

Owners and administrators can see who did what, when, and whether it succeeded or was refused.

## Projects

- **Create** a project from the organization page if your role is owner, administrator or member. You become the project's owner.
- **Edit details** changes the name and description. If someone else saved first, you are asked to reload, so no change is silently lost.
- **Archive project** makes it read-only; **Restore project** reverses that. Select **Show archived** on the organization page to find it. Projects cannot be deleted.
- **Members** adds people who are already in the organization and sets their project role.
- **Your permissions** lists what you are allowed to do.

The **Workspace** panel says "IDE not available yet". Permissions such as `code.write` and `terminal.open` are defined for later phases; nothing uses them today.

## Platform administration

The **Admin** page appears only for accounts with a platform role.

- **Operations**: totals, errors, response time and the state of each subsystem
- **Request log**: recent API requests, without their contents. Select one for its details
- **Account access**: suspend or reinstate an account, with a reason. Administrators only

Suspending an account signs it out everywhere and withdraws its pending invitations.

See [Roles and permissions](roles-and-permissions.md) for the details.
