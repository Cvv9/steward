import assert from 'node:assert/strict';
import test from 'node:test';

import {
  planGatekeeper,
  resolveGatekeeperMode,
  runGatekeeper,
} from './gatekeeper.mjs';

const FP_A = 'a'.repeat(64);
const FP_B = 'b'.repeat(64);
const FP_C = 'c'.repeat(64);

const NOW = Date.parse('2026-08-14T00:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n) => new Date(NOW - n * DAY).toISOString();

// A registry with an enabled repo (acme/alpha), a lifecycleDisabled repo
// (acme/beta), and — by omission — unmapped repos like acme/ghost.
const REGISTRY = {
  schemaVersion: 1,
  projects: {
    alpha: { repos: ['acme/alpha'], lifecycleDisabled: false },
    beta: { repos: ['acme/beta'], lifecycleDisabled: true },
  },
};
const REPO_STATUSES = {
  'acme/alpha': { ok: true, archived: false },
  'acme/beta': { ok: true, archived: false },
};
const gatePlan = (args) => planGatekeeper({ ...args, repoStatuses: REPO_STATUSES });

function issue(overrides = {}) {
  return {
    repo: 'acme/alpha',
    number: 1,
    title: 'A ticket',
    body: '',
    labels: ['loop:triage'],
    createdAt: daysAgo(1),
    ...overrides,
  };
}

function incidentBody(id) {
  return `<!-- incident-hub-incident:${id} -->\nSomething broke.`;
}

function findingBody(fp) {
  return `<!-- audit-finding:${fp} -->\nAn audit finding.`;
}

// A GitHub double that records every write and lists issues/comments from
// fixtures. No paginate(): the module's fallback pagination is exercised.
function recordingOctokit({ issuesByRepo = {}, commentsByIssue = {}, throwCommentsFor = null, failCreateComment = false } = {}) {
  const calls = [];
  return {
    calls,
    repos: { get: async ({ owner, repo }) => ({ data: { full_name: `${owner}/${repo}`, archived: false } }) },
    issues: {
      listForRepo: async ({ owner, repo }) => {
        calls.push({ call: 'listForRepo', repo: `${owner}/${repo}` });
        return { data: issuesByRepo[`${owner}/${repo}`] || [] };
      },
      listComments: async ({ owner, repo, issue_number }) => {
        const key = `${owner}/${repo}#${issue_number}`;
        calls.push({ call: 'listComments', key });
        if (throwCommentsFor && key === throwCommentsFor) throw new Error('comments boom');
        return { data: commentsByIssue[key] || [] };
      },
      createComment: async (args) => { calls.push({ call: 'createComment', args }); if (failCreateComment) throw new Error('comment write failed'); return { data: { id: calls.length } }; },
      addLabels: async (args) => { calls.push({ call: 'addLabels', args }); return { data: {} }; },
      update: async (args) => { calls.push({ call: 'update', args }); return { data: {} }; },
    },
  };
}

function ghIssue(overrides = {}) {
  return {
    number: 1,
    title: 'A ticket',
    body: '',
    labels: [{ name: 'loop:triage' }],
    created_at: daysAgo(1),
    ...overrides,
  };
}

function digestCollector() {
  const entries = [];
  return { entries, appendDigest: async (entry) => { entries.push(entry); } };
}

const verdictFor = (plan, repo, number) => plan.verdicts.find((v) => v.repo === repo && v.number === number);

// ---------- 1. mode resolution ----------

test('mode resolution: junk falls back to observe; off/observe/dispatch pass through', () => {
  assert.equal(resolveGatekeeperMode('nonsense'), 'observe');
  assert.equal(resolveGatekeeperMode(''), 'observe');
  assert.equal(resolveGatekeeperMode(undefined), 'observe');
  assert.equal(resolveGatekeeperMode('off'), 'off');
  assert.equal(resolveGatekeeperMode('observe'), 'observe');
  assert.equal(resolveGatekeeperMode('DISPATCH'), 'dispatch');
});

// ---------- 2. stale incident (boundary) ----------

test('resolved incident closes only with authoritative Incident Hub evidence', () => {
  const iss = issue({ number: 10, body: incidentBody('INC1'), createdAt: daysAgo(30) });
  const comments = { 'acme/alpha#10': [{ body: '<!-- incident-hub-action: restart -->', createdAt: daysAgo(8) }] };
  const plan = gatePlan({ issues: [iss], commentsByIssue: comments, intakeState: { findings: {} }, registry: REGISTRY, now: NOW, staleDays: 7, incidentStates: { INC1: { state: 'resolved', incidentId: 'INC1', resolvedAt: NOW - DAY, evidence: 'recovered' } } });
  assert.deepEqual({ kind: 'close', reason: 'stale' }, { kind: verdictFor(plan, 'acme/alpha', 10).kind, reason: verdictFor(plan, 'acme/alpha', 10).reason });
});

test('a resolved label without matching incident identity and resolvedAt cannot close', () => {
  const iss = issue({ number: 10, body: incidentBody('INC1'), createdAt: daysAgo(30) });
  for (const verification of [
    { state: 'resolved', incidentId: 'INC1' },
    { state: 'resolved', incidentId: 'OTHER', resolvedAt: NOW - DAY },
    { state: 'active', incidentId: 'INC1', resolvedAt: NOW - DAY },
  ]) {
    const plan = gatePlan({ issues: [iss], commentsByIssue: {}, intakeState: { findings: {} }, registry: REGISTRY, now: NOW, staleDays: 7, incidentStates: { INC1: verification } });
    assert.notEqual(verdictFor(plan, 'acme/alpha', 10).kind, 'close');
  }
});

test('other Gatekeeper closure rules cannot bypass Incident Hub recovery proof', () => {
  const iss = issue({ repo: 'acme/beta', number: 14, labels: ['loop:triage', 'incident:dispatchable'], body: incidentBody('INC4') });
  const plan = gatePlan({ issues: [iss], commentsByIssue: {}, intakeState: { findings: {} }, registry: REGISTRY, now: NOW, incidentStates: { INC4: { state: 'active', incidentId: 'INC4' } } });
  assert.notEqual(verdictFor(plan, 'acme/beta', 14).kind, 'close');
  const missingMarker = gatePlan({ issues: [{ ...iss, body: 'unreadable marker' }], commentsByIssue: {}, intakeState: { findings: {} }, registry: REGISTRY, now: NOW });
  assert.equal(verdictFor(missingMarker, 'acme/beta', 14).kind, 'needs-human');
});

test('an old active incident remains confirmed', () => {
  const iss = issue({ number: 11, body: incidentBody('INC2'), createdAt: daysAgo(30) });
  const comments = { 'acme/alpha#11': [{ body: '<!-- incident-hub-action: restart -->', createdAt: daysAgo(7) }] };
  const plan = gatePlan({ issues: [iss], commentsByIssue: comments, intakeState: { findings: {} }, registry: REGISTRY, now: NOW, staleDays: 7, incidentStates: { INC2: { state: 'active' } } });
  assert.equal(verdictFor(plan, 'acme/alpha', 11).kind, 'confirm');
});

test('an incident with unavailable authoritative state needs a human', () => {
  const iss = issue({ number: 12, body: incidentBody('INC3'), createdAt: daysAgo(8) });
  const plan = gatePlan({ issues: [iss], commentsByIssue: {}, intakeState: { findings: {} }, registry: REGISTRY, now: NOW, staleDays: 7 });
  const v = verdictFor(plan, 'acme/alpha', 12);
  assert.equal(v.kind, 'needs-human');
});

test('stale incident: a fresh incident confirms', () => {
  const iss = issue({ number: 13, body: incidentBody('INC4'), createdAt: daysAgo(1) });
  const plan = gatePlan({ issues: [iss], commentsByIssue: {}, intakeState: { findings: {} }, registry: REGISTRY, now: NOW, staleDays: 7, incidentStates: { INC4: { state: 'active' } } });
  assert.equal(verdictFor(plan, 'acme/alpha', 13).kind, 'confirm');
});

// ---------- 3. resolved finding ----------

test('resolved finding: a resolvedCommentedAt entry closes as stale with the auditId in the evidence', () => {
  const iss = issue({ number: 20, body: findingBody(FP_A) });
  const intakeState = { findings: { [FP_A]: { auditId: 'upstream-releases', resolvedCommentedAt: daysAgo(2), repo: 'acme/alpha' } } };
  const plan = gatePlan({ issues: [iss], commentsByIssue: {}, intakeState, registry: REGISTRY, now: NOW, staleDays: 7, findingStates: { [FP_A]: { state: 'absent' } } });
  const v = verdictFor(plan, 'acme/alpha', 20);
  assert.equal(v.kind, 'close');
  assert.equal(v.reason, 'stale');
  assert.match(v.evidence, /upstream-releases/);
});

// ---------- 4. duplicate ----------

test('duplicate: three issues sharing a fingerprint keep the oldest and close the two newer as duplicate', () => {
  const oldest = issue({ number: 30, body: findingBody(FP_B), createdAt: daysAgo(10) });
  const middle = issue({ number: 31, body: findingBody(FP_B), createdAt: daysAgo(5) });
  const newest = issue({ number: 32, body: findingBody(FP_B), createdAt: daysAgo(1) });
  // Fingerprint is known (not resolved) so the survivor confirms rather than
  // falling to needs-human.
  const intakeState = { findings: { [FP_B]: { auditId: 'aud', repo: 'acme/alpha' } } };
  const plan = gatePlan({ issues: [newest, oldest, middle], commentsByIssue: {}, intakeState, registry: REGISTRY, now: NOW, staleDays: 7 });

  assert.equal(verdictFor(plan, 'acme/alpha', 30).kind, 'confirm');
  for (const number of [31, 32]) {
    const v = verdictFor(plan, 'acme/alpha', number);
    assert.equal(v.kind, 'close');
    assert.equal(v.reason, 'duplicate');
    assert.match(v.evidence, /acme\/alpha#30/);
  }
  assert.equal(plan.report.duplicates, 2);
});

// ---------- 5. unknown fingerprint ----------

test('unknown fingerprint with an empty intake state flags needs-human, never close', () => {
  const iss = issue({ number: 40, body: findingBody(FP_C) });
  const plan = gatePlan({ issues: [iss], commentsByIssue: {}, intakeState: { findings: {} }, registry: REGISTRY, now: NOW, staleDays: 7 });
  assert.equal(verdictFor(plan, 'acme/alpha', 40).kind, 'needs-human');
});

// ---------- 6. registry-driven verdicts ----------

test('lifecycleDisabled repo closes as invalid; an unmapped repo flags needs-human', () => {
  const disabled = issue({ repo: 'acme/beta', number: 50 });
  const unmapped = issue({ repo: 'acme/ghost', number: 51 });
  const plan = gatePlan({ issues: [disabled, unmapped], commentsByIssue: {}, intakeState: { findings: {} }, registry: REGISTRY, now: NOW, staleDays: 7 });

  const dv = verdictFor(plan, 'acme/beta', 50);
  assert.equal(dv.kind, 'close');
  assert.equal(dv.reason, 'invalid');

  const uv = verdictFor(plan, 'acme/ghost', 51);
  assert.equal(uv.kind, 'needs-human');
});

test('merged superseding PRs and deleted referenced code close with relevance evidence', () => {
  const issues = [issue({ number: 31 }), issue({ number: 32 })];
  const plan = gatePlan({
    issues,
    intakeState: { findings: {} },
    registry: REGISTRY,
    now: NOW,
    relevanceStates: {
      'acme/alpha#31': { state: 'superseded', evidence: 'superseded by merged PR 44' },
      'acme/alpha#32': { state: 'code-missing', evidence: 'referenced path was deleted' },
    },
  });
  for (const number of [31, 32]) {
    const verdict = verdictFor(plan, 'acme/alpha', number);
    assert.equal(verdict.kind, 'close');
    assert.equal(verdict.reason, 'invalid');
  }
});

test('uncertain relevance always needs a human', () => {
  const plan = gatePlan({
    issues: [issue({ number: 33 })], intakeState: { findings: {} }, registry: REGISTRY, now: NOW,
    relevanceStates: { 'acme/alpha#33': { state: 'unknown', evidence: 'timeline unavailable' } },
  });
  assert.equal(verdictFor(plan, 'acme/alpha', 33).kind, 'needs-human');
});

// ---------- 7. hard constraints ----------

test('hard constraints: no action touches a loop:* label, and no remove/edit/create action type exists', () => {
  const mixed = [
    issue({ repo: 'acme/beta', number: 60 }), // close invalid
    issue({ repo: 'acme/ghost', number: 61 }), // needs-human
    issue({ number: 62, body: findingBody(FP_C) }), // needs-human (unknown fp)
    issue({ number: 63, body: incidentBody('INC9'), createdAt: daysAgo(1) }), // confirm
    issue({ number: 64, body: findingBody(FP_A) }), // close stale (resolved)
  ];
  const intakeState = { findings: { [FP_A]: { auditId: 'aud', resolvedCommentedAt: daysAgo(1) } } };
  const plan = gatePlan({ issues: mixed, commentsByIssue: {}, intakeState, registry: REGISTRY, now: NOW, staleDays: 7, incidentStates: { INC9: { state: 'active' } }, findingStates: { [FP_A]: { state: 'absent' } } });

  const allowedTypes = new Set(['comment-once', 'close-issue', 'add-labels']);
  for (const action of plan.actions) {
    assert.ok(allowedTypes.has(action.type), `unexpected action type ${action.type}`);
    for (const label of action.labels || []) {
      assert.ok(!String(label).startsWith('loop:'), `action must not touch a loop:* label (${label})`);
    }
    // markers/bodies never mention a loop label either
    if (action.marker) assert.ok(!action.marker.includes('loop:'));
  }
});

// ---------- 8. runGatekeeper observe ----------

test('runGatekeeper observe: performs zero GitHub writes but still appends digest entries', async () => {
  const octokit = recordingOctokit({
    issuesByRepo: {
      'acme/alpha': [ghIssue({ number: 70, body: findingBody(FP_C) })], // unknown fp -> needs-human
      'acme/beta': [ghIssue({ number: 71 })], // disabled repo -> close invalid
    },
  });
  const { entries, appendDigest } = digestCollector();
  const out = await runGatekeeper({
    octokit,
    registry: REGISTRY,
    readIntakeState: async () => ({ findings: {} }),
    appendDigest,
    mode: 'observe',
    staleDays: 7,
    log: () => {},
    now: NOW,
  });

  assert.equal(out.mode, 'observe');
  const writes = octokit.calls.filter((c) => ['createComment', 'addLabels', 'update'].includes(c.call));
  assert.equal(writes.length, 0, 'observe mode must issue no GitHub writes');
  assert.equal(entries.length, 2, 'both non-confirm verdicts should be digested');
  assert.ok(entries.every((e) => e.mode === 'observe'));
});

// ---------- 9. runGatekeeper dispatch ----------

test('runGatekeeper dispatch: closes with not_planned, adds labels before the close, and comment-once skips when the marker is present', async () => {
  const octokit = recordingOctokit({
    issuesByRepo: { 'acme/alpha': [ghIssue({ number: 80, body: findingBody(FP_A) })] },
    commentsByIssue: {
      // gatekeeper close marker already present -> comment must be skipped
      'acme/alpha#80': [{ body: '<!-- gatekeeper:close:stale -->\nalready commented', created_at: daysAgo(1) }],
    },
  });
  const { entries, appendDigest } = digestCollector();
  const out = await runGatekeeper({
    octokit,
    registry: REGISTRY,
    readIntakeState: async () => ({ findings: { [FP_A]: { auditId: 'aud', resolvedCommentedAt: daysAgo(1) } } }),
    verifyFinding: async () => ({ state: 'absent' }),
    appendDigest,
    mode: 'dispatch',
    staleDays: 7,
    log: () => {},
    now: NOW,
  });

  assert.equal(out.mode, 'dispatch');
  const seq = octokit.calls.map((c) => c.call);
  assert.ok(!seq.includes('createComment'), 'comment must be skipped when the gatekeeper marker is present');

  const addIdx = octokit.calls.findIndex((c) => c.call === 'addLabels');
  const updIdx = octokit.calls.findIndex((c) => c.call === 'update');
  assert.ok(addIdx >= 0 && updIdx >= 0, 'both addLabels and update must be called');
  assert.ok(addIdx < updIdx, 'labels must be added before the close update');

  const update = octokit.calls[updIdx].args;
  assert.equal(update.state, 'closed');
  assert.equal(update.state_reason, 'not_planned');
  assert.deepEqual(octokit.calls[addIdx].args.labels, ['triage:stale']);
  assert.equal(entries.length, 1);
});

test('dispatch never closes when its evidence comment cannot be persisted', async () => {
  const octokit = recordingOctokit({
    issuesByRepo: { 'acme/beta': [ghIssue({ number: 81 })] },
    failCreateComment: true,
  });
  await runGatekeeper({ octokit, registry: REGISTRY, readIntakeState: async () => ({ findings: {} }), appendDigest: async () => {}, mode: 'dispatch', now: NOW });
  assert.ok(octokit.calls.some((call) => call.call === 'createComment'));
  assert.equal(octokit.calls.some((call) => call.call === 'update'), false);
});

// ---------- 10. corrupt intake state ----------

test('corrupt intake state: readIntakeState throwing lands an audit-marker issue in needs-human and the run completes', async () => {
  const octokit = recordingOctokit({
    issuesByRepo: { 'acme/alpha': [ghIssue({ number: 90, body: findingBody(FP_A) })] },
  });
  const { appendDigest } = digestCollector();
  const out = await runGatekeeper({
    octokit,
    registry: REGISTRY,
    readIntakeState: async () => { throw new Error('corrupt json'); },
    appendDigest,
    mode: 'dispatch',
    staleDays: 7,
    log: () => {},
    now: NOW,
  });

  assert.equal(out.mode, 'dispatch');
  assert.equal(out.report.needsHuman, 1);
  assert.equal(out.report.closed, 0, 'a corrupt state must never cause a close');
  // needs-human path: a comment and a needs-human label, no close.
  assert.ok(octokit.calls.some((c) => c.call === 'addLabels' && c.args.labels.includes('needs-human')));
  assert.ok(!octokit.calls.some((c) => c.call === 'update'));
});

// ---------- 11. per-issue evaluation error ----------

test('per-issue error: a failing comment fetch downgrades only that issue to needs-human while others process', async () => {
  const octokit = recordingOctokit({
    issuesByRepo: {
      'acme/alpha': [ghIssue({ number: 100, body: findingBody(FP_A) })], // comment fetch will throw
      'acme/beta': [ghIssue({ number: 101 })], // close invalid (disabled repo)
    },
    throwCommentsFor: 'acme/alpha#100',
  });
  const { appendDigest } = digestCollector();
  const out = await runGatekeeper({
    octokit,
    registry: REGISTRY,
    readIntakeState: async () => ({ findings: { [FP_A]: { auditId: 'aud', resolvedCommentedAt: daysAgo(1) } } }),
    verifyFinding: async () => ({ state: 'absent' }),
    appendDigest,
    mode: 'dispatch',
    staleDays: 7,
    log: () => {},
    now: NOW,
  });

  assert.equal(out.report.needsHuman, 1, 'the un-evaluable issue becomes needs-human');
  assert.equal(out.report.closed, 1, 'the other issue still processes to a close');
  // The disabled-repo issue closed; the failed issue got a needs-human label, not a close.
  assert.ok(octokit.calls.some((c) => c.call === 'update'));
  assert.ok(octokit.calls.some((c) => c.call === 'addLabels' && c.args.labels.includes('needs-human')));
});
