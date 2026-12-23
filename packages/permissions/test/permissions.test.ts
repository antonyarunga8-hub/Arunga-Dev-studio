import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectPermissions, orgPermissions, PROJECT_ROLE_PERMISSIONS } from '../src/index.ts';

test('code.write never implies deployment.approve for non-lead roles', () => {
  for (const role of ['developer', 'partner', 'reviewer', 'stakeholder'] as const) {
    assert.equal(PROJECT_ROLE_PERMISSIONS[role].includes('deployment.approve'), false, role);
  }
});

test('stakeholder can only read', () => {
  assert.deepEqual([...projectPermissions(null, 'stakeholder')], ['project.read']);
});

test('org member has no project access without a project role', () => {
  assert.equal(projectPermissions('member', null).size, 0);
});

test('org admin gets project authority but not billing.manage', () => {
  const p = projectPermissions('admin', null);
  assert.ok(p.has('project.update'));
  assert.ok(!orgPermissions('admin').has('billing.manage'));
});

test('no role yields no permissions', () => {
  assert.equal(projectPermissions(null, null).size, 0);
  assert.equal(orgPermissions(null).size, 0);
});
