import assert from 'node:assert/strict';
import test from 'node:test';
import { adoptImportedIssueTasks } from './github-issue-description.mjs';
import {
  importedIssueTaskIsMissing,
  importedIssueTaskTitle,
  isLegacyImportedIssueTaskTitle,
  priorityForGithubIssue,
  reconcileGithubIssueTasks,
  forgeLaneForWorkPhase,
  parseCiAutofixRecoveryMetadata,
  selectCiAutofixRecovery,
} from './github-task-sync.mjs';

const closedIssue = {
  state: 'closed',
  state_reason: 'completed',
  closed_at: '2026-07-20T00:00:00Z',
  updated_at: '2026-07-20T00:00:00Z',
};


const ciRecoveryMetadata = {
  repo: 'owner/repo',
  workflowId: 101,
  workflowName: 'CI',
  branch: 'main',
  sourceRunId: 7,
  sourceCreatedAt: '2026-07-20T10:00:00.000Z',
};

function ciRun({ id, createdAt, workflowId = 101, branch = 'main', status = 'completed', conclusion = 'success' }) {
  return {
    id,
    workflow_id: workflowId,
    name: 'CI',
    head_branch: branch,
    created_at: createdAt,
    status,
    conclusion,
    html_url: `https://github.com/owner/repo/actions/runs/${id}`,
  };
}

function ciRecoveryIssue() {
  return {
    state: 'open',
    updated_at: '2026-07-20T10:00:00Z',
    body: `Automated triage.

<!-- steward-ci-autofix-recovery:v1 ${JSON.stringify(ciRecoveryMetadata)} -->`,
  };
}

function retirementEvidence(overrides = {}) {
  return {
    repository: { full_name: 'owner/repo', default_branch: 'main' },
    sourceRun: { ...ciRun({ id: 7, branch: 'feature', createdAt: ciRecoveryMetadata.sourceCreatedAt, conclusion: 'failure' }), head_sha: 'a'.repeat(40) },
    pullRequest: { number: 12, merged_at: '2026-07-20T10:01:00Z', html_url: 'https://github.com/owner/repo/pull/12', head: { ref: 'feature', repo: { full_name: 'owner/repo' } }, base: { ref: 'main', repo: { full_name: 'owner/repo' } } },
    comparison: { status: 'ahead' },
    workflow: { id: 101, state: 'active' },
    defaultBranchHeadSha: 'b'.repeat(40),
    defaultBranchRuns: [{ ...ciRun({ id: 9, createdAt: '2026-07-20T10:02:00Z' }), head_sha: 'b'.repeat(40) }],
    ...overrides,
  };
}

async function reconcileRetiredBranch(evidence, options = {}) {
  const issue = { ...ciRecoveryIssue(), body: `<!-- steward-ci-autofix-recovery:v1 ${JSON.stringify({ ...ciRecoveryMetadata, branch: 'feature' })} -->` };
  const comments = [];
  const closes = [];
  const task = { id: 'task-7', column: 'triage' };
  const result = await reconcileGithubIssueTasks({
    imported: { 'owner/repo#7': { taskId: task.id, repo: 'owner/repo', issueNumber: 7 } },
    tasks: [task], getIssue: async () => issue, branchExists: async () => false,
    listWorkflowRuns: async () => [], getCiRetirementEvidence: async () => evidence,
    commentIssue: async (_identity, body) => comments.push(body),
    closeIssue: async (_identity, decision) => { closes.push(decision); return { ...closedIssue, state_reason: decision?.stateReason || 'completed' }; },
    updateTask: async (_id, patch) => Object.assign(task, patch), ...options,
  });
  return { result, comments, closes, task };
}

test('retires a deleted merged branch with current default-branch workflow evidence as obsolete', async () => {
  const { result, comments, closes, task } = await reconcileRetiredBranch(retirementEvidence());
  assert.equal(result.retired, 1);
  assert.equal(result.recovered, 0);
  assert.equal(task.column, 'done');
  assert.equal(closes[0]?.stateReason, 'not_planned');
  assert.match(comments[0], /obsolete/i);
  assert.match(comments[0], /pull\/12/);
  assert.equal(result.imported['owner/repo#7'].ciAutofixRecovery.kind, 'obsolete');
});

test('retired branches stay open without merge, ancestry, repository identity or current green evidence', async () => {
  for (const changes of [
    { pullRequest: null },
    { comparison: { status: 'diverged' } },
    { repository: { full_name: 'other/repo', default_branch: 'main' } },
    { defaultBranchRuns: [{ ...ciRun({ id: 9, createdAt: '2026-07-20T10:02:00Z', conclusion: 'failure' }), head_sha: 'b'.repeat(40) }] },
    { defaultBranchHeadSha: 'c'.repeat(40) },
    { workflow: { id: 101, state: 'unknown' } },
    { sourceRun: { ...retirementEvidence().sourceRun, workflow_id: 202 } },
    { pullRequest: { ...retirementEvidence().pullRequest, merged_at: null } },
    { pullRequest: { ...retirementEvidence().pullRequest, base: { ref: 'release', repo: { full_name: 'owner/repo' } } } },
  ]) {
    const { closes, task } = await reconcileRetiredBranch(retirementEvidence(changes));
    assert.equal(closes.length, 0, JSON.stringify(changes));
    assert.equal(task.column, 'triage');
  }
});

test('deleted-branch retirement never closes a native card owned by an active worker', async () => {
  const { closes } = await reconcileRetiredBranch(retirementEvidence(), { tasks: [{ id: 'task-7', column: 'running' }] });
  assert.equal(closes.length, 0);
});

test('recognizes a successful newer attempt of the original failed run without requiring a new run ID', () => {
  const rerun = { ...ciRun({ id: 7, createdAt: ciRecoveryMetadata.sourceCreatedAt }), run_attempt: 2, updated_at: '2026-07-20T11:00:00Z' };
  assert.equal(selectCiAutofixRecovery(ciRecoveryMetadata, [rerun]).shouldClose, true);
  assert.equal(selectCiAutofixRecovery(ciRecoveryMetadata, [{ ...rerun, conclusion: 'failure' }]).shouldClose, false);
  assert.equal(selectCiAutofixRecovery(ciRecoveryMetadata, [{ ...rerun, status: 'in_progress', conclusion: null }]).shouldClose, false);
  assert.equal(selectCiAutofixRecovery(ciRecoveryMetadata, [{ ...rerun, run_attempt: 1 }]).shouldClose, false);
});

test('a retired workflow on a merged deleted branch can be closed without claiming CI recovery', async () => {
  const { closes, comments } = await reconcileRetiredBranch(retirementEvidence({ workflow: { id: 101, state: 'disabled_manually' }, defaultBranchRuns: [] }));
  assert.equal(closes[0]?.stateReason, 'not_planned');
  assert.match(comments[0], /disabled_manually/);
});

test('observe mode does not close obsolete CI issues or move cards', async () => {
  const { closes, task, result } = await reconcileRetiredBranch(retirementEvidence(), { workItems: [], lifecycleRepositories: [], projectionMode: 'observe' });
  assert.equal(closes.length, 0);
  assert.equal(task.column, 'triage');
  assert.equal(result.imported['owner/repo#7'].ciAutofixRecovery.status, 'candidate');
});

test('failed board updates retain the freshly observed GitHub state after an issue reopens', async () => {
  const result = await reconcileGithubIssueTasks({
    imported: { 'owner/repo#7': { taskId: 'task-7', repo: 'owner/repo', issueNumber: 7, issueState: 'closed' } },
    tasks: [{ id: 'task-7', column: 'done' }],
    getIssue: async () => ({ state: 'open', updated_at: '2026-10-01T08:00:00Z' }),
    workItems: [{ key: 'ticket:owner/repo#7', projectionVersion: 'a'.repeat(64), derived: { phase: 'drifted' }, view: { expectedForgeLane: 'blocked' } }],
    projectionMode: 'dispatch', updateTask: async () => { throw new Error('board rejected transition'); },
  });
  assert.equal(result.errors.length, 1);
  assert.equal(result.imported['owner/repo#7'].issueState, 'open');
});

test('maps Steward-owned active phases to a non-claiming native Forge lane', () => {
  assert.deepEqual(Object.fromEntries([
    'triage', 'ready', 'executing', 'awaiting_approval', 'reviewing', 'verified',
    'blocked', 'cancel_pending', 'drifted', 'closed',
  ].map((phase) => [phase, forgeLaneForWorkPhase(phase)])), {
    triage: 'triage',
    ready: 'todo',
    executing: 'blocked',
    awaiting_approval: 'blocked',
    reviewing: 'blocked',
    verified: 'done',
    blocked: 'blocked',
    cancel_pending: 'blocked',
    drifted: 'blocked',
    closed: 'done',
  });
  assert.equal(forgeLaneForWorkPhase('unknown'), null);
});

test('observe mode reports a manual lane mismatch without mutating Forge or closing GitHub', async () => {
  const updates = [];
  const closes = [];
  const item = {
    key: 'ticket:owner/repo#8',
    phase: 'awaiting_approval',
    projectionVersion: 'a'.repeat(64),
  };
  const result = await reconcileGithubIssueTasks({
    imported: { 'owner/repo#8': { taskId: 'task-8', repo: 'owner/repo', issueNumber: 8 } },
    tasks: [{ id: 'task-8', column: 'done', description: 'owner/repo#8 · https://github.com/owner/repo/issues/8' }],
    workItems: [item],
    projectionMode: 'observe',
    getIssue: async () => ({ state: 'open' }),
    closeIssue: async (identity) => { closes.push(identity); },
    updateTask: async (id, patch) => updates.push({ id, patch }),
  });

  assert.deepEqual(updates, []);
  assert.deepEqual(closes, []);
  assert.equal(result.laneMismatches, 1);
  assert.equal(result.intendedChanges[0].from, 'done');
  assert.equal(result.intendedChanges[0].to, 'blocked');
  assert.equal(result.imported['owner/repo#8'].workItemKey, item.key);
  assert.equal(result.imported['owner/repo#8'].projectionVersion, item.projectionVersion);
});

test('dispatch mode converges stale Forge lanes and stores a version marker', async () => {
  const updates = [];
  const item = {
    key: 'ticket:owner/repo#9',
    phase: 'reviewing',
    projectionVersion: 'b'.repeat(64),
  };
  const result = await reconcileGithubIssueTasks({
    imported: { 'owner/repo#9': { taskId: 'task-9' } },
    tasks: [{ id: 'task-9', column: 'todo', description: 'owner/repo#9 · https://github.com/owner/repo/issues/9' }],
    workItems: [item],
    projectionMode: 'dispatch',
    getIssue: async () => ({ state: 'open' }),
    updateTask: async (id, patch) => updates.push({ id, patch }),
  });

  assert.equal(result.projected, 1);
  assert.equal(updates[0].id, 'task-9');
  assert.equal(updates[0].patch.column, 'blocked');
  assert.match(updates[0].patch.description, /work-item:ticket:owner\/repo#9 version:b{64}/);
});

test('Forge-only drift reconciles to the canonical lane instead of self-locking blocked', async () => {
  const updates = [];
  const item = {
    key: 'ticket:owner/repo#10',
    derived: { phase: 'drifted' },
    view: { expectedForgeLane: 'todo' },
    projectionVersion: 'c'.repeat(64),
  };
  const result = await reconcileGithubIssueTasks({
    imported: { 'owner/repo#10': { taskId: 'task-10' } },
    tasks: [{ id: 'task-10', column: 'done', description: 'owner/repo#10 · https://github.com/owner/repo/issues/10' }],
    workItems: [item], projectionMode: 'dispatch',
    getIssue: async () => ({ state: 'open' }),
    updateTask: async (id, patch) => updates.push({ id, patch }),
  });
  assert.equal(updates[0].patch.column, 'todo');
  assert.equal(result.imported['owner/repo#10'].forgeLane, 'todo');
});

test('only verified or closed projections may turn an open issue into done', async () => {
  for (const phase of ['verified', 'closed']) assert.equal(forgeLaneForWorkPhase(phase), 'done');
  for (const phase of ['triage', 'ready', 'executing', 'awaiting_approval', 'reviewing', 'blocked', 'cancel_pending', 'drifted']) {
    assert.notEqual(forgeLaneForWorkPhase(phase), 'done');
  }
});

test('moves the mapped task to done when GitHub reports completed', async () => {
  const updates = [];
  const result = await reconcileGithubIssueTasks({
    imported: { 'owner/repo#7': { taskId: 'task-7', repo: 'owner/repo', issueNumber: 7 } },
    tasks: [{ id: 'task-7', column: 'todo', description: 'owner/repo#7 · https://github.com/owner/repo/issues/7' }],
    getIssue: async () => closedIssue,
    updateTask: async (id, patch) => updates.push({ id, patch }),
    now: () => '2026-07-20T01:00:00Z',
  });

  assert.deepEqual(updates, [{ id: 'task-7', patch: { column: 'done' } }]);
  assert.equal(result.moved, 1);
  assert.equal(result.imported['owner/repo#7'].issueState, 'closed');
  assert.equal(result.imported['owner/repo#7'].issueStateReason, 'completed');
});

test('does not overwrite board workflow for an issue that is still open', async () => {
  let updated = false;
  const result = await reconcileGithubIssueTasks({
    imported: { 'owner/repo#8': { taskId: 'task-8' } },
    tasks: [{ id: 'task-8', column: 'review' }],
    getIssue: async () => ({ state: 'open', updated_at: '2026-07-20T00:00:00Z' }),
    updateTask: async () => { updated = true; },
  });

  assert.equal(updated, false);
  assert.equal(result.open, 1);
  assert.equal(result.imported['owner/repo#8'].issueState, 'open');
});

test('a done Forge card never closes an open GitHub issue without a verified projection', async () => {
  const closes = [];
  const result = await reconcileGithubIssueTasks({
    imported: { 'owner/repo#8': { taskId: 'task-8', repo: 'owner/repo', issueNumber: 8 } },
    tasks: [{ id: 'task-8', column: 'done' }],
    getIssue: async () => ({ state: 'open', updated_at: '2026-07-20T00:00:00Z' }),
    closeIssue: async (identity) => {
      closes.push(identity);
      return closedIssue;
    },
    updateTask: async () => {},
  });

  assert.deepEqual(closes, []);
  assert.equal(result.issuesClosed, 0);
  assert.equal(result.open, 1);
  assert.equal(result.imported['owner/repo#8'].issueState, 'open');
  assert.equal(result.imported['owner/repo#8'].forgeLane, 'done');
  assert.equal(result.imported['owner/repo#8'].forgeCardPresent, true);
});

test('is idempotent for a closed issue whose task is already done', async () => {
  let updated = false;
  const result = await reconcileGithubIssueTasks({
    imported: { 'owner/repo#9': { taskId: 'task-9' } },
    tasks: [{ id: 'task-9', column: 'done' }],
    getIssue: async () => closedIssue,
    updateTask: async () => { updated = true; },
  });

  assert.equal(updated, false);
  assert.equal(result.alreadyDone, 1);
});

test('records per-issue errors without aborting the rest of the sync', async () => {
  const result = await reconcileGithubIssueTasks({
    imported: {
      'owner/repo#10': { taskId: 'task-10' },
      'owner/repo#11': { taskId: 'task-11' },
    },
    tasks: [{ id: 'task-11', column: 'todo' }],
    getIssue: async ({ issueNumber }) => {
      if (issueNumber === 10) throw new Error('rate limited');
      return closedIssue;
    },
    updateTask: async () => {},
    now: () => '2026-07-20T01:00:00Z',
  });

  assert.equal(result.errors.length, 1);
  assert.equal(result.moved, 1);
  assert.equal(result.imported['owner/repo#10'].reconcileError, 'rate limited');
});

test('maps a verified Incident Hub severity to task priority without relying on labels', () => {
  const body = '<!-- incident-hub-incident:incident-1 -->\nIncident Hub detected a registered operational failure.\n\n- Severity: `critical`';
  assert.equal(priorityForGithubIssue({ title: '[Incident Hub] critical: api/Down', body, labels: [] }), 'high');
  assert.equal(priorityForGithubIssue({ title: '[Incident Hub] info: api/Recovered', body: body.replace('critical', 'info'), labels: [] }), 'low');
});

test('uses the canonical GitHub repository identity in an imported card title', () => {
  assert.equal(
    importedIssueTaskTitle('acme/example-coffee-app', 19, 'security alert'),
    '[acme/example-coffee-app] #19 security alert',
  );
  assert.equal(importedIssueTaskTitle('', 19, 'security alert'), 'security alert');
});

test('only recognizes the importer’s legacy project-label title for migration', () => {
  assert.equal(
    isLegacyImportedIssueTaskTitle(
      '[Acme / example-coffee-app] #19 security alert',
      'Acme',
      'example-coffee-app',
      19,
    ),
    true,
  );
  assert.equal(
    isLegacyImportedIssueTaskTitle(
      '[acme/example-coffee-app] #19 security alert',
      'Acme',
      'example-coffee-app',
      19,
    ),
    false,
  );
});

test('detects an imported issue whose remembered Kanban card disappeared', () => {
  const key = 'acme/site#9';
  const record = { taskId: 't_missing', repo: 'acme/site', issueNumber: 9 };
  assert.equal(importedIssueTaskIsMissing([], key, record), true);
  assert.equal(importedIssueTaskIsMissing([{ id: 't_missing' }], key, record), false);
  assert.equal(
    importedIssueTaskIsMissing(
      [{ id: 't_new', description: 'acme/site#9 Â· https://github.com/acme/site/issues/9' }],
      key,
      record,
    ),
    false,
  );
});

test('does not trust a Incident Hub-looking title without the incident marker', () => {
  assert.equal(priorityForGithubIssue({ title: '[Incident Hub] critical: fake', body: '', labels: [] }), 'medium');
});

test('only selects a newer success from the exact workflow and branch', () => {
  const recovery = selectCiAutofixRecovery(ciRecoveryMetadata, [
    ciRun({ id: 8, createdAt: '2026-07-20T10:01:00Z' }),
    ciRun({ id: 9, workflowId: 202, createdAt: '2026-07-20T10:03:00Z' }),
    ciRun({ id: 10, branch: 'release', createdAt: '2026-07-20T10:04:00Z' }),
  ]);
  assert.equal(recovery.shouldClose, true);
  assert.equal(recovery.latestRun.id, 8);
});
test('does not close when the latest matching run is queued, cancelled, or failed', () => {
  const queued = selectCiAutofixRecovery(ciRecoveryMetadata, [
    ciRun({ id: 8, createdAt: '2026-07-20T10:01:00Z' }),
    ciRun({ id: 9, createdAt: '2026-07-20T10:02:00Z', status: 'queued', conclusion: null }),
  ]);
  const cancelled = selectCiAutofixRecovery(ciRecoveryMetadata, [
    ciRun({ id: 8, createdAt: '2026-07-20T10:01:00Z', conclusion: 'cancelled' }),
  ]);
  const failed = selectCiAutofixRecovery(ciRecoveryMetadata, [
    ciRun({ id: 8, createdAt: '2026-07-20T10:01:00Z', conclusion: 'failure' }),
  ]);
  assert.equal(queued.shouldClose, false);
  assert.match(queued.reason, /queued/);
  assert.equal(cancelled.shouldClose, false);
  assert.match(cancelled.reason, /cancelled/);
  assert.equal(failed.shouldClose, false);
  assert.match(failed.reason, /failure/);
});
test('rejects recovery provenance from another repository', () => {
  assert.equal(parseCiAutofixRecoveryMetadata(ciRecoveryIssue(), 'another/repo'), null);
  assert.deepEqual(parseCiAutofixRecoveryMetadata(ciRecoveryIssue(), 'owner/repo'), ciRecoveryMetadata);
});
test('closes an autofix issue and moves its task only after exact CI recovery', async () => {
  const updates = [];
  const closes = [];
  const comments = [];
  const queries = [];
  const result = await reconcileGithubIssueTasks({
    imported: { 'owner/repo#7': { taskId: 'task-7', repo: 'owner/repo', issueNumber: 7 } },
    tasks: [{ id: 'task-7', column: 'todo', description: 'owner/repo#7' }],
    getIssue: async () => ciRecoveryIssue(),
    branchExists: async () => true,
    listWorkflowRuns: async (query) => {
      queries.push(query);
      return [
        ciRun({ id: 8, createdAt: '2026-07-20T10:02:00Z' }),
        ciRun({ id: 9, branch: 'release', createdAt: '2026-07-20T10:03:00Z' }),
      ];
    },
    commentIssue: async (identity, body) => comments.push({ identity, body }),
    closeIssue: async (identity) => {
      closes.push(identity);
      return closedIssue;
    },
    updateTask: async (id, patch) => updates.push({ id, patch }),
    now: () => '2026-07-20T10:05:00Z',
  });

  assert.deepEqual(queries, [{ repoFullName: 'owner/repo', workflowId: 101, branch: 'main' }]);
  assert.deepEqual(closes, [{ repoFullName: 'owner/repo', issueNumber: 7 }]);
  assert.deepEqual(updates, [{ id: 'task-7', patch: { column: 'done' } }]);
  assert.match(comments[0].body, /Recovery run: \[8\]/);
  assert.equal(result.recovered, 1);
  assert.equal(result.recoveryTasksMoved, 1);
  assert.equal(result.imported['owner/repo#7'].ciAutofixRecovery.status, 'closed');
});
test('keeps a recovered CI issue open when it cannot record recovery evidence', async () => {
  let closed = false;
  const result = await reconcileGithubIssueTasks({
    imported: { 'owner/repo#7': { taskId: 'task-7', repo: 'owner/repo', issueNumber: 7 } },
    tasks: [{ id: 'task-7', column: 'todo' }],
    getIssue: async () => ciRecoveryIssue(),
    branchExists: async () => true,
    listWorkflowRuns: async () => [ciRun({ id: 8, createdAt: '2026-07-20T10:02:00Z' })],
    closeIssue: async () => { closed = true; return closedIssue; },
    updateTask: async () => {},
  });

  assert.equal(closed, false);
  assert.equal(result.recovered, 0);
  assert.match(result.errors[0].message, /commentIssue is required/);
});
test('does not close a recovered CI issue after its source branch is deleted', async () => {
  let listed = false;
  let closed = false;
  const result = await reconcileGithubIssueTasks({
    imported: { 'owner/repo#7': { taskId: 'task-7', repo: 'owner/repo', issueNumber: 7 } },
    tasks: [{ id: 'task-7', column: 'todo' }],
    getIssue: async () => ciRecoveryIssue(),
    branchExists: async () => false,
    listWorkflowRuns: async () => { listed = true; return [ciRun({ id: 8, createdAt: '2026-07-20T10:02:00Z' })]; },
    commentIssue: async () => {},
    closeIssue: async () => { closed = true; return closedIssue; },
    updateTask: async () => {},
  });

  assert.equal(listed, false);
  assert.equal(closed, false);
  assert.equal(result.recovered, 0);
  assert.equal(result.imported['owner/repo#7'].ciAutofixRecovery.reason, 'source branch no longer exists');
});
test('recovers a legacy autofix issue from its same-repository Actions source URL', async () => {
  const comments = [];
  const closes = [];
  const result = await reconcileGithubIssueTasks({
    imported: { 'owner/repo#8': { taskId: 'task-8', repo: 'owner/repo', issueNumber: 8 } },
    tasks: [{ id: 'task-8', column: 'todo' }],
    getIssue: async () => ({ state: 'open', body: '**Source:** https://github.com/owner/repo/actions/runs/7' }),
    getWorkflowRun: async () => ciRun({ id: 7, createdAt: '2026-07-20T10:00:00Z', conclusion: 'failure' }),
    branchExists: async () => true,
    listWorkflowRuns: async () => [ciRun({ id: 8, createdAt: '2026-07-20T10:02:00Z' })],
    commentIssue: async (identity, body) => comments.push({ identity, body }),
    closeIssue: async (identity) => { closes.push(identity); return closedIssue; },
    updateTask: async () => {},
  });

  assert.equal(result.recovered, 1);
  assert.equal(result.imported['owner/repo#8'].ciAutofixRecovery.provenance, 'legacy-source-url');
  assert.deepEqual(closes, [{ repoFullName: 'owner/repo', issueNumber: 8 }]);
  assert.match(comments[0].body, /Failed run: \[7\]/);
});
test('does not repeat the CI recovery comment or closure after the issue is closed', async () => {
  let issue = ciRecoveryIssue();
  const tasks = [{ id: 'task-7', column: 'todo' }];
  const comments = [];
  const closes = [];
  const shared = {
    tasks,
    getIssue: async () => issue,
    branchExists: async () => true,
    listWorkflowRuns: async () => [ciRun({ id: 8, createdAt: '2026-07-20T10:02:00Z' })],
    commentIssue: async (_identity, body) => comments.push(body),
    closeIssue: async (identity) => {
      closes.push(identity);
      issue = closedIssue;
      return closedIssue;
    },
    updateTask: async (id, patch) => {
      const task = tasks.find((candidate) => candidate.id === id);
      Object.assign(task, patch);
    },
  };
  const first = await reconcileGithubIssueTasks({
    imported: { 'owner/repo#7': { taskId: 'task-7', repo: 'owner/repo', issueNumber: 7 } },
    ...shared,
  });
  const second = await reconcileGithubIssueTasks({ imported: first.imported, ...shared });

  assert.equal(first.recovered, 1);
  assert.equal(second.recovered, 0);
  assert.equal(comments.length, 1);
  assert.equal(closes.length, 1);
});
test('keeps a legacy CI issue open unless its source URL still resolves to a failed run', async () => {
  let listed = false;
  const result = await reconcileGithubIssueTasks({
    imported: { 'owner/repo#8': { taskId: 'task-8', repo: 'owner/repo', issueNumber: 8 } },
    tasks: [{ id: 'task-8', column: 'todo' }],
    getIssue: async () => ({ state: 'open', body: '**Source:** https://github.com/owner/repo/actions/runs/7' }),
    getWorkflowRun: async () => ciRun({ id: 7, createdAt: '2026-07-20T10:00:00Z', conclusion: 'success' }),
    listWorkflowRuns: async () => { listed = true; return []; },
    updateTask: async () => {},
  });

  assert.equal(listed, false);
  assert.equal(result.recovered, 0);
  assert.equal(result.open, 1);
});

function recoveryProjection(overrides = {}) {
  return {
    key: 'ticket:owner/repo#7',
    projectionVersion: 'd'.repeat(64),
    canonical: { state: 'open' },
    execution: { implementationTask: null, qaTask: null, claimPhase: null },
    derived: {
      phase: 'triage', drift: [],
      freshness: { github: { available: true, stale: false }, steward: { available: true, stale: false } },
    },
    view: { expectedForgeLane: 'triage' },
    ...overrides,
  };
}

function projectionRecoveryHarness({ item = recoveryProjection(), mode = 'dispatch', runs, issue: initialIssue } = {}) {
  let issue = initialIssue || ciRecoveryIssue();
  const writes = [];
  const tasks = [{ id: 'task-7', column: 'triage', description: 'owner/repo#7' }];
  const options = {
    imported: { 'owner/repo#7': { taskId: 'task-7' } },
    tasks,
    workItems: item ? [item] : [],
    projectionMode: mode,
    getIssue: async () => issue,
    branchExists: async () => true,
    listWorkflowRuns: async () => runs || [ciRun({ id: 8, createdAt: '2026-07-20T10:02:00Z' })],
    commentIssue: async (_identity, body) => writes.push({ type: 'comment', body }),
    closeIssue: async () => { writes.push({ type: 'close' }); issue = closedIssue; return issue; },
    updateTask: async (_id, patch) => writes.push({ type: 'patch', patch }),
    now: () => '2026-07-20T10:05:00Z',
  };
  return { options, writes, tasks };
}

test('projection dispatch recovers exact CI failure and waits for closed Ledger projection before Done', async () => {
  const { options, writes, tasks } = projectionRecoveryHarness();
  const first = await reconcileGithubIssueTasks(options);
  assert.equal(first.recovered, 1);
  assert.equal(first.imported['owner/repo#7'].ciAutofixRecovery.status, 'closed');
  assert.equal(first.imported['owner/repo#7'].ciAutofixRecovery.recoveryRunId, 8);
  assert.equal(tasks[0].column, 'triage');
  assert.equal(first.recoveryTasksMoved, 0);
  assert.equal(writes.filter((write) => write.type === 'comment').length, 1);
  assert.match(writes.find((write) => write.type === 'comment').body, /Recovery run: \[8\]/);

  const second = await reconcileGithubIssueTasks({ ...options, imported: first.imported });
  assert.equal(second.recovered, 0);
  assert.equal(tasks[0].column, 'triage');
  assert.deepEqual(second.imported['owner/repo#7'].ciAutofixRecovery, first.imported['owner/repo#7'].ciAutofixRecovery);

  const closedItem = recoveryProjection({ canonical: { state: 'closed' }, derived: { ...recoveryProjection().derived, phase: 'closed' }, view: { expectedForgeLane: 'done' }, projectionVersion: 'e'.repeat(64) });
  const third = await reconcileGithubIssueTasks({ ...options, imported: second.imported, workItems: [closedItem] });
  assert.equal(tasks[0].column, 'done');
  assert.equal(third.projected, 1);
  assert.equal(writes.filter((write) => write.type === 'close').length, 1);
  const fourth = await reconcileGithubIssueTasks({ ...options, imported: third.imported, workItems: [closedItem] });
  assert.equal(fourth.projected, 0);
  assert.equal(writes.filter((write) => write.type === 'comment').length, 1);
});

test('projection observe records CI candidate provenance with zero writes', async () => {
  const { options, writes } = projectionRecoveryHarness({ mode: 'observe' });
  const result = await reconcileGithubIssueTasks(options);
  assert.deepEqual(writes, []);
  assert.equal(result.recovered, 0);
  assert.equal(result.imported['owner/repo#7'].issueState, 'open');
  assert.equal(result.imported['owner/repo#7'].ciAutofixRecovery.status, 'candidate');
  assert.equal(result.imported['owner/repo#7'].ciAutofixRecovery.provenance, 'marker');
  assert.equal(result.imported['owner/repo#7'].ciAutofixRecovery.sourceRunId, 7);
});

test('projection CI recovery fails closed for missing, stale, active, and ambiguous work', async () => {
  const base = recoveryProjection();
  const items = [
    null,
    { ...base, derived: { ...base.derived, freshness: {} } },
    { ...base, derived: { ...base.derived, freshness: { ...base.derived.freshness, steward: { available: true, stale: true } } } },
    { ...base, derived: { ...base.derived, freshness: { ...base.derived.freshness, github: { available: false, stale: false } } } },
    ...['executing', 'reviewing', 'awaiting_approval', 'cancel_pending', 'blocked'].map((phase) => ({ ...base, derived: { ...base.derived, phase } })),
    { ...base, execution: { ...base.execution, implementationTask: { id: 'active', status: 'running' } } },
    { ...base, execution: { ...base.execution, qaTask: { id: 'active-qa', status: 'queued' } } },
    { ...base, execution: { ...base.execution, implementationTask: { id: 'approval', status: 'completed', approval: { requestedAt: '2026-07-20T10:00:00Z' } } } },
    { ...base, derived: { ...base.derived, phase: 'drifted', drift: [{ code: 'multiple_active_implementation_tasks' }] } },
    { ...base, execution: undefined },
  ];
  for (const item of items) {
    const { options, writes } = projectionRecoveryHarness({ item });
    let queried = false;
    options.listWorkflowRuns = async () => { queried = true; return [ciRun({ id: 8, createdAt: '2026-07-20T10:02:00Z' })]; };
    const result = await reconcileGithubIssueTasks(options);
    assert.equal(result.recovered, 0, JSON.stringify(item));
    assert.equal(queried, false, JSON.stringify(item));
    assert.equal(writes.filter((write) => ['close', 'comment'].includes(write.type)).length, 0);
  }
});

test('closed issue with active work stays blocked in projection dispatch', async () => {
  const base = recoveryProjection();
  const item = recoveryProjection({
    canonical: { state: 'closed' },
    derived: { ...base.derived, phase: 'cancel_pending', drift: [{ code: 'closed_issue_with_active_task' }] },
    execution: { ...base.execution, implementationTask: { id: 'active', status: 'running' } },
    view: { expectedForgeLane: 'blocked' },
  });
  const { options, tasks, writes } = projectionRecoveryHarness({ item, issue: closedIssue });
  const result = await reconcileGithubIssueTasks(options);
  assert.equal(tasks[0].column, 'blocked');
  assert.equal(result.recovered, 0);
  assert.equal(writes.filter((write) => write.type === 'close').length, 0);
});


test('explicit lifecycle scope permits non-enrolled CI recovery while observe stays read-only', async () => {
  for (const mode of ['observe', 'dispatch']) {
    const { options, writes, tasks } = projectionRecoveryHarness({ item: null, mode });
    const result = await reconcileGithubIssueTasks({ ...options, lifecycleRepositories: new Set(['another/repo']) });
    const record = result.imported['owner/repo#7'];
    assert.equal(result.projectionMissing, 0);
    assert.equal(record.projectionRequired, false);
    assert.equal(record.ciAutofixRecovery.status, mode === 'observe' ? 'candidate' : 'closed');
    assert.equal(tasks[0].column, mode === 'observe' ? 'triage' : 'done');
    assert.equal(result.recovered, mode === 'observe' ? 0 : 1);
    assert.equal(writes.length, mode === 'observe' ? 0 : 3);
  }
});

test('adopted closed cards outside lifecycle scope converge only in dispatch', async () => {
  for (const mode of ['observe', 'dispatch']) {
    const { options, writes, tasks } = projectionRecoveryHarness({ item: null, mode, issue: closedIssue });
    tasks[0].description = 'owner/repo#7 · https://github.com/owner/repo/issues/7';
    const imported = adoptImportedIssueTasks(tasks, {}, ['owner/repo']);
    const result = await reconcileGithubIssueTasks({ ...options, imported, lifecycleRepositories: new Set() });
    assert.equal(result.checked, 1);
    assert.equal(result.imported['owner/repo#7'].issueState, 'closed');
    assert.equal(tasks[0].column, mode === 'observe' ? 'triage' : 'done');
    assert.equal(writes.length, mode === 'observe' ? 0 : 1);
    assert.equal(result.intendedChanges[0].to, 'done');
  }
});

test('explicit lifecycle repository matching is case-insensitive and missing enrolled projection fails closed', async () => {
  for (const lifecycleRepositories of [undefined, new Set(['OWNER/REPO'])]) {
    const { options, writes, tasks } = projectionRecoveryHarness({ item: null });
    const result = await reconcileGithubIssueTasks({ ...options, lifecycleRepositories });
    assert.equal(result.projectionMissing, 1);
    assert.equal(result.recovered, 0);
    assert.equal(tasks[0].column, 'triage');
    assert.deepEqual(writes, []);
  }
});

test('projection recovery keeps latest failed, pending, cancelled runs and deleted branches open', async () => {
  for (const run of [
    ciRun({ id: 9, createdAt: '2026-07-20T10:03:00Z', status: 'queued', conclusion: null }),
    ciRun({ id: 9, createdAt: '2026-07-20T10:03:00Z', conclusion: 'failure' }),
    ciRun({ id: 9, createdAt: '2026-07-20T10:03:00Z', conclusion: 'cancelled' }),
  ]) {
    const { options, writes } = projectionRecoveryHarness({ runs: [ciRun({ id: 8, createdAt: '2026-07-20T10:02:00Z' }), run] });
    const result = await reconcileGithubIssueTasks(options);
    assert.equal(result.recovered, 0);
    assert.equal(result.imported['owner/repo#7'].ciAutofixRecovery.status, 'open');
    assert.equal(writes.filter((write) => write.type === 'close').length, 0);
  }
  const { options, writes } = projectionRecoveryHarness();
  options.branchExists = async () => false;
  const result = await reconcileGithubIssueTasks(options);
  assert.equal(result.imported['owner/repo#7'].ciAutofixRecovery.reason, 'source branch no longer exists');
  assert.equal(writes.filter((write) => write.type === 'close').length, 0);
});

test('Forge-only lane drift does not disable safe projection CI recovery', async () => {
  const base = recoveryProjection();
  const { options } = projectionRecoveryHarness({ item: { ...base, derived: { ...base.derived, phase: 'drifted', drift: [{ code: 'forge_lane_mismatch' }] } } });
  const result = await reconcileGithubIssueTasks(options);
  assert.equal(result.recovered, 1);
});

test('projection recovery requires its audit comment and a Done card alone never closes an issue', async () => {
  const missingComment = projectionRecoveryHarness();
  delete missingComment.options.commentIssue;
  const failed = await reconcileGithubIssueTasks(missingComment.options);
  assert.match(failed.errors[0].message, /commentIssue is required/);
  assert.deepEqual(missingComment.writes, []);
  for (const lifecycleRepositories of [undefined, new Set()]) {
    const { options, writes, tasks } = projectionRecoveryHarness({ issue: { state: 'open', body: 'Unrelated issue' } });
    tasks[0].column = 'done';
    const result = await reconcileGithubIssueTasks({ ...options, lifecycleRepositories });
    assert.equal(result.issuesClosed, 0);
    assert.equal(writes.filter((write) => write.type === 'close').length, 0);
  }
});
