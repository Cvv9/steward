import assert from 'node:assert/strict';
import test from 'node:test';
import * as adapter from './kanban-adapter.mjs';

import {
  createKanbanPayload,
  flattenKanbanBoard,
  needsExternalCompletionBridge,
  shouldPatchCreatedTask,
  updateKanbanPayload,
  isAuthoritativeDonePhase,
} from './kanban-adapter.mjs';

test('reopens completed external cards through native triage before blocking and preserves their identity', async () => {
  assert.equal(typeof adapter.applyKanbanUpdate, 'function');
  const task = { id: 'card-7', status: 'done', body: 'old evidence' };
  const native = async (pathname, options) => {
    assert.equal(pathname, '/tasks/card-7');
    if (!options) return { task: { ...task } };
    const patch = options.body;
    if (task.status === 'done' && patch.status === 'blocked') throw new Error('invalid native transition');
    if (patch.status === 'running' || patch.status === 'ready') throw new Error('must not dispatch imported work');
    Object.assign(task, patch);
    return { task: { ...task } };
  };
  await adapter.applyKanbanUpdate(native, '/tasks/card-7', { status: 'blocked', body: 'current GitHub evidence' });
  assert.deepEqual(task, { id: 'card-7', status: 'blocked', body: 'current GitHub evidence' });
});

test('a reopened blocked card converges to triage on the next reconciliation', async () => {
  assert.equal(typeof adapter.applyKanbanUpdate, 'function');
  const task = { id: 'card-7', status: 'blocked' };
  const native = async (_path, options) => { if (options) Object.assign(task, options.body); return { task: { ...task } }; };
  await adapter.applyKanbanUpdate(native, '/tasks/card-7', { status: 'triage' });
  assert.equal(task.status, 'triage');
});

test('already completed cards accept updated source evidence without repeating the completion transition', async () => {
  const task = { id: 'card-7', status: 'done', body: 'old evidence' };
  const native = async (_path, options) => {
    if (options?.body.status === 'done') throw new Error('already completed');
    if (options) Object.assign(task, options.body);
    return { task: { ...task } };
  };
  await adapter.applyKanbanUpdate(native, '/tasks/card-7', { status: 'done', body: 'new evidence' });
  assert.equal(task.status, 'done');
  assert.equal(task.body, 'new evidence');
});

test('Forge completion is authoritative only after verification or canonical closure', () => {
  assert.equal(isAuthoritativeDonePhase('verified'), true);
  assert.equal(isAuthoritativeDonePhase('closed'), true);
  assert.equal(isAuthoritativeDonePhase('reviewing'), false);
  assert.equal(isAuthoritativeDonePhase('cancel_pending'), false);
  assert.equal(isAuthoritativeDonePhase('drifted'), false);
});

test('flattens the current Hermes board into the compatibility task list', () => {
  const tasks = flattenKanbanBoard({
    columns: [
      { name: 'triage', tasks: [{ id: 't_1', title: 'One', body: 'Body' }] },
      { name: 'done', tasks: [{ id: 't_2', title: 'Two', status: 'done' }] },
    ],
  });
  assert.deepEqual(tasks.map((task) => [task.id, task.column, task.description]), [
    ['t_1', 'triage', 'Body'],
    ['t_2', 'done', ''],
  ]);
});

test('maps legacy create fields to the Hermes plugin API', () => {
  const mapped = createKanbanPayload({
    title: 'Fix CI',
    description: 'Investigate the failure',
    column: 'backlog',
    priority: 'high',
    tags: ['github', 'ci'],
    idempotency_key: 'github:org/repo#1',
  });
  assert.equal(mapped.requestedStatus, 'triage');
  assert.equal(mapped.payload.triage, true);
  assert.equal(mapped.payload.priority, 10);
  assert.equal(mapped.payload.idempotency_key, 'github:org/repo#1');
  assert.match(mapped.payload.body, /Tags: github, ci/);
});

test('maps updates and only follows creation with a supported status transition', () => {
  assert.deepEqual(updateKanbanPayload({ column: 'in_progress', description: 'x' }), {
    status: 'running',
    body: 'x',
  });
  assert.equal(shouldPatchCreatedTask('ready', { status: 'todo' }), true);
  assert.equal(shouldPatchCreatedTask('running', { status: 'todo' }), false);
});

test('bridges only externally completed tasks in non-completable queue states', () => {
  assert.equal(needsExternalCompletionBridge('todo', 'done'), true);
  assert.equal(needsExternalCompletionBridge('triage', 'done'), true);
  assert.equal(needsExternalCompletionBridge('scheduled', 'done'), true);
  assert.equal(needsExternalCompletionBridge('ready', 'done'), false);
  assert.equal(needsExternalCompletionBridge('blocked', 'done'), false);
  assert.equal(needsExternalCompletionBridge('todo', 'review'), false);
});
