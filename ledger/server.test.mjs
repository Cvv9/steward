import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createLedgerServer, degradeProjection } from "./server.mjs";

const registry = { schemaVersion: 1, projects: { "proj-a": { repos: ["acme/alpha"] } } };

test("degraded migration projections clear eligibility and keep a stable version across identical outages", () => {
  const projection = { version: "a".repeat(64), items: [{ key: "ticket:acme/alpha#1", projectionVersion: "b".repeat(64), derived: { phase: "ready", drift: [], freshness: {}, eligibleActions: [{ action: "submit", taskId: null }] } }] };
  const sources = { github: { available: false, stale: true, observedAt: null, error: "offline" }, steward: { available: true, stale: false, observedAt: "2026-08-30T00:00:00.000Z" } };
  const first = degradeProjection(projection, sources);
  const second = degradeProjection(first, sources);
  assert.deepEqual(first.items[0].derived.eligibleActions, []);
  assert.equal(first.items[0].projectionVersion, second.items[0].projectionVersion);
  assert.equal(first.version, second.version);
});

function octokitStub() {
  const issues = [
    { number: 101, state: "open", repo: "acme/alpha", created_at: "2026-08-01T00:00:00.000Z", updated_at: "2026-08-01T00:00:00.000Z", html_url: "https://github.com/acme/alpha/issues/101", labels: ["project:proj-a", "loop:triage"], body: "hi" },
  ];
  const octokit = {
    issues: {
      listForRepo: async () => ({ data: issues }),
      listComments: async () => ({ data: [] }),
    },
    paginate: async (fn) => (fn === octokit.issues.listForRepo ? issues : []),
  };
  return octokit;
}

async function startServer(extraEnv = {}, overrides = {}) {
  const dataDir = overrides.dataDir || (await mkdtemp(path.join(os.tmpdir(), "ledger-server-")));
  const logs = [];
  const env = { LEDGER_READ_TOKEN: "read-token", LEDGER_ADMIN_TOKEN: "admin-token", LEDGER_DATA_DIR: dataDir, LEDGER_CRAWL_ENABLED: "false", ...extraEnv };
  const built = await createLedgerServer({
    env,
    registry,
    octokit: octokitStub(),
    readTasksFile: async () => ({ tasks: {} }),
    listFindingsArchive: async () => [],
    readClaimsFile: async () => ({ claims: {} }),
    readForgeMappingsFile: async () => ({ githubIssueTasks: {} }),
    log: (...args) => logs.push(args.join(" ")),
    ...overrides,
  });
  await new Promise((resolve) => built.server.listen(0, "127.0.0.1", resolve));
  return { ...built, base: `http://127.0.0.1:${built.server.address().port}`, logs, dataDir };
}

test("healthz needs no auth and reports graph size", async (t) => {
  const f = await startServer();
  t.after(() => f.server.close());
  const res = await fetch(`${f.base}/healthz`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.nodes, 0);
  assert.equal(body.edges, 0);
  assert.equal(body.workItems, 0);
});

test("a not-yet-created claims file is an available empty source", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ledger-missing-claims-"));
  const f = await startServer(
    { LEDGER_CLAIMS_FILE: path.join(directory, "work-loop-state.json") },
    { readClaimsFile: undefined },
  );
  t.after(() => f.server.close());

  await f.runCrawlNow("test-missing-claims");
  const status = await fetch(`${f.base}/api/work/status`, { headers: { authorization: "Bearer read-token" } });
  assert.equal(status.status, 200);
  const claims = (await status.json()).sources.claims;
  assert.equal(claims.available, true);
  assert.equal(claims.stale, false);
  assert.match(claims.observedAt, /^2026-|^20\d\d-/);
});

test("bearer auth: missing 401, wrong 401, read ok on GET, refresh gated to admin", async (t) => {
  const f = await startServer();
  t.after(() => f.server.close());

  const noToken = await fetch(`${f.base}/api/ledger/lookup/project%3Aproj-a`);
  assert.equal(noToken.status, 401);

  const wrongToken = await fetch(`${f.base}/api/ledger/lookup/project%3Aproj-a`, { headers: { authorization: "Bearer nope" } });
  assert.equal(wrongToken.status, 401);

  // read token is valid but lookup of an absent id returns 404, not 401/403.
  const readUnknown = await fetch(`${f.base}/api/ledger/lookup/project%3Aproj-a`, { headers: { authorization: "Bearer read-token" } });
  assert.equal(readUnknown.status, 404);

  const readRefresh = await fetch(`${f.base}/api/ledger/refresh`, { method: "POST", headers: { authorization: "Bearer read-token" } });
  assert.equal(readRefresh.status, 403);

  const adminRefresh = await fetch(`${f.base}/api/ledger/refresh`, { method: "POST", headers: { authorization: "Bearer admin-token" } });
  assert.equal(adminRefresh.status, 202);
  assert.deepEqual(await adminRefresh.json(), { started: true });
});

test("a populated crawl makes lookup / project / recurrences resolve", async (t) => {
  const f = await startServer();
  t.after(() => f.server.close());
  await f.runCrawlNow("test");

  const lookup = await fetch(`${f.base}/api/ledger/lookup/${encodeURIComponent("ticket:acme/alpha#101")}`, { headers: { authorization: "Bearer read-token" } });
  assert.equal(lookup.status, 200);
  assert.equal((await lookup.json()).node.id, "ticket:acme/alpha#101");

  const project = await fetch(`${f.base}/api/ledger/project/proj-a`, { headers: { authorization: "Bearer read-token" } });
  assert.equal(project.status, 200);
  assert.ok((await project.json()).nodes.some((node) => node.id === "ticket:acme/alpha#101"));

  const unknownProject = await fetch(`${f.base}/api/ledger/project/proj-zzz`, { headers: { authorization: "Bearer read-token" } });
  assert.equal(unknownProject.status, 404);

  const recur = await fetch(`${f.base}/api/ledger/recurrences/${"a".repeat(64)}`, { headers: { authorization: "Bearer read-token" } });
  assert.equal(recur.status, 200);
  assert.ok(Array.isArray(await recur.json()));
});

test("a corrupt state file is logged and ignored; the server still starts empty", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "ledger-corrupt-"));
  await writeFile(path.join(dataDir, "ledger-state.json"), "{ this is not json");
  const f = await startServer({}, { dataDir });
  t.after(() => f.server.close());
  assert.ok(f.logs.some((line) => line.includes("ledger-state.json")), "corrupt state must be logged");
  const res = await fetch(`${f.base}/healthz`);
  assert.equal((await res.json()).nodes, 0, "boot falls back to a fresh empty graph");
});

test("work endpoints provide authenticated list, lookup, status, filters, and cursor errors", async (t) => {
  const f = await startServer({}, {
    readClaimsFile: async () => ({ claims: {} }),
    readForgeMappingsFile: async () => ({ githubIssueTasks: { "acme/alpha#101": { taskId: "forge-101", status: "triage" } } }),
    readActionReceiptsFile: async () => ({ receipts: { one: { status: "requested" }, two: { status: "applied" }, three: { status: "failed" } } }),
  });
  t.after(() => f.server.close());
  await f.runCrawlNow("test");

  const unauthorized = await fetch(`${f.base}/api/work/items`);
  assert.equal(unauthorized.status, 401);

  const list = await fetch(`${f.base}/api/work/items?project=proj-a&phase=triage&attention=false&limit=1`, { headers: { authorization: "Bearer read-token" } });
  assert.equal(list.status, 200);
  const page = await list.json();
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].key, "ticket:acme/alpha#101");
  assert.equal(page.items[0].view.forgeCardId, "forge-101");

  const inactive = await fetch(`${f.base}/api/work/items?active=false`, { headers: { authorization: "Bearer read-token" } });
  assert.equal(inactive.status, 200);
  assert.deepEqual((await inactive.json()).items, []);

  const invalidActive = await fetch(`${f.base}/api/work/items?active=maybe`, { headers: { authorization: "Bearer read-token" } });
  assert.equal(invalidActive.status, 400);

  const item = await fetch(`${f.base}/api/work/items/${encodeURIComponent("ticket:acme/alpha#101")}`, { headers: { authorization: "Bearer read-token" } });
  assert.equal(item.status, 200);
  assert.equal((await item.json()).canonical.number, 101);

  const status = await fetch(`${f.base}/api/work/status`, { headers: { authorization: "Bearer read-token" } });
  assert.equal(status.status, 200);
  const statusBody = await status.json();
  assert.equal(statusBody.total, 1);
  assert.deepEqual(statusBody.actions, { requested: 1, applied: 1, failed: 1 });
  assert.deepEqual(statusBody.rolloutModes, { workLoop: "off", policyLane: "observe", forgeProjection: "observe" });

  const invalidCursor = await fetch(`${f.base}/api/work/items?cursor=broken`, { headers: { authorization: "Bearer read-token" } });
  assert.equal(invalidCursor.status, 400);
});

test("a later GitHub outage retains the last-good work item and marks it non-actionable", async (t) => {
  let fail = false;
  const issues = [{ number: 202, state: "open", repo: "acme/alpha", updated_at: "2026-08-01T00:00:00.000Z", labels: ["project:proj-a", "loop:ready"], body: "work" }];
  const octokit = {
    issues: { listForRepo: async () => ({ data: issues }), listComments: async () => ({ data: [] }) },
    async paginate(fn) { if (fn === this.issues.listForRepo && fail) throw new Error("GitHub unavailable"); return fn === this.issues.listForRepo ? issues : []; },
  };
  const f = await startServer({}, {
    octokit,
    readForgeMappingsFile: async () => ({ githubIssueTasks: { "acme/alpha#202": { taskId: "forge-202", forgeCardPresent: true, forgeLane: "todo" } } }),
  });
  t.after(() => f.server.close());
  await f.runCrawlNow("initial");
  fail = true;
  await f.runCrawlNow("outage");

  const response = await fetch(`${f.base}/api/work/items/${encodeURIComponent("ticket:acme/alpha#202")}`, { headers: { authorization: "Bearer read-token" } });
  const item = await response.json();
  assert.equal(response.status, 200);
  assert.equal(item.derived.phase, "drifted");
  assert.equal(item.derived.freshness.github.available, false);
  assert.deepEqual(item.derived.eligibleActions, []);
});

test("an old graph-only persisted state upgrades without losing the graph", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "ledger-old-state-"));
  await writeFile(path.join(dataDir, "ledger-state.json"), JSON.stringify({
    graph: { nodes: [{ id: "project:proj-a", type: "project", label: "proj-a", data: { slug: "proj-a" } }], edges: [] },
    lastCrawlAt: "2026-08-29T00:00:00.000Z",
  }));
  const f = await startServer({}, { dataDir });
  t.after(() => f.server.close());
  const health = await fetch(`${f.base}/healthz`);
  const body = await health.json();
  assert.equal(body.nodes, 1);
  assert.equal(body.workItems, 0);
});
