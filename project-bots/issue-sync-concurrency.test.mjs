import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { adoptImportedIssueTasks } from './github-issue-description.mjs';
import { reconcileGithubIssueTasks } from './github-task-sync.mjs';

const serverSource = await readFile(new URL('./server.mjs', import.meta.url), 'utf8');

// Run the real scheduled functions with controlled adapters, without starting
// Discord or the server's background timers. This preserves their shared state
// and await boundaries so overlapping scheduled passes can be reproduced.
function scheduledFunction(name) {
  const start = serverSource.indexOf(`async function ${name}(`);
  assert.notEqual(start, -1);
  const end = serverSource.indexOf('\nasync function ', start + 1);
  return serverSource.slice(start, end === -1 ? undefined : end);
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function fixture() {
  const repo = 'owner/mobile';
  const key = `${repo}#90`;
  const tasks = [{ id: 'mobile-90', column: 'triage', description: `${key} · https://github.com/${repo}/issues/90` }];
  const project = { id: 'mobile', name: 'Mobile', repos: { mobile: repo } };
  let disk = { mobile: { githubIssueTasks: {} } };
  let reads = 0;
  const context = vm.createContext({
    state: structuredClone(disk), projects: [project],
    provisioning: false, repoSyncing: false, issueSyncing: false,
    existingTasksCache: null,
    ISSUE_SYNC_ENABLED: true, FORGE_PROJECTION_MODE: 'dispatch',
    GITHUB_TOKEN: 'test', HERMES_PASSWORD: 'test', DISCORD_BOT_TOKEN: '', DISCORD_GUILD_ID: '',
    STATE_PATH: '/test/state.json', REGISTRY_PATH: '/test/projects.json', REGISTRY_RECONCILER_PATH: '/test/registry.json',
    LEDGER_URL: 'http://test', LEDGER_READ_TOKEN: 'test', WORK_PROJECTION_TIMEOUT_MS: 10,
    console: { log() {}, warn() {}, error() {} },
    loadProjects: async () => [project],
    loadProjectRegistry: () => ({ repoToSlug: new Map() }),
    mergeLifecycleIssueProjects: (projects) => projects,
    listWorkProjection: async () => [],
    loadJson: async () => { reads += 1; return structuredClone(disk); },
    saveState: async () => { disk = structuredClone(context.state); },
    listWorkspaceTasks: async () => tasks,
    listRepoIssues: async () => [],
    syncProjectReposIfNeeded: async () => {},
    syncProjectReposScheduled: async () => {},
    adoptImportedIssueTasks,
    reconcileGithubIssueTasks,
    splitRepo: (fullName) => { const [owner, repo] = fullName.split('/'); return { owner, repo }; },
    octokit: { issues: { get: async () => ({ data: { state: 'closed', state_reason: 'completed' } }) } },
    workspaceJson: async (_url, options) => Object.assign(tasks[0], JSON.parse(options.body)),
  });
  for (const name of ['syncProjectIssues', 'scheduledIssueSync', 'scheduledRepoSync', 'provisionProjects']) {
    vm.runInContext(scheduledFunction(name), context);
  }
  return { context, key, tasks, getDisk: () => disk, reads: () => reads };
}

test('closed-card adoption survives provisioning and repo ticks during the open-issue listing', async () => {
  const { context, key, tasks, getDisk, reads } = fixture();
  const entered = deferred();
  const listing = deferred();
  context.listRepoIssues = async () => { entered.resolve(); await listing.promise; return []; };
  const sync = context.scheduledIssueSync();
  await entered.promise;
  assert.equal(context.state.mobile.githubIssueTasks[key].taskId, 'mobile-90');

  try {
    await context.provisionProjects();
    await context.scheduledRepoSync();
    assert.equal(reads(), 1, 'other scheduled writers must not reload unsaved adopted mappings');
  } finally {
    listing.resolve();
    await sync;
  }

  assert.equal(tasks[0].column, 'done');
  assert.equal(getDisk().mobile.githubIssueTasks[key].issueState, 'closed');
  assert.equal(context.issueSyncing, false);
  await context.provisionProjects();
  assert.equal(reads(), 2, 'provisioning resumes on the next tick after issue sync finishes');
  assert.equal(context.provisioning, false);
  assert.equal(getDisk().mobile.githubIssueTasks[key].taskId, 'mobile-90');
});

test('provisioning and repository sync each exclude the other scheduled state writers', async () => {
  for (const [owner, adapter, flag] of [
    ['provisionProjects', 'syncProjectReposIfNeeded', 'provisioning'],
    ['scheduledRepoSync', 'syncProjectReposScheduled', 'repoSyncing'],
  ]) {
    const { context, reads } = fixture();
    const entered = deferred();
    const operation = deferred();
    context[adapter] = async () => { entered.resolve(); await operation.promise; };
    const running = context[owner]();
    await entered.promise;
    assert.equal(context[flag], true);
    try {
      for (const other of ['provisionProjects', 'scheduledRepoSync', 'scheduledIssueSync'].filter((name) => name !== owner)) {
        await context[other]();
      }
      assert.equal(reads(), 1, `${owner} must retain exclusive access across awaits`);
    } finally {
      operation.resolve();
      await running;
    }
    assert.equal(context[flag], false);
    await context.scheduledIssueSync();
    assert.equal(reads(), 2, 'the next issue tick proceeds after the active writer finishes');
  }
});

test('each scheduled writer releases its busy guard after an error', async () => {
  for (const [name, flag] of [
    ['provisionProjects', 'provisioning'],
    ['scheduledRepoSync', 'repoSyncing'],
    ['scheduledIssueSync', 'issueSyncing'],
  ]) {
    const { context, reads } = fixture();
    const loadProjects = context.loadProjects;
    context.loadProjects = async () => { throw new Error('test load failure'); };
    if (name === 'provisionProjects') await context[name](); // provisioning reports its own failures
    else await assert.rejects(context[name](), /test load failure/);
    assert.equal(context[flag], false);
    context.loadProjects = loadProjects;
    await context.scheduledIssueSync();
    assert.equal(reads(), 1);
  }
});
