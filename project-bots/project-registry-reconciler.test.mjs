import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import * as registryReconciler from './project-registry-reconciler.mjs';

const { loadProjectRegistry, planReconciliation, runRegistryReconciler } = registryReconciler;

const NEEDS_PROJECT_MARKER = '<!-- registry-reconciler:needs-project -->';
const FIXTURE_REGISTRY = fileURLToPath(new URL('./fixtures/project-registry.json', import.meta.url));
const SHIPPED_REGISTRY = fileURLToPath(new URL('../config/project-registry.example.json', import.meta.url));

function fixtureRegistry() {
  return loadProjectRegistry('fixture.json', {
    readFileSync: () => JSON.stringify({
      schemaVersion: 1,
      projects: {
        alpha: { repos: ['owner/known'] },
        beta: { repos: ['owner/other'] },
      },
    }),
  });
}

function stubOctokit({ issues = [], comments = [], labels = [] } = {}) {
  const calls = { listForRepo: [], listComments: [], listLabelsForRepo: [], createLabel: [], addLabels: [], createComment: [] };
  return {
    calls,
    issues: {
      listForRepo: async (params) => {
        calls.listForRepo.push(params);
        return { data: (params.page || 1) > 1 ? [] : issues };
      },
      listComments: async (params) => {
        calls.listComments.push(params);
        return { data: (params.page || 1) > 1 ? [] : comments };
      },
      listLabelsForRepo: async (params) => {
        calls.listLabelsForRepo.push(params);
        return { data: (params.page || 1) > 1 ? [] : labels.map((name) => ({ name })) };
      },
      createLabel: async (params) => {
        calls.createLabel.push(params);
        return { data: {} };
      },
      addLabels: async (params) => {
        calls.addLabels.push(params);
        return { data: {} };
      },
      createComment: async (params) => {
        calls.createComment.push(params);
        return { data: {} };
      },
    },
  };
}

test('loadProjectRegistry rejects a missing file', () => {
  assert.throws(
    () => loadProjectRegistry('nope.json', { readFileSync: () => { throw new Error('ENOENT'); } }),
    /^Error: project registry:/,
  );
});

test('loadProjectRegistry rejects invalid JSON', () => {
  assert.throws(
    () => loadProjectRegistry('bad.json', { readFileSync: () => 'not json' }),
    /^Error: project registry:/,
  );
});

test('loadProjectRegistry rejects an unsupported schemaVersion', () => {
  assert.throws(
    () => loadProjectRegistry('v2.json', {
      readFileSync: () => JSON.stringify({ schemaVersion: 2, projects: { alpha: { repos: [] } } }),
    }),
    /^Error: project registry:/,
  );
});

test('loadProjectRegistry rejects an empty projects map', () => {
  assert.throws(
    () => loadProjectRegistry('empty.json', {
      readFileSync: () => JSON.stringify({ schemaVersion: 1, projects: {} }),
    }),
    /^Error: project registry:/,
  );
});

test('loadProjectRegistry rejects the same repo mapped to two slugs', () => {
  assert.throws(
    () => loadProjectRegistry('dup.json', {
      readFileSync: () => JSON.stringify({
        schemaVersion: 1,
        projects: {
          alpha: { repos: ['owner/Repo'] },
          beta: { repos: ['owner/repo'] },
        },
      }),
    }),
    /^Error: project registry:/,
  );
});

test('loadProjectRegistry accepts the real shipped config (config lint)', () => {
  const registry = loadProjectRegistry(SHIPPED_REGISTRY);
  assert.equal(registry.schemaVersion, 1);
  assert.ok(Object.keys(registry.projects).length > 0);
  assert.ok(registry.repoToSlug instanceof Map);
});

test('lifecycle repositories join issue sync without duplicating configured repositories', () => {
  assert.equal(typeof registryReconciler.mergeLifecycleIssueProjects, 'function');
  const configured = [{ id: 'existing', name: 'Existing', repos: { primary: 'owner/known' } }];
  const merged = registryReconciler.mergeLifecycleIssueProjects(configured, fixtureRegistry());

  assert.deepEqual(merged, [
    configured[0],
    { id: 'lifecycle-beta', name: 'beta', repos: { repo: 'owner/other' } },
  ]);
});

test('planReconciliation adds project + loop:triage in one action for a bare issue in a known repo', () => {
  const { actions, report } = planReconciliation({
    issues: [{ repo: 'owner/known', number: 1, labels: [], state: 'open' }],
    registry: fixtureRegistry(),
  });
  assert.deepEqual(actions, [
    { type: 'add-labels', repo: 'owner/known', number: 1, labels: ['project:alpha', 'loop:triage'] },
  ]);
  assert.equal(report.scanned, 1);
  assert.equal(report.labeled, 1);
  assert.equal(report.flagged, 0);
});

test('planReconciliation adds only loop:triage when a project label is already present', () => {
  const { actions } = planReconciliation({
    issues: [{ repo: 'owner/known', number: 2, labels: ['project:alpha'], state: 'open' }],
    registry: fixtureRegistry(),
  });
  assert.deepEqual(actions, [
    { type: 'add-labels', repo: 'owner/known', number: 2, labels: ['loop:triage'] },
  ]);
});

test('planReconciliation flags an unknown repo with needs-project + comment-once', () => {
  const { actions, report } = planReconciliation({
    issues: [{ repo: 'owner/unmapped', number: 3, labels: [], state: 'open' }],
    registry: fixtureRegistry(),
  });
  assert.deepEqual(actions[0], {
    type: 'add-labels',
    repo: 'owner/unmapped',
    number: 3,
    labels: ['needs-project', 'loop:triage'],
  });
  assert.equal(actions[1].type, 'comment-once');
  assert.equal(actions[1].marker, NEEDS_PROJECT_MARKER);
  assert.match(actions[1].body, /project registry/i);
  assert.equal(report.flagged, 1);
});

test('planReconciliation skips needs-project + comment when needs-project is already present', () => {
  const { actions } = planReconciliation({
    issues: [{ repo: 'owner/unmapped', number: 4, labels: ['needs-project', 'loop:triage'], state: 'open' }],
    registry: fixtureRegistry(),
  });
  assert.deepEqual(actions, []);
});

test('planReconciliation reports more than one loop:* label and takes no action', () => {
  const { actions, report } = planReconciliation({
    issues: [{ repo: 'owner/known', number: 5, labels: ['project:alpha', 'loop:triage', 'loop:ready'], state: 'open' }],
    registry: fixtureRegistry(),
  });
  assert.deepEqual(actions, []);
  assert.deepEqual(report.multipleLoopLabels, [
    { repo: 'owner/known', number: 5, labels: ['project:alpha', 'loop:triage', 'loop:ready'] },
  ]);
});

test('planReconciliation reports a project:* label whose slug is unknown', () => {
  const { actions, report } = planReconciliation({
    issues: [{ repo: 'owner/known', number: 6, labels: ['project:ghost', 'loop:triage'], state: 'open' }],
    registry: fixtureRegistry(),
  });
  assert.deepEqual(actions, []);
  assert.deepEqual(report.unknownProjectLabels, [
    { repo: 'owner/known', number: 6, label: 'project:ghost' },
  ]);
});

test('planReconciliation never emits a remove action across a mixed fixture set', () => {
  const { actions } = planReconciliation({
    issues: [
      { repo: 'owner/known', number: 1, labels: [], state: 'open' },
      { repo: 'owner/known', number: 2, labels: ['project:alpha'], state: 'open' },
      { repo: 'owner/unmapped', number: 3, labels: [], state: 'open' },
      { repo: 'owner/known', number: 5, labels: ['project:alpha', 'loop:triage', 'loop:ready'], state: 'open' },
      { repo: 'owner/known', number: 6, labels: ['project:ghost', 'loop:triage'], state: 'open' },
    ],
    registry: fixtureRegistry(),
  });
  assert.ok(actions.length > 0);
  for (const action of actions) {
    assert.ok(['add-labels', 'comment-once'].includes(action.type), `unexpected action type ${action.type}`);
    assert.ok(!/remove/i.test(action.type));
  }
});

test('runRegistryReconciler off mode returns immediately without any octokit call', async () => {
  const octokit = stubOctokit();
  const result = await runRegistryReconciler({
    octokit,
    registryPath: FIXTURE_REGISTRY,
    mode: 'off',
    log: () => {},
  });
  assert.deepEqual(result, { skipped: true });
  assert.equal(octokit.calls.listForRepo.length, 0);
});

test('runRegistryReconciler observe mode performs zero octokit write calls', async () => {
  const octokit = stubOctokit({ issues: [{ number: 1, labels: [] }] });
  const result = await runRegistryReconciler({
    octokit,
    registryPath: FIXTURE_REGISTRY,
    repos: ['owner/unmapped'],
    mode: 'observe',
    log: () => {},
  });
  assert.equal(octokit.calls.addLabels.length, 0);
  assert.equal(octokit.calls.createComment.length, 0);
  assert.equal(result.mode, 'observe');
  assert.ok(result.actions.length > 0);
});

test('runRegistryReconciler dispatch mode calls addLabels and createComment as planned', async () => {
  const octokit = stubOctokit({ issues: [{ number: 7, labels: [] }], comments: [] });
  const alerts = [];
  const result = await runRegistryReconciler({
    octokit,
    registryPath: FIXTURE_REGISTRY,
    repos: ['owner/unmapped'],
    mode: 'dispatch',
    appendAlert: async (entry) => alerts.push(entry),
    log: () => {},
  });
  assert.equal(result.mode, 'dispatch');
  assert.equal(octokit.calls.addLabels.length, 1);
  assert.deepEqual(octokit.calls.addLabels[0].labels, ['needs-project', 'loop:triage']);
  assert.equal(octokit.calls.createComment.length, 1);
  assert.match(octokit.calls.createComment[0].body, /project registry/i);
  assert.deepEqual(alerts.map(({ source, event, repo, number, reason }) => ({ source, event, repo, number, reason })), [{
    source: 'registry-reconciler', event: 'needs-project', repo: 'owner/unmapped', number: 7,
    reason: 'repository is not in the canonical project registry',
  }]);
});

test('dispatch provisions missing lifecycle labels before applying them', async () => {
  const octokit = stubOctokit({
    issues: [{ number: 1, labels: [] }],
    labels: ['loop:triage'],
  });
  await runRegistryReconciler({
    octokit,
    registryPath: FIXTURE_REGISTRY,
    repos: ['acme/example-suite'],
    mode: 'dispatch',
    log: () => {},
  });

  assert.equal(octokit.calls.listLabelsForRepo.length, 1);
  assert.deepEqual(octokit.calls.createLabel.map(({ name }) => name), ['project:acme-suite']);
  assert.deepEqual(octokit.calls.addLabels[0].labels, ['project:acme-suite', 'loop:triage']);
});

test('runRegistryReconciler dispatch comment-once skips when the marker already exists', async () => {
  const octokit = stubOctokit({
    issues: [{ number: 8, labels: [] }],
    comments: [{ body: `already noted ${NEEDS_PROJECT_MARKER}` }],
  });
  await runRegistryReconciler({
    octokit,
    registryPath: FIXTURE_REGISTRY,
    repos: ['owner/unmapped'],
    mode: 'dispatch',
    log: () => {},
  });
  assert.equal(octokit.calls.listComments.length, 1);
  assert.equal(octokit.calls.createComment.length, 0);
});

test('runRegistryReconciler skips pull requests', async () => {
  const octokit = stubOctokit({
    issues: [
      { number: 9, labels: [] },
      { number: 10, labels: [], pull_request: { url: 'https://example/pr' } },
    ],
  });
  const result = await runRegistryReconciler({
    octokit,
    registryPath: FIXTURE_REGISTRY,
    repos: ['owner/unmapped'],
    mode: 'observe',
    log: () => {},
  });
  assert.equal(result.report.scanned, 1);
});
