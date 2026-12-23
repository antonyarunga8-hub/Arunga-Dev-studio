// Operator tool: grant or revoke a platform role directly in the database.
// Usage: node scripts/grant-role.ts <email> <platform_admin|support_engineer|none>
// Run on the host with DATABASE_PATH pointing at the production database.
import { loadConfig } from '../src/config.ts';
import { openDatabase, one, run } from '../src/db/database.ts';
import { newId, nowIso } from '../src/lib/crypto.ts';

const [email, role] = process.argv.slice(2);
if (!email || !['platform_admin', 'support_engineer', 'none'].includes(role ?? '')) {
  console.error('Usage: node scripts/grant-role.ts <email> <platform_admin|support_engineer|none>');
  process.exit(2);
}
const config = loadConfig();
const db = openDatabase(config.databasePath);
const user = one<{ id: string; platform_role: string | null }>(db, 'SELECT id, platform_role FROM users WHERE email = ?', email.toLowerCase());
if (!user) {
  console.error('No user with that email. They must register first.');
  process.exit(1);
}
const next = role === 'none' ? null : role;
run(db, 'UPDATE users SET platform_role = ?, updated_at = ? WHERE id = ?', next, nowIso(), user.id);
run(
  db,
  `INSERT INTO audit_events (id, occurred_at, actor_user_id, org_id, project_id, action, target_type, target_id, outcome, request_id, ip, metadata_json)
   VALUES (?, ?, NULL, NULL, NULL, 'platform.role.change', 'user', ?, 'success', NULL, 'cli', ?)`,
  newId(), nowIso(), user.id, JSON.stringify({ from: user.platform_role, to: next, via: 'grant-role script' }),
);
console.log(`Platform role for user ${user.id} set to ${next ?? 'none'}.`);
db.close();
