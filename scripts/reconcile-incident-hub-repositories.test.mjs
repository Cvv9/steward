import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcile } from './reconcile-incident-hub-repositories.mjs';
test('adds missing scope without replacing existing project metadata and is idempotent', () => {
  const before = [{ id: 'one', custom: 42, repos: { backend: 'Owner/one' } }];
  const after = reconcile(before, ['owner/one', 'Owner/two']);
  assert.deepEqual(after[0], before[0]);
  assert.equal(before.length, 1);
  assert.equal(after.length, 2);
  assert.deepEqual(reconcile(after, ['owner/one', 'Owner/two']), after);
});
test('does not enable disabled projects or accept malformed repository names', () => {
  assert.throws(() => reconcile([{enabled:false,repos:{source:'Owner/one'}}], ['Owner/one']), /disabled/);
  assert.throws(() => reconcile([], ['Owner/one/extra']), /Invalid repository/);
});
