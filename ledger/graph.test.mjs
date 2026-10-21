import assert from "node:assert/strict";
import test from "node:test";

import { buildGraph, forProject, lookup, recurrences } from "./graph.mjs";

const FP = "a".repeat(64);

// A coherent fixture exercising every node type and edge type:
//   proj-a: tickets #101 (finding FP), #102 (incident inc-1), #104 (finding FP,
//           a recurrence of #101), plus a dispatched task, a Buzz thread, an
//           audit run, and a PR that fixes #101.
//   proj-b: ticket #103 (bare) — used to prove forProject isolation.
function fixture() {
  const issues = [
    { repo: "acme/alpha", number: 101, title: "Alpha finding", state: "closed", created_at: "2026-08-01T00:00:00.000Z", updated_at: "2026-08-14T01:02:03.000Z", html_url: "https://github.com/acme/alpha/issues/101", labels: ["project:proj-a", "loop:triage"], body: `Broken.\n<!-- audit-finding:${FP} -->` },
    { repo: "acme/alpha", number: 102, title: "Alpha incident", state: "open", created_at: "2026-08-05T00:00:00.000Z", html_url: "https://github.com/acme/alpha/issues/102", labels: ["project:proj-a"], body: "Outage.\n<!-- incident-hub-incident:inc-1 -->" },
    { repo: "acme/beta", number: 103, title: "Beta bare", state: "open", created_at: "2026-08-06T00:00:00.000Z", html_url: "https://github.com/acme/beta/issues/103", labels: ["project:proj-b"], body: "Nothing linked here." },
    { repo: "acme/alpha", number: 104, title: "Alpha finding again", state: "open", created_at: "2026-08-10T00:00:00.000Z", html_url: "https://github.com/acme/alpha/issues/104", labels: ["project:proj-a"], body: `Back again.\n<!-- audit-finding:${FP} -->` },
    { repo: "acme/alpha", number: 200, title: "Fix alpha finding", state: "open", pull_request: { url: "x" }, html_url: "https://github.com/acme/alpha/pull/200", labels: [], body: "This fixes #101." },
  ];
  const comments = {
    "acme/alpha#101": [{ body: "Steward task STW-20260814-ABCDEF12 has been dispatched." }],
  };
  const tasks = [
    { id: "STW-20260814-ABCDEF12", status: "completed", mode: "fix", repositories: ["acme/alpha"], approval: { action: "push branch" }, createdAt: "2026-08-14T00:00:00.000Z", buzz: { rootEventId: "root-evt-1", channelId: "c", sourceEventId: "s" }, alert: { kind: "incident-dispatch", primaryUrl: "https://github.com/acme/alpha/issues/101" }, audit: [] },
  ];
  const findingsRuns = [
    { source: "suite-upstream-audit", audit_id: "aud-1", run_at: "2026-08-01T00:00:00.000Z", findings: [{ fingerprint: FP, title: "Alpha finding", severity: "high", project: "proj-a", repo: "acme/alpha" }] },
  ];
  return buildGraph({ issues, comments, tasks, findingsRuns });
}

function nodeIds(graph) {
  return new Set(graph.nodes.map((node) => node.id));
}

function hasEdge(graph, from, to, type) {
  return graph.edges.some((edge) => edge.from === from && edge.to === to && edge.type === type);
}

test("buildGraph materializes every expected node id", () => {
  const graph = fixture();
  const ids = nodeIds(graph);
  for (const id of [
    "project:proj-a",
    "project:proj-b",
    "ticket:acme/alpha#101",
    "ticket:acme/alpha#102",
    "ticket:acme/beta#103",
    "ticket:acme/alpha#104",
    "task:STW-20260814-ABCDEF12",
    "incident:inc-1",
    `finding:${FP}`,
    "audit_run:suite-upstream-audit:aud-1:2026-08-01T00:00:00.000Z",
    "pr:acme/alpha#200",
    "buzz_thread:root-evt-1",
  ]) {
    assert.ok(ids.has(id), `missing node ${id}`);
  }
  // Node data is a summary only — never a full body.
  const ticket = graph.nodes.find((node) => node.id === "ticket:acme/alpha#101");
  assert.equal(ticket.data.title, "Alpha finding");
  assert.equal(ticket.data.updatedAt, "2026-08-14T01:02:03.000Z");
  assert.ok(!("body" in ticket.data));

  const task = graph.nodes.find((node) => node.id === "task:STW-20260814-ABCDEF12");
  assert.equal(task.data.id, "STW-20260814-ABCDEF12");
  assert.deepEqual(task.data.repositories, ["acme/alpha"]);
  assert.deepEqual(task.data.approval, { action: "push branch" });
});

test("buildGraph draws every expected edge type", () => {
  const graph = fixture();
  assert.ok(hasEdge(graph, "ticket:acme/alpha#101", "project:proj-a", "belongs_to"), "belongs_to");
  assert.ok(hasEdge(graph, "ticket:acme/alpha#101", `finding:${FP}`, "created_from"), "created_from finding");
  assert.ok(hasEdge(graph, "ticket:acme/alpha#102", "incident:inc-1", "created_from"), "created_from incident");
  assert.ok(hasEdge(graph, `finding:${FP}`, "audit_run:suite-upstream-audit:aud-1:2026-08-01T00:00:00.000Z", "created_from"), "finding -> audit_run");
  assert.ok(hasEdge(graph, "ticket:acme/alpha#101", "task:STW-20260814-ABCDEF12", "dispatched_as"), "dispatched_as (comment)");
  assert.ok(hasEdge(graph, "task:STW-20260814-ABCDEF12", "buzz_thread:root-evt-1", "discussed_in"), "discussed_in");
  assert.ok(hasEdge(graph, "ticket:acme/alpha#101", "pr:acme/alpha#200", "fixed_by"), "fixed_by");
  assert.ok(hasEdge(graph, "ticket:acme/alpha#104", "ticket:acme/alpha#101", "recurrence_of"), "recurrence_of newest -> oldest");
});

test("lookup returns the 2-hop neighborhood and excludes a 3-hop node", () => {
  const graph = fixture();
  const result = lookup(graph, "task:STW-20260814-ABCDEF12");
  assert.equal(result.node.id, "task:STW-20260814-ABCDEF12");
  const ids = new Set(result.neighborhood.nodes.map((node) => node.id));
  // 1 hop: ticket #101, buzz thread. 2 hops via #101: finding, pr, #104, proj-a.
  assert.ok(ids.has("ticket:acme/alpha#101"));
  assert.ok(ids.has("buzz_thread:root-evt-1"));
  assert.ok(ids.has(`finding:${FP}`));
  assert.ok(ids.has("pr:acme/alpha#200"));
  // 3 hops: the audit run sits behind the finding — it must be excluded.
  assert.ok(!ids.has("audit_run:suite-upstream-audit:aud-1:2026-08-01T00:00:00.000Z"), "audit run is 3 hops from the task");
});

test("forProject returns the whole project component and nothing from another project", () => {
  const graph = fixture();
  const result = forProject(graph, "proj-a");
  const ids = new Set(result.nodes.map((node) => node.id));
  for (const id of [
    "project:proj-a",
    "ticket:acme/alpha#101",
    "ticket:acme/alpha#102",
    "ticket:acme/alpha#104",
    "task:STW-20260814-ABCDEF12",
    "incident:inc-1",
    `finding:${FP}`,
    "audit_run:suite-upstream-audit:aud-1:2026-08-01T00:00:00.000Z",
    "pr:acme/alpha#200",
    "buzz_thread:root-evt-1",
  ]) {
    assert.ok(ids.has(id), `proj-a component should include ${id}`);
  }
  assert.ok(!ids.has("project:proj-b"), "proj-b must not leak in");
  assert.ok(!ids.has("ticket:acme/beta#103"), "beta ticket must not leak in");
});

test("recurrences returns tickets carrying a fingerprint newest first", () => {
  const graph = fixture();
  const tickets = recurrences(graph, FP);
  assert.deepEqual(tickets.map((node) => node.id), ["ticket:acme/alpha#104", "ticket:acme/alpha#101"]);
});

test("forProject returns null for an unknown/unreachable slug", () => {
  const graph = fixture();
  assert.equal(forProject(graph, "proj-zzz"), null);
});
