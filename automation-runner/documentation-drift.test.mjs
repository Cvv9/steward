import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveDocumentationDriftMode, runDocumentationDrift } from './documentation-drift.mjs';

const job = { id: 'documentation-drift', kind: 'documentation-drift' };
const finding = { repository: 'acme/demo', commitSha: 'a'.repeat(40), fresh: true, kind: 'code-change-without-documentation', confidence: 0.9, target: 'src/routes/users.ts' };

function deps({ mode = 'dispatch', state = { version: 1, submissions: {} } } = {}) {
  const submissions = [];
  const writes = [];
  return {
    submissions,
    writes,
    value: {
      fetchImpl: async () => new Response(JSON.stringify({ findings: [finding] }), { status: 200, headers: { 'content-type': 'application/json' } }),
      steward: { submitTask: async (payload) => { submissions.push(payload); return { id: 'STW-1', status: 'queued' }; } },
      readJson: async () => structuredClone(state),
      writeJsonAtomic: async (path, value) => writes.push({ path, value: structuredClone(value) }),
      config: { mode, projectIntelligenceUrl: 'http://pi', readToken: 'read', stewardConfigured: true, maxPerRun: 1, minConfidence: 0.8, statePath: 'state.json' },
    },
  };
}

test('unknown documentation drift modes fail closed', () => {
  assert.equal(resolveDocumentationDriftMode('DISPATCH'), 'dispatch');
  assert.equal(resolveDocumentationDriftMode('anything-else'), 'off');
});

test('dispatch submits a documentation-only task with an approval gate and durable dedupe state', async () => {
  const f = deps();
  const result = await runDocumentationDrift(job, f.value);
  assert.equal(result.actions[0].action, 'submitted');
  assert.equal(f.submissions.length, 1);
  assert.deepEqual(f.submissions[0].repositories, ['acme/demo']);
  assert.match(f.submissions[0].instruction, /Change documentation files only/);
  assert.match(f.submissions[0].instruction, /verified Buzz approval/);
  assert.match(f.submissions[0].idempotencyKey, /^documentation-drift:acme\/demo:a{40}:/);
  assert.equal(f.writes.length, 1);
});

test('observe mode reports findings without creating tasks or consuming dedupe state', async () => {
  const f = deps({ mode: 'observe' });
  const result = await runDocumentationDrift(job, f.value);
  assert.equal(result.actions[0].action, 'observed');
  assert.equal(f.submissions.length, 0);
  assert.equal(f.writes.length, 0);
});
