import assert from "node:assert/strict";
import test from "node:test";

import { GithubStatusReporter } from "./github-status.mjs";

test("publishes bounded commit status payloads to the exact repository SHA", async () => {
  const calls = [];
  const reporter = new GithubStatusReporter({
    enabled: true,
    token: "token",
    targetUrl: "https://forge.example/intelligence",
    fetchImpl: async (url, options) => { calls.push({ url, options }); return new Response("{}", { status: 201 }); },
  });
  assert.equal(reporter.configured, true);
  const sha = "a".repeat(40);
  await reporter.publish({ repo: "acme/demo", sha, state: "success", context: "project-intelligence/readiness", description: "x".repeat(200) });
  assert.equal(calls[0].url, `https://api.github.com/repos/acme/demo/statuses/${sha}`);
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.description.length, 140);
  assert.equal(body.target_url, "https://forge.example/intelligence");
});

test("fails closed on malformed repository or SHA", async () => {
  const reporter = new GithubStatusReporter({ enabled: true, token: "token", fetchImpl: async () => new Response("{}") });
  await assert.rejects(() => reporter.publish({ repo: "../../bad", sha: "nope", state: "success", context: "x", description: "x" }), /invalid repository/);
});

test("commit statuses are disabled by default even with a token", async () => {
  let calls = 0;
  const reporter = new GithubStatusReporter({ token: "token", fetchImpl: async () => { calls++; return new Response("{}"); } });
  assert.equal(reporter.configured, false);
  assert.deepEqual(await reporter.publish({ repo: "acme/demo", sha: "a".repeat(40), state: "success", context: "x", description: "x" }), {
    skipped: "commit statuses disabled (set PROJECT_INTELLIGENCE_COMMIT_STATUSES=true to enable)",
  });
  assert.equal(calls, 0);
});

test("enabled commit statuses require a token", async () => {
  const reporter = new GithubStatusReporter({ enabled: true });
  assert.equal(reporter.configured, false);
  assert.deepEqual(await reporter.publish({}), { skipped: "GITHUB_TOKEN is not configured" });
});
