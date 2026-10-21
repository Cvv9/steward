import assert from 'node:assert/strict';
import test from 'node:test';

import {
  JEV_MODEL,
  QUESTIONS,
  buildState,
  createJevClient,
  interpretAnswers,
  resolveJevTriageMode,
  runJevTriage,
} from './jev-triage.mjs';

const registry = { schemaVersion: 1, projects: { one: { repos: ['acme/one'] } } };

function answers({ actionable = 0.9, category = 'code_bug', confidence = 0.8, blast = 0.5, injection = 0.05, resolved = 0.02 } = {}) {
  return {
    actionable_by_agent: { type: 'noul', noul: actionable },
    category: { type: 'choice', choice: category, confidence, probabilities: { [category]: confidence } },
    blast_radius: { type: 'score', score: blast, confidence: 0.9, probabilities: {} },
    instructs_agent: { type: 'noul', noul: injection },
    says_resolved: { type: 'noul', noul: resolved },
  };
}

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] },
    text: async () => JSON.stringify(body),
  };
}

// Records every call and never exposes a write method, so a test that passes
// proves the job cannot have written to GitHub.
function readOnlyOctokit(issuesByLabel) {
  const calls = [];
  return {
    calls,
    issues: {
      listForRepo: async (params) => {
        calls.push({ call: 'listForRepo', ...params });
        return { data: issuesByLabel[params.labels] || [] };
      },
    },
  };
}

test('mode: only "observe" is recognised; everything else is off', () => {
  assert.equal(resolveJevTriageMode('observe'), 'observe');
  assert.equal(resolveJevTriageMode(' OBSERVE '), 'observe');
  assert.equal(resolveJevTriageMode('dispatch'), 'off');
  assert.equal(resolveJevTriageMode('live'), 'off');
  assert.equal(resolveJevTriageMode(undefined), 'off');
});

test('buildState strips hidden markers, normalises newlines, and bounds the body', () => {
  const state = buildState({
    repo: 'acme/one',
    title: 'Service down',
    labels: [{ name: 'loop:triage' }, 'incident:dispatchable'],
    body: `Outage.\r\n<!-- incident-hub-incident:abc123 -->\r\n${'x'.repeat(7_000)}`,
  });
  assert.equal(state.repo, 'acme/one');
  assert.equal(state.title, 'Service down');
  assert.deepEqual(state.labels, ['loop:triage', 'incident:dispatchable']);
  assert.ok(!state.body.includes('incident-hub-incident'));
  assert.ok(!state.body.includes('\r'));
  assert.equal(state.body.length, 6_000);
});

test('client posts the pinned model, bearer auth, and the question map', async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    return jsonResponse({ model: JEV_MODEL, answers: answers(), usage: { input_tokens: 10, output_tokens: 5 } });
  };
  const client = createJevClient({ apiKey: 'k', fetchImpl });
  const out = await client.systemOne({ body: 'x' }, QUESTIONS);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.typesafe.ai/v1/systemone');
  assert.equal(requests[0].init.headers.authorization, 'Bearer k');
  const body = JSON.parse(requests[0].init.body);
  assert.equal(body.model, 'jev-1.13.0');
  assert.deepEqual(Object.keys(body.questions).sort(), Object.keys(QUESTIONS).sort());
  assert.equal(out.answers.category.choice, 'code_bug');
});

test('client retries once on 429 and honours a bounded retry-after', async () => {
  let calls = 0;
  const slept = [];
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) return jsonResponse({ error: 'rate' }, { status: 429, headers: { 'retry-after': '30' } });
    return jsonResponse({ model: JEV_MODEL, answers: answers() });
  };
  const client = createJevClient({ apiKey: 'k', fetchImpl, sleep: async (ms) => { slept.push(ms); } });
  await client.systemOne({ body: 'x' }, QUESTIONS);
  assert.equal(calls, 2);
  assert.deepEqual(slept, [5_000]);
});

test('client throws on non-ok and on a malformed body', async () => {
  const bad = createJevClient({ apiKey: 'k', fetchImpl: async () => jsonResponse({ error: 'nope' }, { status: 401 }) });
  await assert.rejects(() => bad.systemOne({}, QUESTIONS), /Jev 401/);
  const empty = createJevClient({ apiKey: 'k', fetchImpl: async () => jsonResponse({ model: JEV_MODEL }) });
  await assert.rejects(() => empty.systemOne({}, QUESTIONS), /no answers/);
  assert.throws(() => createJevClient({ apiKey: '' }), /apiKey/);
});

test('interpretAnswers bands: agent, human, review, and flags always win', () => {
  assert.equal(interpretAnswers(answers()).wouldBe, 'agent');
  assert.equal(interpretAnswers(answers({ actionable: 0.1 })).wouldBe, 'human');
  assert.equal(interpretAnswers(answers({ actionable: 0.5 })).wouldBe, 'review');
  assert.equal(interpretAnswers(answers({ confidence: 0.4 })).wouldBe, 'review');
  const injected = interpretAnswers(answers({ injection: 0.8 }));
  assert.equal(injected.wouldBe, 'human');
  assert.deepEqual(injected.flags, ['possible_injection']);
  const hot = interpretAnswers(answers({ blast: 1.8 }));
  assert.deepEqual(hot.flags, ['high_blast_radius']);
  assert.equal(hot.wouldBe, 'human');
  assert.equal(interpretAnswers(answers({ resolved: 0.9 })).flags[0], 'claims_resolved');
  assert.equal(interpretAnswers({}).wouldBe, 'review');
});

test('observe run: judges each triage issue once, digests answers, writes nothing to GitHub', async () => {
  const shared = { number: 7, title: 'Build fails', body: 'TypeError in build.', labels: [{ name: 'loop:triage' }, { name: 'incident:dispatchable' }], created_at: '2026-09-01T00:00:00Z' };
  const octokit = readOnlyOctokit({
    'loop:triage': [shared, { number: 8, title: 'PR', body: '', labels: [], pull_request: {} }],
    'incident:dispatchable': [shared, { number: 9, title: 'Ping failure', body: 'Host unreachable.', labels: [{ name: 'incident:dispatchable' }], created_at: '2026-08-01T00:00:00Z' }],
  });
  const digest = [];
  const logs = [];
  let fetches = 0;
  const fetchImpl = async () => {
    fetches += 1;
    return jsonResponse({ model: JEV_MODEL, answers: answers(fetches === 1 ? { actionable: 0.1, category: 'infrastructure' } : {}), usage: { input_tokens: 1, output_tokens: 1 } });
  };
  const report = await runJevTriage({
    octokit, registry, apiKey: 'k', mode: 'observe', fetchImpl,
    appendDigest: async (entry) => { digest.push(entry); },
    log: (m) => logs.push(m),
    now: (() => { let t = 1_000; return () => (t += 10); })(),
  });
  assert.equal(report.scanned, 2, 'issue 7 deduped across labels, PR 8 skipped');
  assert.equal(report.judged, 2);
  assert.equal(report.errors, 0);
  assert.equal(fetches, 2);
  // Oldest first: #9 (August) then #7 (September).
  assert.deepEqual(digest.map((d) => d.number), [9, 7]);
  assert.deepEqual(report.wouldBe, { agent: 1, human: 1, review: 0 });
  assert.equal(digest[0].event, 'jev-triage');
  assert.equal(digest[0].wouldBe, 'human');
  assert.equal(digest[0].model, JEV_MODEL);
  assert.ok(digest[0].answers.category);
  assert.ok(logs.some((l) => l.includes('observe: acme/one#7 -> agent')));
  assert.ok(octokit.calls.every((c) => c.call === 'listForRepo'));
});

test('observe run: a Jev error on one issue is digested and does not stop the others', async () => {
  const octokit = readOnlyOctokit({ 'loop:triage': [
    { number: 1, title: 'a', body: 'a', labels: [], created_at: '2026-09-01T00:00:00Z' },
    { number: 2, title: 'b', body: 'b', labels: [], created_at: '2026-09-02T00:00:00Z' },
  ] });
  const digest = [];
  let fetches = 0;
  const fetchImpl = async () => {
    fetches += 1;
    if (fetches === 1) return jsonResponse({ error: 'boom' }, { status: 500 });
    return jsonResponse({ model: JEV_MODEL, answers: answers() });
  };
  const report = await runJevTriage({ octokit, registry, apiKey: 'k', mode: 'observe', fetchImpl, appendDigest: async (e) => { digest.push(e); } });
  assert.equal(report.judged, 1);
  assert.equal(report.errors, 1);
  assert.equal(digest[0].event, 'jev-triage-error');
  assert.match(digest[0].error, /Jev 500/);
  assert.equal(digest[1].event, 'jev-triage');
});

test('observe run honours maxIssues and skips cleanly without a key or in off mode', async () => {
  const many = Array.from({ length: 5 }, (_, i) => ({ number: i + 1, title: 't', body: 'b', labels: [], created_at: `2026-09-0${i + 1}T00:00:00Z` }));
  const octokit = readOnlyOctokit({ 'loop:triage': many });
  let fetches = 0;
  const fetchImpl = async () => { fetches += 1; return jsonResponse({ model: JEV_MODEL, answers: answers() }); };
  const report = await runJevTriage({ octokit, registry, apiKey: 'k', mode: 'observe', fetchImpl, maxIssues: 2 });
  assert.equal(report.scanned, 5);
  assert.equal(report.judged, 2);
  assert.equal(fetches, 2);

  const noKey = await runJevTriage({ octokit, registry, apiKey: '', mode: 'observe', fetchImpl });
  assert.deepEqual(noKey, { mode: 'observe', skipped: true, reason: 'no-api-key' });
  const off = await runJevTriage({ octokit, registry, apiKey: 'k', mode: 'off', fetchImpl });
  assert.deepEqual(off, { mode: 'off', skipped: true });
  assert.equal(fetches, 2, 'no Jev calls when skipped');
});
