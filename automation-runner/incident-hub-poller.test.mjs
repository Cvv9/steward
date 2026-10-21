import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createIncidentHubIncidentVerifier,
  createStewardClient,
  incidentIdempotencyKey,
  parseIncidentId,
  resolveIncidentHubMode,
  runIncidentHubPoller,
} from './incident-hub-poller.mjs';

const job = { id: 'incident-dispatch', kind: 'incident-dispatch', description: 'Incident Hub incident dispatch' };
const NOW = Date.parse('2026-07-27T12:00:00Z');

function issue({ number, incidentId, state = 'open', repo = 'acme/one', body, title = 'Service down' }) {
  return {
    number,
    state,
    title,
    html_url: `https://github.com/${repo}/issues/${number}`,
    body: body !== undefined ? body : `Incident Hub detected an outage.\n\n<!-- incident-hub-incident:${incidentId} -->`,
  };
}

// Records every Steward call so a test can prove what was and was not invoked.
function recordingSteward({ health = { status: 'ok', active: 0, queued: 0 }, task = { status: 'running' }, submit } = {}) {
  const calls = [];
  let counter = 0;
  return {
    calls,
    health: async () => { calls.push({ call: 'health' }); return health; },
    submitTask: async (payload) => {
      calls.push({ call: 'submitTask', payload });
      if (submit) return submit(payload);
      counter += 1;
      return { id: `STW-20260727-0000000${counter}`, status: 'queued' };
    },
    getTask: async (taskId) => { calls.push({ call: 'getTask', taskId }); return task; },
    cancelTask: async (taskId, reason) => { calls.push({ call: 'cancelTask', taskId, reason }); return { id: taskId, status: 'cancelled' }; },
  };
}

// A healthy host by default: half the disk free.
function fakeStatfs({ blocks = 1_000, bavail = 500 } = {}) {
  return async () => ({ blocks, bavail, bfree: bavail, bsize: 4_096 });
}

function makeDeps({
  issuesByRepo = {},
  state = {},
  steward = recordingSteward(),
  config = {},
  statfs = fakeStatfs(),
  verifyIncident = async (incidentId) => ({ state: 'resolved', incidentId, resolvedAt: NOW - 60_000 }),
} = {}) {
  const written = { path: null, value: null, count: 0 };
  const logs = [];
  const comments = [];
  return {
    written,
    logs,
    comments,
    steward,
    deps: {
      statfs,
      octokit: {
        issues: {
          listForRepo: async ({ owner, repo }) => ({ data: issuesByRepo[`${owner}/${repo}`] || [] }),
          get: async ({ owner, repo, issue_number }) => ({ data: (issuesByRepo[`${owner}/${repo}`] || []).find((item) => item.number === issue_number) }),
          createComment: async (args) => { comments.push(args); return { data: { id: comments.length } }; },
        },
      },
      steward,
      verifyIncident,
      splitRepo: (value) => {
        const [owner, name] = String(value || '').split('/');
        if (!owner || !name) throw new Error(`Invalid repo '${value}'`);
        return { owner, repo: name };
      },
      readJson: async () => structuredClone(state),
      writeJsonAtomic: async (path, value) => { written.path = path; written.value = value; written.count += 1; },
      log: (msg) => logs.push(msg),
      config: {
        mode: 'dispatch',
        githubToken: 'test-token',
        stewardConfigured: true,
        repos: ['acme/one'],
        maxPerRun: 2,
        maxInFlight: 2,
        stormThreshold: 3,
        stormMaxRepositories: 3,
        maxIssuesPerRepo: 30,
        statePath: 'memory://incident-hub-state',
        nowMs: NOW,
        ...config,
      },
    },
  };
}

function submissions(steward) {
  return steward.calls.filter((call) => call.call === 'submitTask');
}

// ---------- marker parsing ----------

test('parses the incident marker, and refuses to guess when it is absent or malformed', () => {
  assert.equal(parseIncidentId('text\n<!-- incident-hub-incident:inc-2026-07-27-a1 -->\nmore'), 'inc-2026-07-27-a1');
  assert.equal(parseIncidentId('<!--incident-hub-incident:INC_42-->'), 'INC_42');

  assert.equal(parseIncidentId(''), null, 'empty body');
  assert.equal(parseIncidentId(null), null, 'missing body');
  assert.equal(parseIncidentId('no marker here at all'), null, 'absent marker');
  assert.equal(parseIncidentId('<!-- incident-hub-incident: -->'), null, 'empty id');
  assert.equal(parseIncidentId('<!-- incident-hub-incident -->'), null, 'no colon');
  assert.equal(parseIncidentId('<!-- incident-hub-incident:has space -->'), null, 'spaced id');
  assert.equal(parseIncidentId('<!-- incident_hub_incident:abc -->'), null, 'wrong marker name');
  assert.equal(
    parseIncidentId('<!-- incident-hub-incident:one -->\n<!-- incident-hub-incident:two -->'),
    null,
    'two different ids is ambiguous, not a guess',
  );
  assert.equal(
    parseIncidentId('<!-- incident-hub-incident:same -->\n<!-- incident-hub-incident:same -->'),
    'same',
    'a repeated identical marker is still unambiguous',
  );
});

test('an unparseable issue is skipped and logged without a submission', async () => {
  const { deps, steward, logs } = makeDeps({
    issuesByRepo: {
      'acme/one': [
        issue({ number: 11, body: 'Incident Hub incident with no marker' }),
        issue({ number: 12, body: '<!-- incident-hub-incident: -->' }),
      ],
    },
  });
  const result = await runIncidentHubPoller(job, deps);

  assert.deepEqual(submissions(steward), []);
  const skipped = result.actions.filter((action) => action.action === 'skipped');
  assert.equal(skipped.length, 2);
  assert.deepEqual(skipped.map((action) => action.issue), [11, 12]);
  assert.deepEqual(
    [...new Set(skipped.map((action) => action.reason))],
    ['missing or malformed incident-hub-incident marker'],
  );
  assert.equal(logs.filter((line) => line.includes('no readable')).length, 2);
});

// ---------- idempotency key ----------

test('the per-incident idempotency key is exactly incident:<incidentId>', async () => {
  assert.equal(incidentIdempotencyKey('inc-9'), 'incident:inc-9');

  const { deps, steward } = makeDeps({
    issuesByRepo: { 'acme/one': [issue({ number: 5, incidentId: 'inc-9' })] },
  });
  await runIncidentHubPoller(job, deps);

  assert.equal(submissions(steward).length, 1);
  assert.equal(submissions(steward)[0].payload.idempotencyKey, 'incident:inc-9');
});

test('a submission passes repositories explicitly and asks for a Buzz thread', async () => {
  const { deps, steward } = makeDeps({
    issuesByRepo: { 'acme/one': [issue({ number: 5, incidentId: 'inc-9' })] },
  });
  await runIncidentHubPoller(job, deps);

  const { payload } = submissions(steward)[0];
  assert.deepEqual(payload.repositories, ['acme/one']);
  assert.deepEqual(payload.alert.repositories, ['acme/one']);
  assert.equal(payload.notifyBuzz, true);
  // Explicit repositories keep steward-control's instruction-text repo matching
  // from ever being consulted.
  assert.ok(payload.repositories.length > 0);
  assert.match(payload.instruction, /Pause for approval before pushing/);
});

test('every incident is submitted in triage mode, single and storm alike', async () => {
  const { deps, steward } = makeDeps({
    issuesByRepo: { 'acme/one': [issue({ number: 5, incidentId: 'inc-9' })] },
  });
  await runIncidentHubPoller(job, deps);
  assert.equal(submissions(steward)[0].payload.mode, 'triage');

  const storm = makeDeps({
    issuesByRepo: {
      'acme/one': [1, 2, 3, 4, 5].map((n) => issue({ number: n, incidentId: `inc-${n}` })),
    },
  });
  await runIncidentHubPoller(job, storm.deps);
  assert.equal(submissions(storm.steward).length, 1);
  assert.equal(submissions(storm.steward)[0].payload.mode, 'triage');
});

// ---------- modes ----------

test('mode off does no work at all, and an unknown mode behaves as off', async () => {
  for (const mode of ['off', '', undefined, 'DISPATCH_NOW', 'yes', 'true', 'on']) {
    const { deps, steward } = makeDeps({
      issuesByRepo: { 'acme/one': [issue({ number: 1, incidentId: 'inc-1' })] },
      config: { mode },
    });
    let githubCalls = 0;
    deps.octokit.issues.listForRepo = async () => { githubCalls += 1; return { data: [] }; };
    const result = await runIncidentHubPoller(job, deps);
    assert.deepEqual(steward.calls, [], `mode=${mode} must not call steward`);
    assert.equal(githubCalls, 0, `mode=${mode} must not poll GitHub`);
    assert.match(result.content, /mode=off/);
  }

  assert.equal(resolveIncidentHubMode('dispatch'), 'dispatch');
  assert.equal(resolveIncidentHubMode(' Observe '), 'observe');
  assert.equal(resolveIncidentHubMode('dispatchable'), 'off');
  assert.equal(resolveIncidentHubMode(null), 'off');
});

test('observe reports what it would submit without submitting or writing state', async () => {
  const { deps, steward, logs, written } = makeDeps({
    issuesByRepo: { 'acme/one': [issue({ number: 1, incidentId: 'inc-1' })] },
    config: { mode: 'observe' },
  });
  const result = await runIncidentHubPoller(job, deps);

  assert.deepEqual(submissions(steward), []);
  assert.equal(steward.calls.filter((call) => call.call === 'health').length, 1, 'observe is an honest dry run');
  assert.equal(result.actions.filter((action) => action.action === 'observed').length, 1);
  assert.equal(result.actions[0].idempotencyKey, 'incident:inc-1');
  assert.equal(written.count, 0, 'observe writes nothing');
  assert.ok(logs.some((line) => line.includes('would submit incident:inc-1')));
});

test('dispatch submits and records the task against the incident', async () => {
  const { deps, steward, written } = makeDeps({
    issuesByRepo: { 'acme/one': [issue({ number: 1, incidentId: 'inc-1' })] },
  });
  const result = await runIncidentHubPoller(job, deps);

  assert.equal(submissions(steward).length, 1);
  assert.equal(result.actions.find((action) => action.action === 'submitted').taskId, 'STW-20260727-00000001');
  assert.equal(written.value['inc-1'].taskId, 'STW-20260727-00000001');
});

test('an incident already dispatched is not resubmitted on the next poll', async () => {
  const { deps, steward } = makeDeps({
    issuesByRepo: { 'acme/one': [issue({ number: 1, incidentId: 'inc-1' })] },
    state: { 'inc-1': { taskId: 'STW-20260727-00000001', repo: 'acme/one', issue: 1, submittedAt: '2026-07-27T11:00:00Z' } },
  });
  await runIncidentHubPoller(job, deps);

  assert.deepEqual(steward.calls, [], 'no health probe and no submission for a known incident');
});

// ---------- per-run cap ----------

test('the per-run cap bounds submissions below the storm threshold', async () => {
  const { deps, steward } = makeDeps({
    issuesByRepo: {
      'acme/one': [
        issue({ number: 1, incidentId: 'inc-1' }),
        issue({ number: 2, incidentId: 'inc-2' }),
        issue({ number: 3, incidentId: 'inc-3' }),
      ],
    },
    config: { maxPerRun: 2, stormThreshold: 5 },
  });
  const result = await runIncidentHubPoller(job, deps);

  assert.equal(submissions(steward).length, 2, 'third incident waits for the next poll');
  assert.deepEqual(
    submissions(steward).map((call) => call.payload.idempotencyKey),
    ['incident:inc-1', 'incident:inc-2'],
  );
  assert.match(result.content, /cap 2/);
});

// ---------- storm coalescing ----------

test('a storm above the threshold becomes exactly one shared-dependency task', async () => {
  const incidents = [1, 2, 3, 4, 5].map((n) => issue({
    number: n,
    incidentId: `inc-${n}`,
    repo: 'acme/one',
  }));
  const { deps, steward, logs, written } = makeDeps({
    issuesByRepo: { 'acme/one': incidents },
    config: { stormThreshold: 3, maxPerRun: 2 },
  });
  const result = await runIncidentHubPoller(job, deps);

  assert.equal(submissions(steward).length, 1, 'five simultaneous incidents are one incident');
  const { payload } = submissions(steward)[0];
  assert.match(payload.idempotencyKey, /^incident:storm:[0-9a-f]{16}$/);
  assert.match(payload.instruction, /Treat this as ONE incident/);
  assert.match(payload.instruction, /investigate a shared dependency first/);
  assert.deepEqual(payload.alert.incidentIds, ['inc-1', 'inc-2', 'inc-3', 'inc-4', 'inc-5']);
  // The full list is logged even though only one task is submitted.
  const stormLog = logs.find((line) => line.includes('storm:'));
  for (const id of ['inc-1', 'inc-2', 'inc-3', 'inc-4', 'inc-5']) {
    assert.ok(stormLog.includes(id), `${id} missing from the storm log`);
    assert.ok(payload.instruction.includes(id), `${id} missing from the instruction`);
    assert.equal(written.value[id].coalesced, payload.idempotencyKey);
  }
  assert.match(result.content, /coalesced 5 simultaneous incidents into one task/);
});

test('at the threshold exactly, incidents stay individual and the cap still applies', async () => {
  const { deps, steward } = makeDeps({
    issuesByRepo: {
      'acme/one': [1, 2, 3].map((n) => issue({ number: n, incidentId: `inc-${n}` })),
    },
    config: { stormThreshold: 3, maxPerRun: 2 },
  });
  await runIncidentHubPoller(job, deps);

  assert.equal(submissions(steward).length, 2, 'coalescing starts strictly above the threshold');
  assert.ok(submissions(steward).every((call) => call.payload.idempotencyKey.startsWith('incident:inc-')));
});

test('a storm caps how many repositories are prepared as worktrees', async () => {
  const repos = ['acme/a', 'acme/b', 'acme/c', 'acme/d'];
  const issuesByRepo = Object.fromEntries(repos.map((repo, index) => [
    repo,
    [issue({ number: index + 1, incidentId: `inc-${index + 1}`, repo })],
  ]));
  const { deps, steward } = makeDeps({
    issuesByRepo,
    config: { repos, stormThreshold: 3, stormMaxRepositories: 2 },
  });
  await runIncidentHubPoller(job, deps);

  const { payload } = submissions(steward)[0];
  assert.deepEqual(payload.repositories, ['acme/a', 'acme/b']);
  assert.deepEqual(payload.alert.repositories, payload.repositories);
  assert.match(payload.instruction, /Only the first 2 of 4 repositories were prepared/);
});

// ---------- resolution ----------

test('a closed labelled issue cancels the still-open task for that incident', async () => {
  const steward = recordingSteward({ task: { status: 'running' } });
  const { deps, written } = makeDeps({
    steward,
    issuesByRepo: {
      'acme/one': [issue({ number: 1, incidentId: 'inc-1', state: 'closed' })],
    },
    state: { 'inc-1': { taskId: 'STW-20260727-00000001', repo: 'acme/one', issue: 1, submittedAt: '2026-07-27T11:00:00Z' } },
  });
  const result = await runIncidentHubPoller(job, deps);

  assert.deepEqual(
    steward.calls.map((call) => call.call),
    ['getTask', 'cancelTask'],
    'a self-healed incident must not leave a zombie fix task running',
  );
  assert.equal(steward.calls[1].taskId, 'STW-20260727-00000001');
  assert.match(steward.calls[1].reason, /recovered/);
  assert.equal(result.actions.find((action) => action.action === 'cancelled').taskId, 'STW-20260727-00000001');
  assert.equal(written.value['inc-1'].resolution, 'cancelled');
});

test('a closed issue whose task already finished is not cancelled again', async () => {
  const steward = recordingSteward({ task: { status: 'completed' } });
  const { deps, written } = makeDeps({
    steward,
    issuesByRepo: {
      'acme/one': [issue({ number: 1, incidentId: 'inc-1', state: 'closed' })],
    },
    state: { 'inc-1': { taskId: 'STW-20260727-00000001', repo: 'acme/one', issue: 1, submittedAt: '2026-07-27T11:00:00Z' } },
  });
  await runIncidentHubPoller(job, deps);

  assert.deepEqual(steward.calls.map((call) => call.call), ['getTask']);
  assert.equal(written.value['inc-1'].resolution, 'task already completed');
});

test('a closed issue that was never dispatched is ignored', async () => {
  const steward = recordingSteward();
  const { deps } = makeDeps({
    steward,
    issuesByRepo: {
      'acme/one': [issue({ number: 1, incidentId: 'inc-1', state: 'closed' })],
    },
  });
  await runIncidentHubPoller(job, deps);

  assert.deepEqual(steward.calls, []);
});

test('a linked issue outside the recent listing is re-read by exact number before cancellation', async () => {
  const steward = recordingSteward();
  const { deps } = makeDeps({
    steward,
    state: { 'inc-1': { taskId: 'task-1', repo: 'acme/one', issue: 41, submittedAt: '2026-07-27T11:00:00Z' } },
  });
  const reads = [];
  deps.octokit.issues.get = async (args) => {
    reads.push(args);
    return { data: issue({ number: 41, incidentId: 'inc-1', state: 'closed' }) };
  };
  await runIncidentHubPoller(job, deps);
  assert.deepEqual(reads.map((value) => value.issue_number), [41]);
  assert.equal(steward.calls.filter((call) => call.call === 'cancelTask').length, 1);
});

test('missing recovery proof, changed issue identity, and API failure all leave the task running', async () => {
  for (const verification of [
    { state: 'resolved', incidentId: 'other', resolvedAt: NOW - 1 },
    { state: 'resolved', incidentId: 'inc-1' },
    { state: 'active', incidentId: 'inc-1' },
    { state: 'unknown' },
  ]) {
    const steward = recordingSteward();
    const { deps, written } = makeDeps({
      steward,
      issuesByRepo: { 'acme/one': [issue({ number: 1, incidentId: 'inc-1', state: 'closed' })] },
      state: { 'inc-1': { taskId: 'task-1', repo: 'acme/one', issue: 1, submittedAt: '2026-07-27T11:00:00Z' } },
      verifyIncident: async () => verification,
    });
    await runIncidentHubPoller(job, deps);
    assert.deepEqual(steward.calls, [], JSON.stringify(verification));
    assert.equal(written.count, 0);
  }
  const broken = makeDeps({
    issuesByRepo: { 'acme/one': [issue({ number: 1, incidentId: 'inc-1', state: 'closed' })] },
    state: { 'inc-1': { taskId: 'task-1', repo: 'acme/one', issue: 1, submittedAt: '2026-07-27T11:00:00Z' } },
    verifyIncident: async () => { throw new Error('unavailable'); },
  });
  const result = await runIncidentHubPoller(job, broken.deps);
  assert.deepEqual(broken.steward.calls, []);
  assert.match(result.actions.find((action) => action.action === 'error').error, /unavailable/);
});

test('one closed issue cannot cancel a shared storm task while another linked incident remains open', async () => {
  const steward = recordingSteward();
  const { deps } = makeDeps({
    steward,
    issuesByRepo: { 'acme/one': [
      issue({ number: 1, incidentId: 'inc-1', state: 'closed' }),
      issue({ number: 2, incidentId: 'inc-2', state: 'open' }),
    ] },
    state: {
      'inc-1': { taskId: 'storm-task', repo: 'acme/one', issue: 1, submittedAt: '2026-07-27T11:00:00Z' },
      'inc-2': { taskId: 'storm-task', repo: 'acme/one', issue: 2, submittedAt: '2026-07-27T11:00:00Z' },
    },
  });
  await runIncidentHubPoller(job, deps);
  assert.deepEqual(steward.calls, []);
});

test('the shared live reader checks Incident Hub identity, status, and resolvedAt', async () => {
  const reader = (incident) => createIncidentHubIncidentVerifier({
    baseUrl: 'https://incident-hub.example', token: 'test',
    fetchImpl: async () => ({ ok: true, json: async () => ({ data: { incident } }) }),
  });
  assert.equal((await reader({ incidentId: 'inc-1', status: 'resolved', resolvedAt: NOW })('inc-1')).state, 'resolved');
  for (const incident of [
    { incidentId: 'other', status: 'resolved', resolvedAt: NOW },
    { incidentId: 'inc-1', status: 'resolved' },
    { incidentId: 'inc-1', status: 'open', resolvedAt: NOW },
  ]) {
    const result = await reader(incident)('inc-1');
    assert.notEqual(result.state, 'resolved');
  }
});

// ---------- host health ----------

test('a host that is low on disk dispatches nothing', async () => {
  const { deps, steward, written } = makeDeps({
    issuesByRepo: { 'acme/one': [issue({ number: 1, incidentId: 'inc-1' })] },
    statfs: fakeStatfs({ blocks: 1_000, bavail: 90 }),
  });
  const result = await runIncidentHubPoller(job, deps);

  // The 2026-07-27 outage: an incident anywhere else would have put a fresh
  // clone and an agent run on a box that was already out of disk.
  assert.deepEqual(steward.calls, [], 'not even a health probe, let alone a dispatch');
  assert.match(result.content, /local disk 9\.0% free, below the 15% floor/);
  assert.equal(written.count, 0);
});

test('the disk floor is configurable and an unreadable reading fails closed', async () => {
  const permissive = makeDeps({
    issuesByRepo: { 'acme/one': [issue({ number: 1, incidentId: 'inc-1' })] },
    statfs: fakeStatfs({ blocks: 1_000, bavail: 90 }),
    config: { minFreeDiskPercent: 5 },
  });
  await runIncidentHubPoller(job, permissive.deps);
  assert.equal(submissions(permissive.steward).length, 1, '9% free clears a 5% floor');

  const unreadable = makeDeps({
    issuesByRepo: { 'acme/one': [issue({ number: 1, incidentId: 'inc-1' })] },
    statfs: async () => { throw new Error('EACCES'); },
  });
  const unreadableResult = await runIncidentHubPoller(job, unreadable.deps);
  assert.deepEqual(submissions(unreadable.steward), []);
  assert.match(unreadableResult.content, /local disk unreadable/);

  const garbled = makeDeps({
    issuesByRepo: { 'acme/one': [issue({ number: 1, incidentId: 'inc-1' })] },
    statfs: async () => ({ blocks: 0, bavail: 0 }),
  });
  await runIncidentHubPoller(job, garbled.deps);
  assert.deepEqual(submissions(garbled.steward), []);
});

// ---------- traceability ----------

test('a dispatched incident gets exactly one comment naming its task and thread', async () => {
  const steward = recordingSteward();
  steward.submitTask = async (payload) => {
    steward.calls.push({ call: 'submitTask', payload });
    return { id: 'STW-20260727-00000001', status: 'queued', buzz: { rootEventId: 'e'.repeat(64) } };
  };
  const { deps, comments } = makeDeps({
    steward,
    issuesByRepo: { 'acme/one': [issue({ number: 7, incidentId: 'inc-1' })] },
  });
  const result = await runIncidentHubPoller(job, deps);

  assert.equal(comments.length, 1, 'one comment at submit time, not a progress feed');
  assert.equal(comments[0].owner, 'acme');
  assert.equal(comments[0].repo, 'one');
  assert.equal(comments[0].issue_number, 7);
  // The task id must survive a rebuild of the VM that holds the state file.
  assert.match(comments[0].body, /STW-20260727-00000001/);
  assert.match(comments[0].body, new RegExp('e'.repeat(64)));
  assert.match(comments[0].body, /pauses for human approval/);
  assert.equal(result.actions.filter((action) => action.action === 'linked').length, 1);
});

test('observe mode never comments, and a failed comment does not fail the dispatch', async () => {
  const quiet = makeDeps({
    issuesByRepo: { 'acme/one': [issue({ number: 7, incidentId: 'inc-1' })] },
    config: { mode: 'observe' },
  });
  await runIncidentHubPoller(job, quiet.deps);
  assert.deepEqual(quiet.comments, [], 'a dry run writes nothing anywhere');

  const broken = makeDeps({
    issuesByRepo: { 'acme/one': [issue({ number: 7, incidentId: 'inc-1' })] },
  });
  broken.deps.octokit.issues.createComment = async () => { throw new Error('issues are disabled'); };
  const result = await runIncidentHubPoller(job, broken.deps);

  assert.equal(submissions(broken.steward).length, 1);
  assert.equal(broken.written.value['inc-1'].taskId, 'STW-20260727-00000001', 'the task is still recorded');
  assert.match(result.actions.find((action) => action.action === 'error').error, /comment: issues are disabled/);
});

// ---------- backpressure and allowlist ----------

test('a backed-up steward queue skips the whole run', async () => {
  const steward = recordingSteward({ health: { status: 'ok', active: 2, queued: 1 } });
  const { deps, written } = makeDeps({
    steward,
    issuesByRepo: { 'acme/one': [issue({ number: 1, incidentId: 'inc-1' })] },
    config: { maxInFlight: 2 },
  });
  const result = await runIncidentHubPoller(job, deps);

  assert.deepEqual(submissions(steward), []);
  assert.match(result.content, /3 task\(s\) already in flight \(ceiling 2\)/);
  assert.equal(written.count, 0);
});

test('an unreachable or unreadable health endpoint fails closed', async () => {
  const unreachable = recordingSteward();
  unreachable.health = async () => { throw new Error('ECONNREFUSED'); };
  const first = makeDeps({
    steward: unreachable,
    issuesByRepo: { 'acme/one': [issue({ number: 1, incidentId: 'inc-1' })] },
  });
  const unreachableResult = await runIncidentHubPoller(job, first.deps);
  assert.deepEqual(submissions(unreachable), []);
  assert.match(unreachableResult.content, /health could not be read/);

  const garbled = recordingSteward({ health: { status: 'ok' } });
  const second = makeDeps({
    steward: garbled,
    issuesByRepo: { 'acme/one': [issue({ number: 1, incidentId: 'inc-1' })] },
  });
  const garbledResult = await runIncidentHubPoller(job, second.deps);
  assert.deepEqual(submissions(garbled), []);
  assert.match(garbledResult.content, /health response was unreadable/);
});

test('nothing is dispatched without a repository allowlist, and unresolvable repos are skipped', async () => {
  const empty = makeDeps({
    issuesByRepo: { 'acme/one': [issue({ number: 1, incidentId: 'inc-1' })] },
    config: { repos: [] },
  });
  const emptyResult = await runIncidentHubPoller(job, empty.deps);
  assert.deepEqual(empty.steward.calls, []);
  assert.match(emptyResult.content, /allowlist is empty/);

  const bad = makeDeps({ config: { repos: ['not-a-repository'] } });
  const badResult = await runIncidentHubPoller(job, bad.deps);
  assert.deepEqual(submissions(bad.steward), []);
  assert.equal(
    badResult.actions.find((action) => action.action === 'skipped').reason,
    'repository could not be resolved',
  );
});

test('only labelled issues in allowlisted repositories are polled', async () => {
  const seen = [];
  const { deps } = makeDeps({ config: { repos: ['acme/one'] } });
  deps.octokit.issues.listForRepo = async (args) => { seen.push(args); return { data: [] }; };
  await runIncidentHubPoller(job, deps);

  assert.equal(seen.length, 1);
  assert.equal(seen[0].labels, 'incident:dispatchable');
  assert.equal(seen[0].state, 'all');
  assert.equal(seen[0].owner, 'acme');
  assert.equal(seen[0].repo, 'one');
});

// ---------- approval authority ----------

test('the poller never approves or steers, and its client cannot', async () => {
  const requests = [];
  const client = createStewardClient({
    baseUrl: 'http://steward-control:8792',
    token: 'submit-only-token',
    fetchImpl: async (url, options) => {
      requests.push({ url, method: options.method });
      const body = url.endsWith('/health')
        ? { status: 'ok', active: 0, queued: 0 }
        : { id: 'STW-20260727-000000AA', status: 'queued' };
      return { ok: true, json: async () => body };
    },
  });

  // The submission-only surface has no approval verbs to call.
  assert.deepEqual(Object.keys(client).sort(), ['cancelTask', 'getTask', 'health', 'submitTask']);
  assert.equal(client.approve, undefined);
  assert.equal(client.steer, undefined);

  const { deps } = makeDeps({
    steward: client,
    issuesByRepo: { 'acme/one': [issue({ number: 1, incidentId: 'inc-1' })] },
  });
  await runIncidentHubPoller(job, deps);

  assert.deepEqual(requests.map((request) => `${request.method} ${request.url}`), [
    'GET http://steward-control:8792/integrations/steward/health',
    'POST http://steward-control:8792/integrations/steward/v1/tasks',
  ]);
  for (const request of requests) {
    assert.doesNotMatch(request.url, /\/(approve|steer|deny)\b/, 'approval authority stays with Buzz');
  }
});

// ---------- state hygiene ----------

test('dispatch bookkeeping older than the retention window is pruned', async () => {
  const { deps, written } = makeDeps({
    state: {
      'inc-old': { taskId: 'STW-20260501-00000001', submittedAt: '2026-05-01T00:00:00Z', resolvedAt: '2026-05-02T00:00:00Z' },
      'inc-recent': { taskId: 'STW-20260726-00000001', submittedAt: '2026-07-26T00:00:00Z' },
    },
  });
  await runIncidentHubPoller(job, deps);

  assert.deepEqual(Object.keys(written.value), ['inc-recent']);
});
