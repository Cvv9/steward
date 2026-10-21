import assert from "node:assert/strict";
import test from "node:test";

import { buildGraph, forProject, lookup, recurrences } from "./graph.mjs";
import { handleMcp } from "./mcp.mjs";
import { buildWorkProjection, getWorkItem, listWorkItems, summarizeWorkProjection } from "./work-projection.mjs";

const FP = "a".repeat(64);
const READ = { name: "read", scopes: ["read"] };

function api() {
  const graph = buildGraph({
    issues: [
      { repo: "acme/alpha", number: 101, title: "Alpha", state: "open", created_at: "2026-08-01T00:00:00.000Z", labels: ["project:proj-a"], body: `<!-- audit-finding:${FP} -->` },
    ],
    comments: {},
    tasks: [],
    findingsRuns: [{ source: "s", audit_id: "a", run_at: "r", findings: [{ fingerprint: FP, project: "proj-a", repo: "acme/alpha" }] }],
  });
  const projection = buildWorkProjection({ graph, observedAt: "2026-08-30T00:00:00.000Z" });
  return {
    lookup: (id) => lookup(graph, id),
    project: (slug) => (slug === "proj-a" ? forProject(graph, slug) : null),
    recurrences: (fingerprint) => recurrences(graph, fingerprint),
    workList: (filters) => listWorkItems(projection, filters),
    workGet: (ref) => getWorkItem(projection, ref),
    workStatus: () => summarizeWorkProjection(projection),
  };
}

test("tools/list returns the ledger and joined-work read tools", async () => {
  const res = await handleMcp(api(), { jsonrpc: "2.0", id: 1, method: "tools/list" }, READ);
  const names = res.result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, ["ledger_lookup", "ledger_project", "ledger_recurrences", "work_get", "work_list", "work_reconcile_status"]);
});

test("initialize advertises the ledger server", async () => {
  const res = await handleMcp(api(), { jsonrpc: "2.0", id: 7, method: "initialize" }, READ);
  assert.equal(res.result.serverInfo.name, "steward-ledger");
});

test("ledger_lookup round-trips a fixture graph", async () => {
  const res = await handleMcp(api(), { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ledger_lookup", arguments: { id: "ticket:acme/alpha#101" } } }, READ);
  const payload = JSON.parse(res.result.content[0].text);
  assert.equal(payload.node.id, "ticket:acme/alpha#101");
  assert.ok(payload.neighborhood.nodes.some((node) => node.id === `finding:${FP}`));
});

test("ledger_lookup on an unknown id returns an isError envelope", async () => {
  const res = await handleMcp(api(), { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "ledger_lookup", arguments: { id: "ticket:acme/none#9" } } }, READ);
  assert.equal(res.result.isError, true);
  assert.ok(JSON.parse(res.result.content[0].text).error.includes("not found"));
});

test("an unknown tool returns the project-intelligence-style error envelope", async () => {
  const res = await handleMcp(api(), { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "ledger_bogus", arguments: {} } }, READ);
  assert.equal(res.result.isError, true);
  assert.ok(JSON.parse(res.result.content[0].text).error.includes("unknown tool"));
});

test("work_list and work_get expose the same normalized projection", async () => {
  const list = await handleMcp(api(), { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "work_list", arguments: { project: "proj-a", limit: 10 } } }, READ);
  const page = JSON.parse(list.result.content[0].text);
  assert.equal(page.items[0].key, "ticket:acme/alpha#101");

  const inactive = await handleMcp(api(), { jsonrpc: "2.0", id: 51, method: "tools/call", params: { name: "work_list", arguments: { active: false } } }, READ);
  assert.deepEqual(JSON.parse(inactive.result.content[0].text).items, []);

  const get = await handleMcp(api(), { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "work_get", arguments: { ref: "ticket:acme/alpha#101" } } }, READ);
  assert.equal(JSON.parse(get.result.content[0].text).projectionVersion, page.items[0].projectionVersion);
});

test("work tools fail closed on invalid filters and missing records", async () => {
  const bad = await handleMcp(api(), { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "work_list", arguments: { limit: 101 } } }, READ);
  assert.equal(bad.result.isError, true);
  assert.match(JSON.parse(bad.result.content[0].text).error, /limit/i);

  const missing = await handleMcp(api(), { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "work_get", arguments: { ref: "ticket:acme/alpha#999" } } }, READ);
  assert.equal(missing.result.isError, true);
  assert.match(JSON.parse(missing.result.content[0].text).error, /not found/i);
});
