import assert from 'node:assert/strict';
import test from 'node:test';

import { buildWorkProjection } from '../ledger/work-projection.mjs';
import { reconcileGithubIssueTasks } from '../project-bots/github-task-sync.mjs';
import { WorkActionService } from '../steward-control/work-actions.mjs';

const OBSERVED_AT = '2026-08-30T12:00:00.000Z';
const REPO = 'acme/app';
const KEY = `ticket:${REPO}#7`;
const IMPL = 'STW-IMPL-0007';
const QA = 'STW-QA-000007';

function ticket(labels, state = 'open') {
  return { id: KEY, type: 'ticket', data: { title: 'Repair checkout', state, labels, url: `https://github.com/${REPO}/issues/7`, updatedAt: OBSERVED_AT } };
}

function task(id, status, mode = 'fix') {
  return { id: `task:${id}`, type: 'task', data: { id, status, mode, repositories: [REPO], createdAt: OBSERVED_AT } };
}

function snapshot({ labels, state = 'open', tasks = [], claim = null, pr = false, buzz = false, forge = null, sourceStatus } = {}) {
  const nodes = [ticket(labels, state), ...tasks];
  const edges = tasks.map((node) => ({ from: KEY, to: node.id, type: 'dispatched_as' }));
  if (pr) {
    nodes.push({ id: `pr:${REPO}#11`, type: 'pr', data: { number: 11, state: 'open', url: `https://github.com/${REPO}/pull/11` } });
    edges.push({ from: KEY, to: `pr:${REPO}#11`, type: 'fixed_by' });
  }
  if (buzz && tasks[0]) {
    nodes.push({ id: `buzz_thread:${'c'.repeat(64)}`, type: 'buzz_thread', data: { rootEventId: 'c'.repeat(64) } });
    edges.push({ from: tasks[0].id, to: `buzz_thread:${'c'.repeat(64)}`, type: 'discussed_in' });
  }
  return buildWorkProjection({
    graph: { nodes, edges },
    claims: claim ? { [`${REPO}#7`]: claim } : {},
    forgeMappings: forge ? { [`${REPO}#7`]: forge } : {},
    sourceStatus: sourceStatus || Object.fromEntries(['github', 'steward', 'claims', 'forge'].map((name) => [name, { available: true, stale: false, observedAt: OBSERVED_AT }])),
    observedAt: OBSERVED_AT,
  }).items[0];
}

test('one stable WorkItem advances through the complete authority lifecycle and projects Forge done', async () => {
  const stages = [
    snapshot({ labels: ['project:alpha', 'loop:triage'], forge: { taskId: 'forge-7', status: 'triage' } }),
    snapshot({ labels: ['project:alpha', 'loop:ready'], forge: { taskId: 'forge-7', status: 'todo' } }),
    snapshot({ labels: ['project:alpha', 'loop:in-progress'], tasks: [task(IMPL, 'running')], claim: { taskId: IMPL, attempt: 1 }, forge: { taskId: 'forge-7', status: 'blocked' }, buzz: true }),
    snapshot({ labels: ['project:alpha', 'loop:in-progress'], tasks: [task(IMPL, 'awaiting_approval')], claim: { taskId: IMPL, attempt: 1 }, forge: { taskId: 'forge-7', status: 'blocked' }, buzz: true }),
    snapshot({ labels: ['project:alpha', 'loop:in-review'], tasks: [task(IMPL, 'completed'), task(QA, 'running', 'triage')], claim: { taskId: IMPL, qaTaskId: QA, attempt: 1 }, forge: { taskId: 'forge-7', status: 'blocked' }, pr: true, buzz: true }),
    snapshot({ labels: ['project:alpha', 'loop:verified'], tasks: [task(IMPL, 'completed'), task(QA, 'completed', 'triage')], claim: { taskId: IMPL, qaTaskId: QA, attempt: 1 }, forge: { taskId: 'forge-7', status: 'done' }, pr: true, buzz: true }),
    snapshot({ labels: ['project:alpha'], state: 'closed', tasks: [task(IMPL, 'completed'), task(QA, 'completed', 'triage')], claim: { taskId: IMPL, qaTaskId: QA, attempt: 1 }, forge: { taskId: 'forge-7', status: 'done' }, pr: true, buzz: true }),
  ];

  assert.deepEqual(stages.map((item) => item.derived.phase), [
    'triage', 'ready', 'executing', 'awaiting_approval', 'reviewing', 'verified', 'closed',
  ]);
  assert.ok(stages.every((item) => item.key === KEY));
  assert.equal(new Set(stages.map((item) => item.projectionVersion)).size, stages.length);
  assert.equal(stages[4].delivery.pullRequest.number, 11);
  assert.equal(stages[4].conversation.buzzRootEventId, 'c'.repeat(64));
  assert.equal(stages[4].execution.qaTask.id, QA);

  const updates = [];
  const projected = await reconcileGithubIssueTasks({
    imported: { [`${REPO}#7`]: { taskId: 'forge-7', repo: REPO, issueNumber: 7 } },
    tasks: [{ id: 'forge-7', column: 'review', description: `${REPO}#7 · https://github.com/${REPO}/issues/7` }],
    workItems: [stages[5]],
    projectionMode: 'dispatch',
    getIssue: async () => ({ state: 'open' }),
    closeIssue: async () => ({ state: 'closed' }),
    updateTask: async (id, patch) => updates.push({ id, patch }),
  });
  assert.equal(projected.projected, 1);
  assert.equal(updates[0].patch.column, 'done');
  assert.match(updates[0].patch.description, new RegExp(`work-item:${KEY}`));
});

test('failure tails stay visible: cancellation, duplicate work, missing Forge, and stale sources', () => {
  const cancelling = snapshot({
    labels: ['project:alpha'], state: 'closed', tasks: [task(IMPL, 'running')],
    claim: { taskId: IMPL }, forge: { taskId: 'forge-7', status: 'blocked' },
  });
  assert.equal(cancelling.derived.phase, 'cancel_pending');
  assert.ok(cancelling.derived.drift.some((entry) => entry.code === 'closed_issue_with_active_task'));

  const duplicate = snapshot({
    labels: ['project:alpha', 'loop:in-progress'], tasks: [task(IMPL, 'running'), task('STW-IMPL-0008', 'queued')],
    forge: { taskId: 'forge-7', status: 'blocked' },
  });
  assert.equal(duplicate.derived.phase, 'drifted');
  assert.ok(duplicate.derived.drift.some((entry) => entry.code === 'multiple_active_implementation_tasks'));

  const missingForge = snapshot({ labels: ['project:alpha', 'loop:triage'] });
  assert.equal(missingForge.view.forgeCardId, null);
  assert.equal(missingForge.view.expectedForgeLane, 'triage');
  assert.equal(missingForge.derived.phase, 'drifted');
  assert.ok(missingForge.derived.drift.some((entry) => entry.code === 'forge_card_missing'));

  for (const [source, status] of [
    ['github', { available: true, stale: true, observedAt: OBSERVED_AT }],
    ['steward', { available: false, stale: false, error: 'unreadable', observedAt: OBSERVED_AT }],
  ]) {
    const sourceStatus = Object.fromEntries(['github', 'steward', 'claims', 'forge'].map((name) => [name, { available: true, stale: false, observedAt: OBSERVED_AT }]));
    sourceStatus[source] = status;
    const item = snapshot({ labels: ['project:alpha', 'loop:triage'], forge: { taskId: 'forge-7', status: 'triage' }, sourceStatus });
    assert.equal(item.derived.phase, 'drifted');
    assert.equal(item.derived.requiresAttention, true);
  }
});

test('a Forge-only mismatch converges after one dispatch and stays converged on the next crawl', async () => {
  const first = snapshot({ labels: ['project:alpha', 'loop:ready'], forge: { taskId: 'forge-7', forgeCardPresent: true, forgeLane: 'done' } });
  assert.equal(first.derived.phase, 'drifted');
  assert.equal(first.view.expectedForgeLane, 'todo');
  const taskCard = { id: 'forge-7', column: 'done', description: `${REPO}#7 · https://github.com/${REPO}/issues/7` };
  const reconciled = await reconcileGithubIssueTasks({
    imported: { [`${REPO}#7`]: { taskId: 'forge-7', repo: REPO, issueNumber: 7 } },
    tasks: [taskCard], workItems: [first], projectionMode: 'dispatch',
    getIssue: async () => ({ state: 'open' }), updateTask: async (_id, patch) => Object.assign(taskCard, patch),
  });
  const second = snapshot({ labels: ['project:alpha', 'loop:ready'], forge: reconciled.imported[`${REPO}#7`] });
  assert.equal(second.derived.phase, 'ready');
  assert.equal(second.view.forgeLane, 'todo');
  assert.equal(second.derived.drift.some((entry) => entry.code === 'forge_lane_mismatch'), false);
});

test('structured actions reject stale/conflicting requests and replay identical work once', async () => {
  const current = snapshot({
    labels: ['project:alpha', 'loop:in-progress'], tasks: [task(IMPL, 'running')],
    claim: { taskId: IMPL }, forge: { taskId: 'forge-7', status: 'blocked' },
  });
  const receipts = {};
  const store = {
    get: (id) => receipts[id] || null,
    async transaction(change) { await change({ receipts }); },
  };
  const calls = [];
  const service = new WorkActionService({
    projection: { async get() { return current; } },
    store,
    manager: {
      async applyAction(...args) { calls.push(args); return { id: IMPL, status: 'cancelled' }; },
    },
    now: () => OBSERVED_AT,
  });
  const request = {
    actionId: 'system:cancel:0007', action: 'cancel', workItemKey: KEY, taskId: IMPL,
    expectedProjectionVersion: current.projectionVersion, reason: 'superseded by canonical closure', source: { kind: 'api' },
  };
  const first = await service.apply(request, { identity: 'credential:control-api', canApprove: false });
  const replay = await service.apply(request, { identity: 'credential:control-api', canApprove: false });
  assert.deepEqual(replay, first);
  assert.equal(calls.length, 1);
  await assert.rejects(service.apply({ ...request, reason: 'different content' }, { identity: 'x' }), (error) => error.code === 'idempotency_conflict');
  await assert.rejects(service.apply({ ...request, actionId: 'system:cancel:stale', expectedProjectionVersion: 'f'.repeat(64) }, { identity: 'x' }), (error) => error.code === 'stale_projection');
});
