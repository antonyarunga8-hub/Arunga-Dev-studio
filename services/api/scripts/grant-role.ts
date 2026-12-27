// Operator tool: grant or revoke a platform role directly in the database.
// Usage: node scripts/grant-role.ts <email> <platform_admin|support_engineer|none>
// Run with the same environment as the server (DATABASE_DRIVER plus DATABASE_PATH
// or MONGODB_URI), e.g. from the host's shell or locally with the production
// variables exported for that one command.
import { loadConfig } from '../src/config.ts';
import { createStore } from '../src/store/index.ts';
import { newId, nowIso } from '../src/lib/crypto.ts';

const [email, role] = process.argv.slice(2);
if (!email || !['platform_admin', 'support_engineer', 'none'].includes(role ?? '')) {
  console.error('Usage: node scripts/grant-role.ts <email> <platform_admin|support_engineer|none>');
  process.exit(2);
}
const store = await createStore(loadConfig());
try {
  const user = await store.getUserByEmail(email.toLowerCase());
  if (!user) {
    console.error('No user with that email. They must register first.');
    process.exitCode = 1;
  } else {
    const next = role === 'none' ? null : role;
    await store.setPlatformRole(user.id, next, nowIso());
    await store.insertAudit({
      id: newId(), occurred_at: nowIso(), actor_user_id: null, org_id: null, project_id: null, action: 'platform.role.change',
      target_type: 'user', target_id: user.id, outcome: 'success', request_id: null, ip: 'cli',
      metadata_json: JSON.stringify({ from: user.platform_role, to: next, via: 'grant-role script' }),
    });
    console.log(`Platform role for user ${user.id} set to ${next ?? 'none'} (${store.driver}).`);
  }
} finally {
  await store.close();
}
