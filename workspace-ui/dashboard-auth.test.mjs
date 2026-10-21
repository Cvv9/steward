import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

import { dashboardAuthHeaders } from './dashboard-auth.mjs';

test('uses bearer auth only before a dashboard session cookie exists', () => {
  assert.deepEqual(dashboardAuthHeaders('', 'legacy-token'), { authorization: 'Bearer legacy-token' });
});

test('uses cookie auth exclusively after dashboard login', () => {
  assert.deepEqual(dashboardAuthHeaders('hermes_session_at=valid', 'stale-token'), { cookie: 'hermes_session_at=valid' });
});

test('omits dashboard auth headers when neither mode is configured', () => {
  assert.deepEqual(dashboardAuthHeaders('', ''), {});
});

test('post-deploy contract covers workspace intelligence and skills routes', async () => {
  const contract = await readFile(new URL('./dashboard-contract.mjs', import.meta.url), 'utf8');
  assert.match(contract, /\/api\/project-intelligence\/overview/);
  assert.match(contract, /\/dash\/api\/skills\?tab=installed/);
  assert.match(contract, /WORKSPACE_UI_PASSWORD/);
});
