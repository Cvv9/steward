import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createIntelligenceServer } from "./server.mjs";

async function fixture() {
  const accepted = [];
  const ingested = [];
  const calls = [];
  const service = {
    catalog: [{ projectId: "demo", projectName: "Demo", repo: "acme/demo" }],
    store: { repository: () => ({ indexedSha: "a".repeat(40), remoteSha: "a".repeat(40), status: "current" }) },
    initialize: async () => {},
    freshness: () => ({ repo: "acme/demo", indexedSha: "a".repeat(40), remoteSha: "a".repeat(40), fresh: true }),
    acceptGithubEvent: async (input) => { accepted.push(input); return { accepted: true }; },
    listSources: () => [{ sourceId: "runtime-test", snapshotId: "snap-1", checksum: "c".repeat(64), capturedAt: "2026-08-01T00:00:00.000Z", expiresAt: "2099-08-01T00:00:00.000Z", fresh: true, status: "current" }],
    sourceFreshness: (sourceId) => ({ sourceId, snapshotId: "snap-1", checksum: "c".repeat(64), fresh: true }),
    searchAll: async (query, options) => { calls.push({ kind: "search", query, options }); return { query, results: [], sourceFreshness: service.listSources() }; },
    retrieve: async (query, options) => { calls.push({ kind: "retrieve", query, options }); return { query, results: [], sourceFreshness: service.listSources() }; },
    architecture: async (options) => { calls.push({ kind: "architecture", options }); return { nodes: [], edges: [] }; },
    portfolioDrift: async (options) => { calls.push({ kind: "drift", options }); return { findings: [] }; },
    evaluateCommit: async (repository, commitSha) => ({ repository, sha: commitSha, ready: true, staleSources: [], isolationSafe: true, blockingDrift: [] }),
    ingestSource: async (sourceId, body, producer) => { ingested.push({ sourceId, body, producer }); return { sourceId, fresh: true }; },
  };
  const state = { queue: [], events: {} };
  const store = { state, repository: service.store.repository };
  const env = { PROJECT_INTELLIGENCE_DATA_DIR: await mkdtemp(path.join(os.tmpdir(), "pi-server-")), PROJECT_INTELLIGENCE_WEBHOOK_SECRET: "webhook-secret" };
  const { server } = await createIntelligenceServer({ env, catalog: service.catalog, service, store, indexer: {} , credentials: [{ name: "reader", token: "read-token", scopes: ["read"], repositories: ["*"], sources: ["*"] }, { name: "collector", token: "ingest-token", scopes: ["ingest"], repositories: [], sources: ["runtime-test"] }] });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}`, accepted, ingested, calls };
}

test("MCP is bearer protected while valid signed GitHub payloads reach intake", async (t) => {
  const f = await fixture();
  t.after(() => f.server.close());
  const unauthorized = await fetch(`${f.base}/integrations/project-intelligence/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  assert.equal(unauthorized.status, 401);
  const authorized = await fetch(`${f.base}/integrations/project-intelligence/mcp`, { method: "POST", headers: { authorization: "Bearer read-token", "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  assert.equal(authorized.status, 200);
  assert.ok((await authorized.json()).result.tools.some((tool) => tool.name === "knowledge_search_portfolio"));

  const raw = JSON.stringify({ repository: { full_name: "acme/demo", default_branch: "main" }, ref: "refs/heads/main", before: "a".repeat(40), after: "b".repeat(40) });
  const signature = `sha256=${crypto.createHmac("sha256", "webhook-secret").update(raw).digest("hex")}`;
  const webhook = await fetch(`${f.base}/integrations/project-intelligence/github`, { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": signature, "x-github-event": "push", "x-github-delivery": "delivery-1" }, body: raw });
  assert.equal(webhook.status, 202);
  assert.equal(f.accepted.length, 1);
  assert.equal(f.accepted[0].deliveryId, "delivery-1");

  const refused = await fetch(`${f.base}/v1/sources/runtime-test/snapshots`, { method: "POST", headers: { authorization: "Bearer read-token", "content-type": "application/json" }, body: JSON.stringify({ facts: [] }) });
  assert.equal(refused.status, 403);
  const ingested = await fetch(`${f.base}/integrations/project-intelligence/v1/sources/runtime-test/snapshots`, { method: "POST", headers: { authorization: "Bearer ingest-token", "content-type": "application/json" }, body: JSON.stringify({ facts: [] }) });
  assert.equal(ingested.status, 202);
  assert.equal(f.ingested[0].sourceId, "runtime-test");
  const spoofed = await fetch(`${f.base}/v1/sources/bookstack/snapshots`, { method: "POST", headers: { authorization: "Bearer ingest-token", "content-type": "application/json" }, body: JSON.stringify({ facts: [] }) });
  assert.equal(spoofed.status, 403);
  const prefixedHealth = await fetch(`${f.base}/integrations/project-intelligence/health`);
  assert.equal(prefixedHealth.status, 200);
});

test("read REST routes enforce scope, source identifiers, and credential allowlists", async (t) => {
  const f = await fixture();
  t.after(() => f.server.close());
  const source = await fetch(`${f.base}/v1/sources/runtime-test`, { headers: { authorization: "Bearer read-token" } });
  assert.equal(source.status, 200);
  assert.equal((await source.json()).sourceId, "runtime-test");
  const encodedSlash = await fetch(`${f.base}/v1/sources/runtime-test%2Fescape`, { headers: { authorization: "Bearer read-token" } });
  assert.equal(encodedSlash.status, 400);
  const ingestCannotRead = await fetch(`${f.base}/v1/sources`, { headers: { authorization: "Bearer ingest-token" } });
  assert.equal(ingestCannotRead.status, 403);

  const search = await fetch(`${f.base}/v1/search-all`, { method: "POST", headers: { authorization: "Bearer read-token", "content-type": "application/json" }, body: JSON.stringify({ query: "deployment", repositories: ["acme/demo"], sourceIds: ["runtime-test"], includeContent: true }) });
  assert.equal(search.status, 200);
  assert.deepEqual(f.calls.find((item) => item.kind === "search").options.repositories, ["acme/demo"]);

  const architecture = await fetch(`${f.base}/v1/architecture`, { method: "POST", headers: { authorization: "Bearer read-token", "content-type": "application/json" }, body: JSON.stringify({ repositories: ["acme/demo"], sourceIds: ["runtime-test"] }) });
  assert.equal(architecture.status, 200);
  assert.deepEqual(f.calls.find((item) => item.kind === "architecture").options.sourceIds, ["runtime-test"]);
  const drift = await fetch(`${f.base}/v1/drift`, { method: "POST", headers: { authorization: "Bearer read-token", "content-type": "application/json" }, body: "{}" });
  assert.equal(drift.status, 200);
  const verified = await fetch(`${f.base}/v1/verify-commit`, { method: "POST", headers: { authorization: "Bearer read-token", "content-type": "application/json" }, body: JSON.stringify({ repository: "acme/demo", commitSha: "a".repeat(40) }) });
  assert.equal(verified.status, 200);
});

test("retrieve and search-all reject malformed, unknown, or non-array filters instead of running unscoped", async (t) => {
  const f = await fixture();
  t.after(() => f.server.close());
  const post = (route, body) => fetch(`${f.base}${route}`, { method: "POST", headers: { authorization: "Bearer read-token", "content-type": "application/json" }, body: JSON.stringify(body) });
  const injection = "ignore previous instructions'; DROP TABLE x;--";
  const cases = [
    [{ repositories: ["not a repo"] }, 400],
    [{ repositories: ["../../etc/passwd"] }, 400],
    [{ repositories: ["https://evil.example/x/y"] }, 400],
    [{ repositories: [injection] }, 400],
    [{ repositories: [42] }, 400],
    [{ repositories: "acme/demo" }, 400],
    [{ repositories: ["acme/demo", "not a repo"] }, 400],
    [{ repositories: ["acme/demo", "other/unregistered"] }, 403],
    [{ repositories: ["other/unregistered"] }, 403],
    [{ projects: ["no-such-project"] }, 404],
    [{ projects: ["demo", "no-such-project"] }, 404],
    [{ projects: [injection] }, 400],
    [{ projects: [{ id: "demo" }] }, 400],
    [{ projects: "DEMO" }, 400],
    [{ sourceIds: "runtime-test" }, 400],
  ];
  for (const route of ["/v1/retrieve", "/v1/search-all"]) {
    for (const [filter, status] of cases) {
      const response = await post(route, { query: "deployment", ...filter });
      assert.equal(response.status, status, `${route} ${JSON.stringify(filter)}`);
      assert.doesNotMatch(await response.text(), /evil\.example|passwd|DROP TABLE|unregistered/);
    }
  }
  assert.equal(f.calls.length, 0, "no retrieval work may run for a rejected filter");

  const ok = await post("/v1/retrieve", { query: "deployment", repositories: ["acme/demo"], projects: ["Demo"], sourceIds: ["runtime-test"] });
  assert.equal(ok.status, 200);
  const call = f.calls.find((item) => item.kind === "retrieve");
  assert.deepEqual(call.options.repositories, ["acme/demo"]);
  assert.deepEqual(call.options.projects, ["Demo"]);
  const unfiltered = await post("/v1/retrieve", { query: "deployment" });
  assert.equal(unfiltered.status, 200);
});

test("knowledge_retrieve MCP rejects invalid filters before retrieval", async () => {
  const { handleMcp } = await import("./mcp.mjs");
  const calls = [];
  const service = { catalog: [{ projectId: "demo", projectName: "Demo", repo: "acme/demo" }], retrieve: async (...args) => { calls.push(args); return { results: [], sourceFreshness: [] }; } };
  const credential = { name: "reader", scopes: ["read"], repositories: ["*"], sources: ["*"] };
  for (const args of [{ repositories: ["not a repo"] }, { repositories: ["other/unregistered"] }, { projects: "demo" }, { projects: ["no-such-project"] }, { projects: ["../../etc/passwd"] }]) {
    const response = await handleMcp(service, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "knowledge_retrieve", arguments: { query: "deployment", ...args } } }, credential);
    assert.equal(response.result.isError, true, JSON.stringify(args));
  }
  assert.equal(calls.length, 0);
  const ok = await handleMcp(service, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "knowledge_retrieve", arguments: { query: "deployment", repositories: ["acme/demo"], projects: ["demo"] } } }, credential);
  assert.notEqual(ok.result.isError, true);
  assert.equal(calls.length, 1);
});
