import assert from "node:assert/strict";
import test from "node:test";

import {
  buildWorkProjection,
  getWorkItem,
  listWorkItems,
  summarizeWorkProjection,
} from "./work-projection.mjs";

const OBSERVED_AT = "2026-08-30T10:00:00.000Z";

function ticket({
  repo = "acme/app",
  number = 1,
  state = "open",
  labels = ["project:alpha", "loop:triage"],
  updatedAt = "2026-08-30T09:00:00.000Z",
} = {}) {
  return {
    id: `ticket:${repo}#${number}`,
    type: "ticket",
    label: `${repo}#${number}`,
    data: {
      title: `Issue ${number}`,
      state,
      labels,
      url: `https://github.com/${repo}/issues/${number}`,
      updatedAt,
      createdAt: "2026-08-29T09:00:00.000Z",
    },
  };
}

function task(id, status, { mode = "fix", repositories = ["acme/app"], approval = null } = {}) {
  return {
    id: `task:${id}`,
    type: "task",
    label: id,
    data: { id, status, mode, repositories, approval, createdAt: "2026-08-30T09:05:00.000Z" },
  };
}

function graph({ ticketNode = ticket(), tasks = [], prs = [], buzz = [], edges = [] } = {}) {
  return { nodes: [ticketNode, ...tasks, ...prs, ...buzz], edges };
}

function input(overrides = {}) {
  return {
    graph: graph(),
    claims: {},
    forgeMappings: { "acme/app#1": { taskId: "forge-1", forgeCardPresent: true } },
    sourceStatus: {
      github: { observedAt: OBSERVED_AT, available: true },
      steward: { observedAt: OBSERVED_AT, available: true },
      claims: { observedAt: OBSERVED_AT, available: true },
      forge: { observedAt: OBSERVED_AT, available: true },
    },
    observedAt: OBSERVED_AT,
    ...overrides,
  };
}

test("buildWorkProjection derives canonical lifecycle phases", () => {
  const cases = [
    { labels: ["project:alpha", "loop:triage"], phase: "triage" },
    { labels: ["project:alpha", "loop:ready"], phase: "ready" },
    { labels: ["project:alpha", "loop:in-progress"], phase: "executing" },
    { labels: ["project:alpha", "loop:in-review"], phase: "reviewing" },
    { labels: ["project:alpha", "loop:verified"], phase: "verified" },
    { labels: ["project:alpha", "loop:blocked"], phase: "blocked" },
  ];

  for (const entry of cases) {
    const projection = buildWorkProjection(input({ graph: graph({ ticketNode: ticket({ labels: entry.labels }) }) }));
    assert.equal(projection.items[0].derived.phase, entry.phase, entry.labels.join(","));
  }
});

test("task authority refines executing, approval, cancellation, and closed phases", () => {
  const linked = (status, state = "open", labels = ["project:alpha", "loop:in-progress"]) => {
    const t = task("STW-20260830-AAAA0001", status, {
      approval: status === "awaiting_approval" ? { action: "push branch" } : null,
    });
    return buildWorkProjection(input({
      graph: graph({
        ticketNode: ticket({ state, labels }),
        tasks: [t],
        edges: [{ from: "ticket:acme/app#1", to: t.id, type: "dispatched_as" }],
      }),
      claims: { "acme/app#1": { taskId: "STW-20260830-AAAA0001", attempt: 1, phase: "implementing" } },
    })).items[0];
  };

  assert.equal(linked("running").derived.phase, "executing");
  assert.equal(linked("awaiting_approval").derived.phase, "awaiting_approval");
  assert.equal(linked("running", "closed", ["project:alpha"]).derived.phase, "cancel_pending");
  assert.equal(linked("cancelled", "closed", ["project:alpha"]).derived.phase, "closed");
});

test("projection joins implementation, QA, PR, Buzz, and Forge evidence", () => {
  const impl = task("STW-20260830-IMPL0001", "completed");
  const qa = task("STW-20260830-QA000001", "running", { mode: "triage" });
  const pr = { id: "pr:acme/app#9", type: "pr", label: "acme/app#9", data: { title: "Fix", state: "open", url: "https://github.com/acme/app/pull/9" } };
  const thread = { id: `buzz_thread:${"a".repeat(64)}`, type: "buzz_thread", label: "thread", data: { rootEventId: "a".repeat(64) } };
  const work = buildWorkProjection(input({
    graph: graph({
      ticketNode: ticket({ labels: ["project:alpha", "loop:in-review"] }),
      tasks: [impl, qa],
      prs: [pr],
      buzz: [thread],
      edges: [
        { from: "ticket:acme/app#1", to: impl.id, type: "dispatched_as" },
        { from: "ticket:acme/app#1", to: qa.id, type: "dispatched_as" },
        { from: "ticket:acme/app#1", to: pr.id, type: "fixed_by" },
        { from: impl.id, to: thread.id, type: "discussed_in" },
      ],
    }),
    claims: { "acme/app#1": { taskId: "STW-20260830-IMPL0001", qaTaskId: "STW-20260830-QA000001", attempt: 2, phase: "in-review", prNumber: 9 } },
    forgeMappings: { "acme/app#1": { taskId: "forge-7", status: "blocked" } },
  })).items[0];

  assert.equal(work.execution.implementationTask.id, "STW-20260830-IMPL0001");
  assert.equal(work.execution.qaTask.id, "STW-20260830-QA000001");
  assert.equal(work.execution.attempt, 2);
  assert.equal(work.delivery.pullRequest.number, 9);
  assert.equal(work.conversation.buzzRootEventId, "a".repeat(64));
  assert.equal(work.view.forgeCardId, "forge-7");
  assert.equal(work.view.expectedForgeLane, "blocked");
  assert.ok(work.derived.eligibleActions.some((entry) => entry.action === "cancel" && entry.taskId === "STW-20260830-QA000001"));
  assert.deepEqual(work.derived.drift, []);
});

test("projection fails visibly on contradictory and unavailable evidence", () => {
  const t1 = task("STW-20260830-DUPL0001", "running");
  const t2 = task("STW-20260830-DUPL0002", "queued");
  const projection = buildWorkProjection(input({
    graph: graph({
      ticketNode: ticket({ labels: ["loop:ready", "loop:in-progress"] }),
      tasks: [t1, t2],
      edges: [
        { from: "ticket:acme/app#1", to: t1.id, type: "dispatched_as" },
        { from: "ticket:acme/app#1", to: t2.id, type: "dispatched_as" },
      ],
    }),
    sourceStatus: {
      github: { observedAt: null, available: false, error: "timeout" },
      steward: { observedAt: OBSERVED_AT, available: true },
      claims: { observedAt: OBSERVED_AT, available: true },
      forge: { observedAt: OBSERVED_AT, available: true },
    },
  }));
  const item = projection.items[0];
  const codes = item.derived.drift.map((entry) => entry.code);

  assert.equal(item.derived.phase, "drifted");
  assert.equal(item.derived.requiresAttention, true);
  assert.ok(codes.includes("multiple_loop_labels"));
  assert.ok(codes.includes("missing_project_label"));
  assert.ok(codes.includes("multiple_active_implementation_tasks"));
  assert.ok(codes.includes("source_unavailable"));
  assert.equal(item.execution.implementationTask, null, "a duplicate role must not expose an arbitrary actionable task");
  assert.deepEqual(item.derived.eligibleActions, []);
});

test("an open issue with no loop label is drifted and cannot advertise submission", () => {
  const item = buildWorkProjection(input({ graph: graph({ ticketNode: ticket({ labels: ["project:alpha"] }) }) })).items[0];
  assert.equal(item.derived.phase, "drifted");
  assert.ok(item.derived.drift.some((entry) => entry.code === "missing_loop_label"));
  assert.deepEqual(item.derived.eligibleActions, []);
});

test("closed historical issues do not require modern labels or a Forge card", () => {
  const item = buildWorkProjection(input({
    graph: graph({ ticketNode: ticket({ state: "closed", labels: [] }) }),
    forgeMappings: {},
  })).items[0];

  assert.equal(item.derived.phase, "closed");
  assert.equal(item.derived.requiresAttention, false);
  assert.deepEqual(item.derived.drift, []);
  assert.deepEqual(item.derived.eligibleActions, []);
});

test("the Work Projection excludes repositories outside the lifecycle registry", () => {
  const projection = buildWorkProjection(input({
    graph: {
      nodes: [ticket(), ticket({ repo: "external/repo", number: 2 })],
      edges: [],
    },
    registry: { schemaVersion: 1, projects: { alpha: { repos: ["acme/app"] } } },
  }));

  assert.deepEqual(projection.items.map((item) => item.key), ["ticket:acme/app#1"]);
});

test("projection consumes the persisted Forge mapping shape and reports missing or misplaced cards", () => {
  const misplaced = buildWorkProjection(input({
    forgeMappings: { "acme/app#1": { taskId: "forge-1", forgeCardPresent: true, forgeLane: "done" } },
  })).items[0];
  assert.equal(misplaced.view.forgeLane, "done");
  assert.ok(misplaced.derived.drift.some((entry) => entry.code === "forge_lane_mismatch"));

  const missing = buildWorkProjection(input({
    forgeMappings: { "acme/app#1": { taskId: "forge-1", forgeCardPresent: false, forgeLane: null } },
  })).items[0];
  assert.ok(missing.derived.drift.some((entry) => entry.code === "forge_card_missing"));
});

test("projection versions are stable for identical authority state and change with authority state", () => {
  const first = buildWorkProjection(input());
  const laterObservation = buildWorkProjection(input({ observedAt: "2026-08-30T11:00:00.000Z" }));
  const changed = buildWorkProjection(input({ graph: graph({ ticketNode: ticket({ labels: ["project:alpha", "loop:ready"] }) }) }));

  assert.equal(first.items[0].projectionVersion, laterObservation.items[0].projectionVersion);
  assert.notEqual(first.items[0].projectionVersion, changed.items[0].projectionVersion);
});

test("list and get support stable filters, pagination, and task references", () => {
  const nodes = [
    ticket({ number: 1, labels: ["project:alpha", "loop:ready"], updatedAt: "2026-08-30T08:00:00.000Z" }),
    ticket({ number: 2, labels: ["project:alpha", "loop:blocked"], updatedAt: "2026-08-30T09:00:00.000Z" }),
    ticket({ number: 3, labels: ["project:beta", "loop:triage"], updatedAt: "2026-08-30T10:00:00.000Z" }),
    task("STW-20260830-LOOK0001", "queued"),
  ];
  const projection = buildWorkProjection(input({
    graph: { nodes, edges: [{ from: "ticket:acme/app#1", to: "task:STW-20260830-LOOK0001", type: "dispatched_as" }] },
    forgeMappings: Object.fromEntries([1, 2, 3].map((number) => [`acme/app#${number}`, { taskId: `forge-${number}`, forgeCardPresent: true }])),
  }));

  const page = listWorkItems(projection, { project: "alpha", limit: 1 });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].key, "ticket:acme/app#2");
  assert.ok(page.nextCursor);
  assert.equal(listWorkItems(projection, { project: "alpha", limit: 1, cursor: page.nextCursor }).items[0].key, "ticket:acme/app#1");
  assert.equal(listWorkItems(projection, { phase: "blocked", attention: true }).items[0].key, "ticket:acme/app#2");
  assert.equal(getWorkItem(projection, "task:STW-20260830-LOOK0001").key, "ticket:acme/app#1");
  assert.throws(() => listWorkItems(projection, { limit: 0 }), /limit/i);
  assert.throws(() => listWorkItems(projection, { cursor: "not-a-cursor" }), /cursor/i);
});

test("active filtering hides terminal history but retains closed issues with active work", () => {
  const activeTask = task("STW-20260830-ACTIVE01", "running");
  const projection = buildWorkProjection(input({
    graph: {
      nodes: [
        ticket({ number: 1 }),
        ticket({ number: 2, state: "closed", labels: [] }),
        ticket({ number: 3, state: "closed", labels: [] }),
        activeTask,
      ],
      edges: [{ from: "ticket:acme/app#3", to: activeTask.id, type: "dispatched_as" }],
    },
    forgeMappings: { "acme/app#1": { taskId: "forge-1", forgeCardPresent: true } },
  }));

  assert.deepEqual(listWorkItems(projection, { active: true }).items.map((item) => item.key), [
    "ticket:acme/app#1",
    "ticket:acme/app#3",
  ]);
  assert.deepEqual(listWorkItems(projection, { active: false }).items.map((item) => item.key), ["ticket:acme/app#2"]);
  assert.throws(() => listWorkItems(projection, { active: "true" }), /active must be boolean/i);
});

test("summary reports phase and drift counts without exposing item bodies", () => {
  const projection = buildWorkProjection(input({
    graph: { nodes: [ticket({ number: 1 }), ticket({ number: 2, labels: ["project:alpha", "loop:blocked"] })], edges: [] },
    forgeMappings: Object.fromEntries([1, 2].map((number) => [`acme/app#${number}`, { taskId: `forge-${number}`, forgeCardPresent: true }])),
  }));
  const summary = summarizeWorkProjection(projection);

  assert.equal(summary.total, 2);
  assert.deepEqual(summary.phases, { blocked: 1, triage: 1 });
  assert.equal(summary.requiresAttention, 1);
  assert.equal(summary.oldestActive.key, "ticket:acme/app#2");
  assert.equal(summary.oldestPendingApproval, null);
  assert.equal("items" in summary, false);
});
