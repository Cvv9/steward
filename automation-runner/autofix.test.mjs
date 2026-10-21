import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import {
  ciAutofixRecoveryMetadataMarker,
  filterRunsToActiveWorkflows,
  parseModelJson,
  runCiAutofix,
  runErrorTriage,
  selectCurrentWorkflowFailures,
} from './autofix.mjs';

const autofixSource = await readFile(new URL('./autofix.mjs', import.meta.url), 'utf8');

function workflowRun({ id, workflowId = 101, name = 'CI', branch = 'main', createdAt, status = 'completed', conclusion, sha }) {
  return {
    id,
    workflow_id: workflowId,
    name,
    head_branch: branch,
    created_at: createdAt,
    status,
    conclusion,
    head_sha: sha || `sha-${id}`,
    event: 'push',
    html_url: `https://example.test/runs/${id}`,
  };
}

test('filters deleted and disabled workflows out of historical run data', () => {
  const runs = [
    workflowRun({ id: 1, workflowId: 101, conclusion: 'failure' }),
    workflowRun({ id: 2, workflowId: 202, conclusion: 'failure' }),
    workflowRun({ id: 3, workflowId: 303, conclusion: 'failure' }),
  ];

  assert.deepEqual(filterRunsToActiveWorkflows(runs, [
    { id: 101, state: 'active' },
    { id: 202, state: 'disabled_manually' },
  ]), [runs[0]]);
});

test('newer success supersedes an older failure for the same workflow and branch', () => {
  const failures = selectCurrentWorkflowFailures([
    workflowRun({ id: 1, createdAt: '2026-07-20T10:00:00Z', conclusion: 'failure' }),
    workflowRun({ id: 2, createdAt: '2026-07-20T11:00:00Z', conclusion: 'success' }),
  ]);

  assert.deepEqual(failures, []);
});

test('structured model JSON parser accepts fences, prose, raw newlines, and path backslashes', () => {
  assert.deepEqual(parseModelJson('prefix\n```json\n{"ok":true}\n```\nsuffix'), { ok: true });
  assert.deepEqual(
    parseModelJson('{"path":"C:\\work\\query","content":"line one\nline two"}'),
    { path: 'C:\\work\\query', content: 'line one\nline two' },
  );
});

test('builds deterministic recovery provenance only for an exact CI run identity', () => {
  const marker = ciAutofixRecoveryMetadataMarker({
    repoFullName: 'owner/repo',
    workflowId: 101,
    workflowName: 'CI',
    branch: 'main',
    sourceRunId: 42,
    sourceCreatedAt: '2026-07-20T10:00:00Z',
  });
  assert.equal(
    marker,
    '<!-- steward-ci-autofix-recovery:v1 {"repo":"owner/repo","workflowId":101,"workflowName":"CI","branch":"main","sourceRunId":42,"sourceCreatedAt":"2026-07-20T10:00:00.000Z"} -->',
  );
  assert.equal(ciAutofixRecoveryMetadataMarker({ repoFullName: 'owner/repo', workflowId: 101 }), null);
});

test('records source workflow provenance in newly filed CI escalation issues', async () => {
  const run = workflowRun({ id: 42, workflowId: 101, createdAt: '2026-07-20T10:00:00Z', conclusion: 'failure' });
  let createdIssue;
  const result = await runCiAutofix({}, {
    octokit: {
      actions: {
        listWorkflowRunsForRepo: async () => ({ data: { workflow_runs: [run] } }),
        listJobsForWorkflowRun: async () => ({ data: { jobs: [] } }),
      },
      git: {
        getRef: async () => ({ data: { ref: 'refs/heads/main' } }),
        getTree: async () => ({ data: { tree: [], truncated: false } }),
      },
      pulls: { list: async () => ({ data: [] }) },
      issues: {
        listForRepo: async () => ({ data: [] }),
        create: async (payload) => {
          createdIssue = payload;
          return { data: { html_url: 'https://example.test/issues/7', number: 7 } };
        },
      },
    },
    loadProjects: async () => [{ repos: { app: 'owner/repo' } }],
    splitRepo: () => ({ owner: 'owner', repo: 'repo' }),
    readJson: async () => ({}),
    writeJsonAtomic: async () => {},
    callModel: async (_model, prompt) => prompt.includes('needFiles')
      ? '{"needFiles":[],"preliminaryRootCause":"needs a human"}'
      : '{"size":"large","confidence":0.1,"rootCause":"needs a human","files":[]}',
    log: () => {},
    config: {
      githubToken: 'test-token',
      autofixRepos: [],
      ciStatePath: 'memory://state',
      autofixMaxPerRun: 5,
      maxAgeDays: 2,
      autofixModel: 'test-model',
      autofixBudgetUsd: 1,
      autofixMaxFiles: 5,
      minConfidence: 0.7,
      autofixMode: 'pr',
      jobLabel: 'ci-autofix',
      nowMs: Date.parse('2026-07-20T12:00:00Z'),
    },
  });

  assert.equal(result.actions[0].action, 'issue');
  assert.match(createdIssue.body, /steward-ci-autofix-recovery:v1/);
  assert.match(createdIssue.body, /"repo":"owner\/repo"/);
  assert.match(createdIssue.body, /"workflowId":101/);
  assert.match(createdIssue.body, /"branch":"main"/);
  assert.match(createdIssue.body, /"sourceRunId":42/);
});

test('newer queued or in-progress run suppresses the preceding failure', () => {
  const failures = selectCurrentWorkflowFailures([
    workflowRun({ id: 1, createdAt: '2026-07-20T10:00:00Z', conclusion: 'failure' }),
    workflowRun({ id: 2, createdAt: '2026-07-20T11:00:00Z', status: 'in_progress', conclusion: null }),
  ]);

  assert.deepEqual(failures, []);
});

test('selects only current failures and ignores stale and autofix branches regardless of input order', () => {
  const now = Date.parse('2026-07-20T12:00:00Z');
  const currentFailure = workflowRun({
    id: 4,
    name: 'Deploy',
    branch: 'main',
    createdAt: '2026-07-20T11:30:00Z',
    conclusion: 'failure',
  });
  const failures = selectCurrentWorkflowFailures([
    currentFailure,
    workflowRun({ id: 3, name: 'Deploy', branch: 'main', createdAt: '2026-07-20T11:00:00Z', conclusion: 'success' }),
    workflowRun({ id: 5, branch: 'autofix/ci-test', createdAt: '2026-07-20T11:45:00Z', conclusion: 'failure' }),
    workflowRun({ id: 6, name: 'Old', createdAt: '2026-07-10T11:00:00Z', conclusion: 'failure' }),
  ], { maxAgeDays: 2, now });

  assert.deepEqual(failures, [currentFailure]);
});

test('deleted branch history is recorded as skipped without invoking the model', async () => {
  const run = workflowRun({
    id: 8,
    branch: 'dependabot/npm/stale',
    createdAt: '2026-07-20T11:30:00Z',
    conclusion: 'failure',
  });
  let savedState;
  let modelCalled = false;
  const notFound = Object.assign(new Error('Not Found'), { status: 404 });
  const result = await runCiAutofix({}, {
    octokit: {
      actions: { listWorkflowRunsForRepo: async () => ({ data: { workflow_runs: [run] } }) },
      git: { getRef: async () => { throw notFound; } },
    },
    loadProjects: async () => [{ repos: { app: 'Example/Repo' } }],
    splitRepo: () => ({ owner: 'Example', repo: 'Repo' }),
    readJson: async () => ({}),
    writeJsonAtomic: async (_path, value) => { savedState = value; },
    callModel: async () => { modelCalled = true; },
    log: () => {},
    config: {
      githubToken: 'test-token',
      autofixRepos: [],
      ciStatePath: 'memory://state',
      autofixMaxPerRun: 5,
      maxAgeDays: 2,
      autofixModel: 'test-model',
      autofixBudgetUsd: 1,
      autofixMaxFiles: 5,
      minConfidence: 0.7,
      autofixMode: 'pr',
      jobLabel: 'ci-autofix',
      nowMs: Date.parse('2026-07-20T12:00:00Z'),
    },
  });

  assert.equal(modelCalled, false);
  assert.deepEqual(result.actions, []);
  assert.equal(savedState['Example/Repo::CI::dependabot/npm/stale'].skipped, 'branch no longer exists');
});

test('deleted workflow history is ignored without invoking the model', async () => {
  const run = workflowRun({
    id: 9,
    workflowId: 909,
    createdAt: '2026-07-20T11:30:00Z',
    conclusion: 'failure',
  });
  let modelCalled = false;
  const result = await runCiAutofix({}, {
    octokit: {
      actions: {
        listWorkflowRunsForRepo: async () => ({ data: { workflow_runs: [run] } }),
        listRepoWorkflows: async () => ({ data: { workflows: [] } }),
      },
    },
    loadProjects: async () => [{ repos: { app: 'Example/Repo' } }],
    splitRepo: () => ({ owner: 'Example', repo: 'Repo' }),
    readJson: async () => ({}),
    writeJsonAtomic: async () => {},
    callModel: async () => { modelCalled = true; },
    log: () => {},
    config: {
      githubToken: 'test-token',
      autofixRepos: [],
      ciStatePath: 'memory://state',
      autofixMaxPerRun: 5,
      maxAgeDays: 2,
      nowMs: Date.parse('2026-07-20T12:00:00Z'),
    },
  });

  assert.equal(modelCalled, false);
  assert.deepEqual(result.actions, []);
});

test('provider failure is deferred without creating a GitHub issue or poisoning dedupe state', async () => {
  const run = workflowRun({ id: 7, createdAt: '2026-07-20T11:30:00Z', conclusion: 'failure' });
  let savedState;
  let issueCreated = false;
  const octokit = {
    actions: {
      listWorkflowRunsForRepo: async () => ({ data: { workflow_runs: [run] } }),
      listJobsForWorkflowRun: async () => ({ data: { jobs: [] } }),
    },
    pulls: { list: async () => ({ data: [] }) },
    git: {
      getRef: async () => ({ data: { ref: 'refs/heads/main' } }),
      getTree: async () => ({ data: { tree: [], truncated: false } }),
    },
    issues: {
      listForRepo: async () => ({ data: [] }),
      create: async () => {
        issueCreated = true;
        throw new Error('issue creation must not be called');
      },
    },
  };

  const result = await runCiAutofix({}, {
    octokit,
    loadProjects: async () => [{ repos: { app: 'Example/Repo' } }],
    splitRepo: () => ({ owner: 'Example', repo: 'Repo' }),
    readJson: async () => ({}),
    writeJsonAtomic: async (_path, value) => { savedState = value; },
    callModel: async () => { throw new Error('provider 429: quota exhausted'); },
    log: () => {},
    config: {
      githubToken: 'test-token',
      autofixRepos: [],
      ciStatePath: 'memory://state',
      autofixMaxPerRun: 5,
      maxAgeDays: 2,
      autofixModel: 'test-model',
      autofixBudgetUsd: 1,
      autofixMaxFiles: 5,
      minConfidence: 0.7,
      autofixMode: 'pr',
      jobLabel: 'ci-autofix',
      nowMs: Date.parse('2026-07-20T12:00:00Z'),
    },
  });

  assert.equal(issueCreated, false);
  assert.deepEqual(savedState, {});
  assert.equal(result.actions.length, 1);
  assert.equal(result.actions[0].action, 'deferred');
  assert.match(result.content, /Deferred .* until the model provider is available/);
});

test('error triage also leaves deferred provider work eligible for retry', () => {
  const errorTriage = autofixSource.slice(autofixSource.indexOf('export async function runErrorTriage'));
  assert.match(errorTriage, /if \(outcome\.action !== 'deferred'\)/);
});

test('missing Sentry token creates an operator-only intake alert without a repository', async () => {
  let savedState;
  const result = await runErrorTriage({}, {
    octokit: {},
    splitRepo: () => { throw new Error('GitHub routing must not be attempted'); },
    readJson: async () => ({}),
    writeJsonAtomic: async (_path, value) => { savedState = value; },
    log: () => {},
    config: {
      observability: [{
        platform: 'sentry',
        org: 'exampleapi',
        project: 'javascript-nextjs',
        githubRepo: 'acme/example-api',
      }],
      sentryToken: '',
      errStatePath: 'memory://error-triage-state',
      autofixMaxPerRun: 3,
      autofixMode: 'pr',
    },
  });

  assert.deepEqual(savedState, {});
  assert.equal(result.actions.length, 1);
  assert.deepEqual(result.actions[0], {
    action: 'intake-alert',
    classification: 'observability-intake',
    operatorOnly: true,
    platform: 'sentry',
    scope: 'exampleapi/javascript-nextjs',
    detail: 'Sentry API token is missing; configure a least-privilege token with the event:read scope.',
  });
  assert.match(result.content, /sentry observability intake \(exampleapi\/javascript-nextjs\)/i);
  assert.doesNotMatch(result.content, /acme\/Example API/);
});
