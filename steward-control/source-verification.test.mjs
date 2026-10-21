import assert from "node:assert/strict";
import test from "node:test";
import { GithubSourceVerifier } from "./source-verification.mjs";

const task = { repositories: ["Org/Repo"], alert: { primaryUrl: "https://github.com/Org/Repo/issues/7" } };
test("source verification reads the declared issue and does not treat an open issue as a reproduced failure", async () => {
  const requests = [];
  const verifier = new GithubSourceVerifier({ now: () => "2026-10-09T06:00:00Z", fetchImpl: async (url, options) => {
    requests.push({ url, options });
    return { ok: true, json: async () => ({ number: 7, title: "Backup checks need review", state: "open" }) };
  } });
  const result = await verifier.verify(task);
  assert.equal(result.state, "verified");
  assert.equal(result.issueState, "open");
  assert.equal(result.kind, "issue");
  assert.equal(requests[0].url, "https://api.github.com/repos/Org/Repo/issues/7");
  assert.equal(requests[0].options.method, "GET");
  assert.equal(requests[0].options.redirect, "error");
  assert.equal(result.conclusion, undefined);
});
test("unsupported, credential-bearing and unrelated links never cause a network request", async () => {
  let calls = 0;
  const verifier = new GithubSourceVerifier({ fetchImpl: async () => { calls++; throw new Error("unexpected"); } });
  for (const url of ["http://169.254.169.254/metadata", "https://github.com.attacker/Org/Repo/issues/7", "https://user:secret@github.com/Org/Repo/issues/7", "https://github.com/Other/Repo/issues/7", "https://github.com/Org/Repo/issues/7?token=secret"]) {
    assert.equal((await verifier.verify({ ...task, alert: { primaryUrl: url } })).state, "unavailable");
  }
  assert.equal(calls, 0);
});
test("a confirmed CI run carries its outcome; denied access remains explicitly unverified", async () => {
  const verifier = new GithubSourceVerifier({ fetchImpl: async () => ({ ok: true, json: async () => ({ id: 99, name: "Backup checks", status: "completed", conclusion: "failure" }) }) });
  const result = await verifier.verify({ ...task, alert: { primaryUrl: "https://github.com/Org/Repo/actions/runs/99" } });
  assert.equal(result.conclusion, "failure");
  assert.equal(result.kind, "workflow_run");
  const denied = new GithubSourceVerifier({ fetchImpl: async () => ({ ok: false, status: 403 }) });
  assert.equal((await denied.verify(task)).state, "unavailable");
});

test('source coverage checks multiple declared links and reports unverified findings honestly', async () => {
  const verifier = new GithubSourceVerifier({ fetchImpl: async url => ({ ok: true, json: async () => ({ number: Number(url.split('/').at(-1)), title: 'Issue', state: 'open' }) }) });
  const result = await verifier.verify({ ...task, alert: { ...task.alert, sourceUrls: ['https://github.com/Org/Repo/issues/8'], findingCount: 4 } });
  assert.deepEqual(result.coverage, { verified: 2, total: 4 });
  assert.equal(result.sources.length, 2);
});
test('historic CI failures are compared with the newest run of the same workflow and branch', async () => {
  const verifier = new GithubSourceVerifier({ fetchImpl: async url => ({ ok: true, json: async () => url.includes('/workflows/') ? { workflow_runs: [{ id: 100, workflow_id: 3, head_branch: 'main', run_number: 2, status: 'completed', conclusion: 'success', head_sha: 'a'.repeat(40) }] } : { id: 99, workflow_id: 3, head_branch: 'main', run_number: 1, name: 'CI', status: 'completed', conclusion: 'failure' } }) });
  const result = await verifier.verify({ ...task, alert: { primaryUrl: 'https://github.com/Org/Repo/actions/runs/99' } });
  assert.equal(result.superseded, true);
  assert.equal(result.latestRun.conclusion, 'success');
  assert.equal(result.conclusion, 'failure');
});
