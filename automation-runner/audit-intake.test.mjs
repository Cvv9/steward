import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildIssuePayload,
  parseFindingFingerprints,
  parseFindingsFile,
  planIntake,
  resolveAuditIntakeMode,
  runAuditIntake,
} from './audit-intake.mjs';

const FP_A = 'a'.repeat(64);
const FP_B = 'b'.repeat(64);
const FP_C = 'c'.repeat(64);

function finding(overrides = {}) {
  return {
    fingerprint: FP_A,
    title: 'Frappe upstream release behind',
    severity: 'medium',
    project: 'acme-suite',
    repo: 'acme/example-suite',
    body: 'Current 15.118.0 is behind upstream 15.119.0.',
    ...overrides,
  };
}

function document(overrides = {}) {
  return {
    source: 'suite-upstream-audit',
    audit_id: 'upstream-releases',
    run_at: '2026-08-14T00:00:00Z',
    findings: [finding()],
    ...overrides,
  };
}

// A GitHub double that records every write and can be told to fail on demand.
function recordingOctokit({ listData = {}, failCreateFor = null, failCommentFor = null } = {}) {
  const calls = [];
  return {
    calls,
    issues: {
      listForRepo: async ({ owner, repo, labels }) => {
        calls.push({ call: 'listForRepo', owner, repo, labels });
        return { data: listData[`${owner}/${repo}`] || [] };
      },
      create: async (args) => {
        calls.push({ call: 'create', args });
        if (failCreateFor && args.title.includes(failCreateFor)) throw new Error('create failed');
        return { data: { number: 4242, html_url: `https://github.com/${args.owner}/${args.repo}/issues/4242` } };
      },
      createComment: async (args) => {
        calls.push({ call: 'createComment', args });
        if (failCommentFor && args.issue_number === failCommentFor) throw new Error('comment failed');
        return { data: { id: calls.length } };
      },
    },
  };
}

// An in-memory filesystem matching the fsx surface runAuditIntake consumes.
function memoryFsx(initial = {}) {
  const portable = (value) => String(value).replaceAll('\\', '/');
  const files = new Map(Object.entries(initial).map(([name, value]) => [portable(name), value]));
  const dirs = new Set();
  const ops = [];
  return {
    files,
    ops,
    fsx: {
      mkdir: async (dir) => { dir = portable(dir); dirs.add(dir); ops.push({ op: 'mkdir', dir }); },
      readdir: async (dir) => {
        dir = portable(dir);
        const prefix = `${dir}/`;
        return [...files.keys()]
          .filter((name) => name.startsWith(prefix) && !name.slice(prefix.length).includes('/'))
          .map((name) => name.slice(prefix.length));
      },
      readFile: async (file) => {
        file = portable(file);
        if (!files.has(file)) { const err = new Error('ENOENT'); err.code = 'ENOENT'; throw err; }
        return files.get(file);
      },
      writeFile: async (file, content) => { file = portable(file); files.set(file, content); ops.push({ op: 'writeFile', file }); },
      rename: async (from, to) => {
        from = portable(from);
        to = portable(to);
        const value = files.get(from);
        files.delete(from);
        files.set(to, value);
        ops.push({ op: 'rename', from, to });
      },
    },
  };
}

const PATHS = { inbox: '/data/findings-inbox', archive: '/data/findings-archive', stateFile: '/data/audit-intake-state.json' };

// ---------- parseFindingsFile ----------

test('parseFindingsFile accepts a fully valid document', () => {
  const parsed = parseFindingsFile(JSON.stringify(document({ findings: [finding({ evidence_path: 'runs/1' })] })));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.value.findings[0].evidence_path, 'runs/1');
});

test('parseFindingsFile accepts an empty findings array', () => {
  const parsed = parseFindingsFile(JSON.stringify(document({ findings: [] })));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.value.findings, []);
});

test('parseFindingsFile allows and ignores unknown extra keys', () => {
  const parsed = parseFindingsFile(JSON.stringify(document({ extra: 'ignored', findings: [finding({ note: 'x' })] })));
  assert.equal(parsed.ok, true);
});

test('parseFindingsFile rejects each contract violation with a descriptive error', () => {
  const cases = [
    [document({ source: 'not-a-source' }), /source/],
    [document({ audit_id: '' }), /audit_id/],
    [document({ run_at: 'not-a-date' }), /run_at/],
    [document({ findings: {} }), /findings must be an array/],
    [document({ commit_sha: 'not-a-sha' }), /commit_sha/],
    [document({ findings: [finding({ fingerprint: 'abc' })] }), /fingerprint/],
    [document({ findings: [finding({ fingerprint: 'A'.repeat(64) })] }), /fingerprint/],
    [document({ findings: [finding({ severity: 'urgent' })] }), /severity/],
    [document({ findings: [finding({ repo: 'owneronly' })] }), /repo/],
    [document({ findings: [finding({ repo: 'owner/name/extra' })] }), /repo/],
    [document({ findings: [finding({ title: '' })] }), /title/],
    [document({ findings: [finding({ project: '' })] }), /project/],
    [document({ findings: [finding({ body: 5 })] }), /body/],
  ];
  for (const [doc, pattern] of cases) {
    const parsed = parseFindingsFile(JSON.stringify(doc));
    assert.equal(parsed.ok, false, `expected rejection for ${JSON.stringify(doc).slice(0, 60)}`);
    assert.ok(parsed.errors.some((error) => pattern.test(error)), `error should match ${pattern}: ${parsed.errors.join('; ')}`);
  }
});

test('parseFindingsFile rejects unparseable JSON', () => {
  const parsed = parseFindingsFile('{not json');
  assert.equal(parsed.ok, false);
  assert.ok(parsed.errors.some((error) => /JSON/.test(error)));
});

// ---------- buildIssuePayload ----------

test('buildIssuePayload has the exact title, the marker line, and every label', () => {
  const meta = { source: 'suite-upstream-audit', auditId: 'upstream-releases', runAt: '2026-08-14T00:00:00Z' };
  const payload = buildIssuePayload(finding({ evidence_path: 'runs/1' }), meta);

  assert.equal(payload.owner, 'acme');
  assert.equal(payload.repo, 'example-suite');
  assert.equal(payload.title, '[Audit] medium: Frappe upstream release behind');
  assert.ok(payload.body.startsWith(`<!-- audit-finding:${FP_A} -->\n`));
  assert.match(payload.body, /- \*\*Project:\*\* `acme-suite`/);
  assert.match(payload.body, /- \*\*First seen:\*\* `2026-08-14T00:00:00Z`/);
  assert.match(payload.body, /- \*\*Evidence:\*\* runs\/1/);
  assert.ok(payload.body.endsWith('Current 15.118.0 is behind upstream 15.119.0.'));
  assert.deepEqual(payload.labels, [
    'audit:suite-upstream-audit',
    'severity:medium',
    'project:acme-suite',
    'loop:triage',
  ]);
});

test('buildIssuePayload omits the Evidence line when evidence_path is absent', () => {
  const meta = { source: 'claude-audit', auditId: 'sweep', runAt: '2026-08-14T00:00:00Z' };
  const payload = buildIssuePayload(finding(), meta);
  assert.doesNotMatch(payload.body, /Evidence/);
});

// ---------- planIntake ----------

test('planIntake creates an issue for a brand-new finding', () => {
  const plan = planIntake({ files: [{ path: '/inbox/a.json', parsed: document() }], state: { findings: {} }, openIssuesByFingerprint: {} });
  const create = plan.actions.find((action) => action.type === 'create-issue');
  assert.ok(create);
  assert.equal(create.fingerprint, FP_A);
  assert.equal(create.path, '/inbox/a.json');
  assert.equal(plan.report.created, 1);
  assert.equal(plan.nextState.findings[FP_A].lastRunAt, '2026-08-14T00:00:00Z');
  assert.equal(plan.nextState.findings[FP_A].auditId, 'upstream-releases');
  assert.ok(plan.actions.some((action) => action.type === 'archive-file' && action.path === '/inbox/a.json'));
});

test('planIntake comments an update when a known finding reappears in a newer run', () => {
  const state = { findings: { [FP_A]: { repo: 'acme/example-suite', issueNumber: 7, lastRunAt: '2026-08-01T00:00:00Z', auditId: 'upstream-releases' } } };
  const plan = planIntake({ files: [{ path: '/inbox/a.json', parsed: document() }], state, openIssuesByFingerprint: {} });
  const update = plan.actions.find((action) => action.type === 'update-issue');
  assert.ok(update);
  assert.equal(update.issueNumber, 7);
  assert.equal(update.comment, 'Still present in suite-upstream-audit run 2026-08-14T00:00:00Z.');
  assert.equal(plan.report.updated, 1);
  assert.equal(plan.nextState.findings[FP_A].lastRunAt, '2026-08-14T00:00:00Z');
});

test('planIntake counts a re-run at the same timestamp as unchanged with no action', () => {
  const state = { findings: { [FP_A]: { repo: 'acme/example-suite', issueNumber: 7, lastRunAt: '2026-08-14T00:00:00Z', auditId: 'upstream-releases' } } };
  const plan = planIntake({ files: [{ path: '/inbox/a.json', parsed: document() }], state, openIssuesByFingerprint: {} });
  assert.equal(plan.actions.filter((action) => action.type === 'update-issue').length, 0);
  assert.equal(plan.actions.filter((action) => action.type === 'create-issue').length, 0);
  assert.equal(plan.report.unchanged, 1);
});

test('planIntake recovers a finding known only through openIssuesByFingerprint and re-records it', () => {
  const plan = planIntake({
    files: [{ path: '/inbox/a.json', parsed: document() }],
    state: { findings: {} },
    openIssuesByFingerprint: { [FP_A]: { repo: 'acme/example-suite', issueNumber: 99 } },
  });
  const update = plan.actions.find((action) => action.type === 'update-issue');
  assert.ok(update, 'a lost state entry still resolves to an update, not a duplicate create');
  assert.equal(update.issueNumber, 99);
  assert.equal(plan.report.created, 0);
  assert.equal(plan.nextState.findings[FP_A].issueNumber, 99);
  assert.equal(plan.nextState.findings[FP_A].auditId, 'upstream-releases');
});

// ---------- absent-finding detection ----------

test('planIntake emits a resolved-comment once and records its exact source SHA', () => {
  const state = {
    findings: {
      [FP_A]: { repo: 'acme/example-suite', issueNumber: 7, lastRunAt: '2026-08-01T00:00:00Z', auditId: 'upstream-releases' },
      [FP_B]: { repo: 'acme/example-suite', issueNumber: 8, lastRunAt: '2026-08-01T00:00:00Z', auditId: 'upstream-releases' },
    },
  };
  const sourceSha = 'c'.repeat(40);
  const plan = planIntake({ files: [{ path: '/inbox/a.json', parsed: document({ commit_sha: sourceSha }) }], state, openIssuesByFingerprint: {} });
  const resolved = plan.actions.filter((action) => action.type === 'resolved-comment');
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].fingerprint, FP_B);
  assert.equal(resolved[0].issueNumber, 8);
  assert.match(resolved[0].comment, /absent from the suite-upstream-audit run at 2026-08-14T00:00:00Z/);
  assert.equal(plan.report.resolved, 1);
  assert.equal(plan.nextState.findings[FP_B].resolvedCommentedAt, '2026-08-14T00:00:00Z');
  assert.equal(plan.nextState.findings[FP_B].resolvedAtCommitSha, sourceSha);
  assert.match(resolved[0].comment, new RegExp(sourceSha));

  // Second pass, with the marker recorded, produces no further resolved-comment.
  const secondPlan = planIntake({ files: [{ path: '/inbox/a.json', parsed: document() }], state: plan.nextState, openIssuesByFingerprint: {} });
  assert.equal(secondPlan.actions.filter((action) => action.type === 'resolved-comment').length, 0);
});

test('planIntake does not resolve a finding recorded under a different audit_id', () => {
  const state = {
    findings: {
      [FP_B]: { repo: 'acme/example-suite', issueNumber: 8, lastRunAt: '2026-08-01T00:00:00Z', auditId: 'a-different-audit' },
    },
  };
  const plan = planIntake({ files: [{ path: '/inbox/a.json', parsed: document() }], state, openIssuesByFingerprint: {} });
  assert.equal(plan.actions.filter((action) => action.type === 'resolved-comment').length, 0);
});

// ---------- runAuditIntake ----------

test('runAuditIntake off mode does nothing and reports skipped', async () => {
  const { fsx } = memoryFsx();
  const octokit = recordingOctokit();
  const result = await runAuditIntake({ octokit, fsx, paths: PATHS, mode: 'off', log: () => {}, now: () => 0 });
  assert.deepEqual(result, { mode: 'off', skipped: true });
  assert.deepEqual(octokit.calls, []);
});

test('runAuditIntake observe mode makes no GitHub writes, no renames, and no state write', async () => {
  const { fsx, files, ops } = memoryFsx({
    '/data/findings-inbox/a.json': JSON.stringify(document()),
    '/data/findings-inbox/broken.json': '{not json',
  });
  const octokit = recordingOctokit();
  const logs = [];
  const result = await runAuditIntake({ octokit, fsx, paths: PATHS, mode: 'observe', log: (m) => logs.push(m), now: () => 0 });

  assert.equal(result.mode, 'observe');
  assert.equal(result.report.created, 1);
  assert.equal(octokit.calls.filter((call) => call.call === 'create' || call.call === 'createComment').length, 0);
  assert.equal(ops.filter((op) => op.op === 'rename').length, 0);
  assert.equal(ops.filter((op) => op.op === 'writeFile').length, 0);
  assert.ok(files.has('/data/findings-inbox/a.json'), 'the source file stays put in observe mode');
  assert.ok(files.has('/data/findings-inbox/broken.json'), 'invalid input is not quarantined during observe mode');
  assert.ok(logs.some((line) => line.includes('observe')));
});

test('runAuditIntake dispatch mode creates the issue, archives the file, and writes state', async () => {
  const { fsx, files, ops } = memoryFsx({
    '/data/findings-inbox/a.json': JSON.stringify(document()),
  });
  const octokit = recordingOctokit();
  const result = await runAuditIntake({ octokit, fsx, paths: PATHS, mode: 'dispatch', log: () => {}, now: () => Date.parse('2026-08-14T09:00:00Z') });

  assert.equal(result.mode, 'dispatch');
  assert.equal(result.report.created, 1);
  assert.equal(octokit.calls.filter((call) => call.call === 'create').length, 1);
  assert.ok(!files.has('/data/findings-inbox/a.json'), 'the processed file leaves the inbox');
  assert.ok([...files.keys()].some((name) => name.startsWith('/data/findings-archive/') && name.endsWith('a.json')), 'the file is archived with a timestamp prefix');

  const state = JSON.parse(files.get('/data/audit-intake-state.json'));
  assert.equal(state.findings[FP_A].issueNumber, 4242);
  assert.equal(state.findings[FP_A].lastRunAt, '2026-08-14T00:00:00Z');
  assert.ok(ops.some((op) => op.op === 'rename' && op.to === '/data/audit-intake-state.json'), 'state is written atomically via rename');
});

test('runAuditIntake dispatch keeps a failed file in the inbox while a second valid file still archives', async () => {
  const failing = document({ findings: [finding({ fingerprint: FP_A, title: 'BOOM finding' })] });
  const passing = document({ findings: [finding({ fingerprint: FP_B, title: 'Healthy finding' })] });
  const { fsx, files } = memoryFsx({
    '/data/findings-inbox/boom.json': JSON.stringify(failing),
    '/data/findings-inbox/ok.json': JSON.stringify(passing),
  });
  const octokit = recordingOctokit({ failCreateFor: 'BOOM' });
  const result = await runAuditIntake({ octokit, fsx, paths: PATHS, mode: 'dispatch', log: () => {}, now: () => 0 });

  assert.equal(result.report.created, 2, 'the plan still counts both create intents');
  assert.ok(files.has('/data/findings-inbox/boom.json'), 'a GitHub failure leaves its source file in the inbox for retry');
  assert.ok(!files.has('/data/findings-inbox/ok.json'), 'the healthy file still archives');

  const state = JSON.parse(files.get('/data/audit-intake-state.json'));
  assert.equal(state.findings[FP_B].issueNumber, 4242, 'the healthy finding is recorded');
  assert.equal(state.findings[FP_A], undefined, 'the failed finding leaves no state entry');
});

test('runAuditIntake renames invalid JSON to .invalid and counts it', async () => {
  const { fsx, files } = memoryFsx({
    '/data/findings-inbox/broken.json': '{not valid json',
    '/data/findings-inbox/good.json': JSON.stringify(document()),
  });
  const octokit = recordingOctokit();
  const result = await runAuditIntake({ octokit, fsx, paths: PATHS, mode: 'dispatch', log: () => {}, now: () => 0 });

  assert.equal(result.report.invalid, 1);
  assert.ok(!files.has('/data/findings-inbox/broken.json'));
  assert.ok(files.has('/data/findings-inbox/broken.json.invalid'), 'invalid files are renamed, never deleted');
  assert.equal(result.report.created, 1, 'the valid file is still processed');
});

test('runAuditIntake recovers open issues via the audit label when state is empty', async () => {
  const { fsx } = memoryFsx({
    '/data/findings-inbox/a.json': JSON.stringify(document()),
  });
  const octokit = recordingOctokit({
    listData: {
      'acme/example-suite': [
        { number: 55, body: `existing\n<!-- audit-finding:${FP_A} -->` },
      ],
    },
  });
  const result = await runAuditIntake({ octokit, fsx, paths: PATHS, mode: 'dispatch', log: () => {}, now: () => 0 });

  assert.equal(result.report.created, 0);
  assert.equal(result.report.updated, 1);
  assert.equal(octokit.calls.filter((call) => call.call === 'createComment' && call.args.issue_number === 55).length, 1);
});

// ---------- helpers ----------

test('parseFindingFingerprints extracts every 64-hex marker', () => {
  assert.deepEqual(parseFindingFingerprints(`x <!-- audit-finding:${FP_A} --> y <!-- audit-finding:${FP_C} -->`), [FP_A, FP_C]);
  assert.deepEqual(parseFindingFingerprints('no markers'), []);
  assert.deepEqual(parseFindingFingerprints('<!-- audit-finding:short -->'), []);
});

test('resolveAuditIntakeMode falls back to off for anything unrecognized', () => {
  assert.equal(resolveAuditIntakeMode('dispatch'), 'dispatch');
  assert.equal(resolveAuditIntakeMode(' Observe '), 'observe');
  assert.equal(resolveAuditIntakeMode('on'), 'off');
  assert.equal(resolveAuditIntakeMode(undefined), 'off');
});
