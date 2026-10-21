import assert from "node:assert/strict";
import test from "node:test";

import { runCrawl } from "./crawler.mjs";

const registry = { schemaVersion: 1, projects: { "proj-a": { repos: ["acme/alpha"] } } };
const NOW = Date.parse("2026-08-14T00:00:00.000Z");
const now = () => NOW;

function octokitStub({ issues, comments, listForRepoThrows = false, listCommentsThrows = false }) {
  const calls = { listForRepo: [], listComments: [] };
  const octokit = {
    issues: {
      listForRepo: async (params) => ({ data: issues }),
      listComments: async (params) => ({ data: comments[params.issue_number] || [] }),
    },
    paginate: async (fn, params) => {
      if (fn === octokit.issues.listForRepo) {
        calls.listForRepo.push(params);
        if (listForRepoThrows) throw new Error("boom: listForRepo unavailable");
        return issues;
      }
      calls.listComments.push(params);
      if (listCommentsThrows) throw new Error("boom: comments unavailable");
      return comments[params.issue_number] || [];
    },
  };
  return { octokit, calls };
}

test("crawl requests state:all and skips comment fetch for old unmarked issues with a log", async () => {
  const issues = [
    { number: 1, state: "open", created_at: "2026-08-13T00:00:00.000Z", updated_at: "2026-08-13T00:00:00.000Z", labels: [], body: "recent open, no marker" },
    { number: 2, state: "open", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z", labels: [], body: "stale open, no marker" },
    { number: 3, state: "closed", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z", labels: [], body: `stale closed but marked\n<!-- audit-finding:${"b".repeat(64)} -->` },
  ];
  const { octokit, calls } = octokitStub({ issues, comments: { 1: [{ body: "hi" }], 3: [{ body: "Steward task STW-20260101-AAAAAAAA" }] } });
  const logs = [];
  const result = await runCrawl({
    octokit,
    registry,
    readTasksFile: async () => ({ tasks: {} }),
    listFindingsArchive: async () => [],
    log: (line) => logs.push(line),
    now,
    lookbackDays: 30,
  });

  assert.equal(calls.listForRepo[0].state, "all", "issues must be crawled with state:all");
  // #1 recent open -> comments fetched; #2 stale open unmarked -> skipped+logged;
  // #3 stale closed but marked -> comments fetched.
  const commentIssueNumbers = calls.listComments.map((params) => params.issue_number).sort();
  assert.deepEqual(commentIssueNumbers, [1, 3]);
  assert.ok(logs.some((line) => line.includes("#2") && line.includes("skipped comments")), "stale unmarked skip must be logged");
  assert.equal(result.issues.length, 3, "all issues are still recorded even when comments are skipped");
});

test("a comment failure retains task-ticket links and marks GitHub unavailable", async () => {
  const priorIssue = { number: 13, repo: "acme/alpha", title: "Linked", state: "open", labels: ["project:proj-a", "loop:in-progress"], updated_at: "2026-08-13T00:00:00.000Z", body: "work" };
  const taskId = "STW-20260814-C0FFEE13";
  const { octokit } = octokitStub({ issues: [priorIssue], comments: {}, listCommentsThrows: true });
  const result = await runCrawl({
    octokit, registry,
    readTasksFile: async () => ({ tasks: { one: { id: taskId, status: "running", mode: "fix" } } }),
    listFindingsArchive: async () => [],
    previousSources: { issues: [priorIssue], comments: { "acme/alpha#13": [{ body: `Steward task ${taskId}` }] }, tasks: [], findingsRuns: [], claims: {}, forgeMappings: {} },
    previousSourceStatus: { github: { observedAt: "2026-08-13T00:00:00.000Z", available: true } },
    now,
  });
  assert.equal(result.sourceStatus.github.available, false);
  assert.ok(result.graph.edges.some((edge) => edge.from === "ticket:acme/alpha#13" && edge.to === `task:${taskId}`));
  assert.equal(result.projection.items[0].derived.phase, "drifted");
});

test("a failing issue source is isolated: tasks still crawl and produce task nodes", async () => {
  const { octokit } = octokitStub({ issues: [], comments: {}, listForRepoThrows: true });
  const logs = [];
  const result = await runCrawl({
    octokit,
    registry,
    readTasksFile: async () => ({ tasks: { "STW-20260814-ABCDEF12": { id: "STW-20260814-ABCDEF12", status: "queued", createdAt: "2026-08-14T00:00:00.000Z", buzz: { rootEventId: "root-evt-1" } } } }),
    listFindingsArchive: async () => [],
    log: (line) => logs.push(line),
    now,
  });

  assert.deepEqual(result.issues, [], "issue source failure yields empty issues");
  assert.equal(result.sourceStatus.github.available, false);
  assert.equal(result.sourceStatus.github.stale, true);
  assert.ok(logs.some((line) => line.includes("list issues failed")), "issue failure is logged");
  const ids = new Set(result.graph.nodes.map((node) => node.id));
  assert.ok(ids.has("task:STW-20260814-ABCDEF12"), "task node is still built");
  assert.ok(ids.has("buzz_thread:root-evt-1"), "buzz thread node is still built");
});

test("source failures retain last-good GitHub and Steward slices while marking them unavailable", async () => {
  const { octokit } = octokitStub({ issues: [], comments: {}, listForRepoThrows: true });
  const priorIssue = { number: 12, repo: "acme/alpha", title: "Retained", state: "open", labels: ["project:proj-a", "loop:in-progress"], updated_at: "2026-08-13T00:00:00.000Z" };
  const priorTask = { id: "STW-20260814-RETAIN12", status: "running", mode: "fix" };
  const result = await runCrawl({
    octokit,
    registry,
    readTasksFile: async () => { throw new Error("task volume unavailable"); },
    listFindingsArchive: async () => [],
    previousSources: {
      issues: [priorIssue], comments: {}, tasks: [priorTask], findingsRuns: [],
      claims: { "acme/alpha#12": { taskId: priorTask.id } }, forgeMappings: {},
    },
    previousSourceStatus: {
      github: { observedAt: "2026-08-13T00:00:00.000Z", available: true },
      steward: { observedAt: "2026-08-13T00:00:00.000Z", available: true },
    },
    now,
  });

  assert.equal(result.issues[0].number, 12);
  assert.equal(result.tasks[0].id, priorTask.id);
  assert.equal(result.sourceStatus.github.observedAt, "2026-08-13T00:00:00.000Z");
  assert.equal(result.sourceStatus.steward.available, false);
  assert.equal(result.projection.items[0].derived.phase, "drifted");
  assert.equal(result.sourceData.tasks[0].id, priorTask.id);
});

test("a failing findings source is isolated and logged", async () => {
  const { octokit } = octokitStub({ issues: [], comments: {} });
  const logs = [];
  const result = await runCrawl({
    octokit,
    registry,
    readTasksFile: async () => ({ tasks: {} }),
    listFindingsArchive: async () => { throw new Error("archive gone"); },
    log: (line) => logs.push(line),
    now,
  });
  assert.deepEqual(result.findingsRuns, []);
  assert.ok(logs.some((line) => line.includes("findings archive read failed")));
});

test("crawl builds the joined projection from optional claim and Forge sources", async () => {
  const issues = [{
    number: 7,
    title: "Joined work",
    state: "open",
    created_at: "2026-08-13T00:00:00.000Z",
    updated_at: "2026-08-14T00:00:00.000Z",
    html_url: "https://github.com/acme/alpha/issues/7",
    labels: ["project:proj-a", "loop:in-progress"],
    body: "work",
  }];
  const { octokit } = octokitStub({ issues, comments: { 7: [{ body: "Steward task STW-20260814-AAAA0007" }] } });
  const result = await runCrawl({
    octokit,
    registry,
    readTasksFile: async () => ({ tasks: { task: { id: "STW-20260814-AAAA0007", status: "running", mode: "fix", repositories: ["acme/alpha"] } } }),
    listFindingsArchive: async () => [],
    readClaimsFile: async () => ({ claims: { "acme/alpha#7": { taskId: "STW-20260814-AAAA0007", attempt: 1, phase: "implementing" } } }),
    readForgeMappingsFile: async () => ({ importedIssues: { "acme/alpha#7": { taskId: "forge-7", status: "blocked" } } }),
    now,
  });

  assert.equal(result.projection.items[0].key, "ticket:acme/alpha#7");
  assert.equal(result.projection.items[0].derived.phase, "executing");
  assert.equal(result.projection.items[0].view.forgeCardId, "forge-7");
  assert.equal(result.sourceStatus.claims.available, true);
  assert.equal(result.sourceStatus.forge.available, true);
});

test("crawl flattens the real project-state Forge mapping shape", async () => {
  const issues = [{ number: 9, title: "Nested Forge", state: "open", updated_at: "2026-08-14T00:00:00.000Z", labels: ["project:proj-a", "loop:ready"], body: "work" }];
  const { octokit } = octokitStub({ issues, comments: { 9: [] } });
  const result = await runCrawl({
    octokit,
    registry,
    readTasksFile: async () => ({ tasks: {} }),
    listFindingsArchive: async () => [],
    readForgeMappingsFile: async () => ({
      "project-123": { githubIssueTasks: { "acme/alpha#9": { taskId: "forge-9", forgeCardPresent: true, forgeLane: "todo" } } },
    }),
    now,
  });

  assert.equal(result.forgeMappings["acme/alpha#9"].taskId, "forge-9");
  assert.equal(result.projection.items[0].view.forgeLane, "todo");
});

test("optional source failures preserve work items and become visible source drift", async () => {
  const issues = [{ number: 8, title: "Still visible", state: "open", created_at: "2026-08-13T00:00:00.000Z", updated_at: "2026-08-14T00:00:00.000Z", labels: ["project:proj-a", "loop:triage"], body: "work" }];
  const { octokit } = octokitStub({ issues, comments: { 8: [] } });
  const logs = [];
  const result = await runCrawl({
    octokit,
    registry,
    readTasksFile: async () => ({ tasks: {} }),
    listFindingsArchive: async () => [],
    readClaimsFile: async () => { throw new Error("claims unreadable"); },
    readForgeMappingsFile: async () => { throw new Error("Forge unreadable"); },
    log: (line) => logs.push(line),
    now,
  });

  assert.equal(result.projection.items.length, 1);
  assert.equal(result.projection.items[0].derived.phase, "drifted");
  assert.deepEqual(result.projection.items[0].derived.drift.map((entry) => entry.code), ["source_unavailable", "source_unavailable"]);
  assert.ok(logs.some((line) => line.includes("claims source read failed")));
  assert.ok(logs.some((line) => line.includes("Forge source read failed")));
});
