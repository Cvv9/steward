import { OPERATOR_APPROVAL } from "./control.mjs";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { TaskStore } from "./store.mjs";
import { TaskManager } from "./task-manager.mjs";
import { GithubSourceVerifier } from "./source-verification.mjs";

const OWNER = "1".repeat(64);
const EVENT = "a".repeat(64);
const ROOT = "b".repeat(64);
const AUTOMATION_ROOT = "c".repeat(64);

class FakeBuzz {
  constructor(content = "/steward run the smoke test") {
    this.content = content;
    this.channelId = "control-channel";
    this.replies = [];
    this.messages = [];
  }

  async verifiedCommand(eventId) {
    return {
      event: {
        id: eventId,
        pubkey: OWNER,
        content: this.content,
        tags: [["e", ROOT, "", "root"]],
      },
      rootEventId: ROOT,
    };
  }

  async sendReply(root, content) {
    this.replies.push({ root, content });
    return { id: String(this.replies.length).padStart(64, "0") };
  }

  async sendMessage(content) {
    this.messages.push(content);
    return { id: AUTOMATION_ROOT };
  }
}

class FakeHermes {
  constructor(outputs = []) {
    this.outputs = outputs;
    this.runs = [];
    this.steers = [];
    this.cancels = [];
    this.pending = null;
  }

  async run(input) {
    this.runs.push(input);
    const output = this.outputs.shift();
    if (output instanceof Error) throw output;
    if (output === "WAIT") {
      return new Promise((resolve, reject) => {
        this.pending = { resolve, reject, signal: input.signal };
        input.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    }
    return output;
  }

  async steer(sessionKey, message) {
    this.steers.push({ sessionKey, message });
    return { ok: true };
  }

  async cancel(sessionKey) {
    this.cancels.push(sessionKey);
    return { ok: true };
  }
}

async function fixture(outputs, content, repositoryPreflight, projectIntelligence) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "steward-control-test-"));
  const store = new TaskStore(path.join(directory, "tasks.json"));
  const buzz = new FakeBuzz(content);
  const hermes = new FakeHermes(outputs);
  const manager = new TaskManager({
    store,
    buzz,
    hermes,
    allowedPubkeys: [OWNER],
    maxConcurrent: 1,
    logger: { error() {} },
    ...(repositoryPreflight ? { repositoryPreflight } : {}),
    ...(projectIntelligence ? { projectIntelligence } : {}),
  });
  await manager.initialize();
  return { manager, store, buzz, hermes };
}

test("knowledge-backed completion must echo the controller context attestation", async () => {
  const contextId = "ctx-test";
  const contextSha256 = "d".repeat(64);
  const projectIntelligence = {
    prepare: async () => ({ status: "current", contextId, contextSha256, generatedAt: new Date().toISOString(), repositories: [], context: [{ evidence: "bounded" }] }),
    verify: async () => ({ fresh: true, repositories: [] }),
  };
  const good = await fixture([
    `STEWARD_CONTROL_JSON: {"status":"completed","summary":"done","verification":"checked","context_attestation":{"context_id":"${contextId}","context_sha256":"${contextSha256}"}}`,
  ], undefined, undefined, projectIntelligence);
  const accepted = await good.manager.handleBuzzEvent(EVENT);
  await waitFor(() => good.store.get(accepted.id)?.status === "completed");
  assert.ok(good.store.get(accepted.id).audit.some((entry) => entry.type === "context_attestation_validated"));

  const bad = await fixture([
    'STEWARD_CONTROL_JSON: {"status":"completed","summary":"done","verification":"checked"}',
  ], undefined, undefined, projectIntelligence);
  const rejected = await bad.manager.handleBuzzEvent(EVENT);
  await waitFor(() => bad.store.get(rejected.id)?.status === "failed");
  assert.match(bad.store.get(rejected.id).error, /context attestation/);
});

test("approval is blocked when task changes leave documentation drift", async () => {
  const projectIntelligence = {
    prepare: async () => ({ status: "disabled", repositories: [], context: [] }),
    verify: async () => ({
      fresh: true,
      documentationCurrent: false,
      repositories: [{ repo: "acme/demo", overlay: { blockingDrift: [{ kind: "changed-code-needs-doc-review", document: "docs/api.md", target: "src/api.js" }] } }],
    }),
  };
  const f = await fixture([
    'STEWARD_CONTROL_JSON: {"status":"awaiting_approval","summary":"code changed","action":"push branch","risk":"external write"}',
  ], undefined, undefined, projectIntelligence);
  const accepted = await f.manager.handleBuzzEvent(EVENT);
  await waitFor(() => f.store.get(accepted.id)?.status === "awaiting_approval");
  await assert.rejects(() => f.manager.applyAction("approve", accepted.id, "approved", OWNER, { via: "buzz", approvalId: f.store.get(accepted.id).approval.id }), /documentation stale/);
  assert.equal(f.store.get(accepted.id).status, "awaiting_approval");
  assert.ok(f.store.get(accepted.id).audit.some((entry) => entry.type === "approval_blocked_documentation_drift"));
});

function estimate(overrides = {}) {
  return {
    kind: "triage",
    v: 1,
    points: 3,
    confidence: "medium",
    reproduced: true,
    timeEstimateMinutes: { low: 30, high: 90 },
    summary: "the retry helper reports the wrong error for the final attempt",
    rootCause: "the catch block reassigns error before rethrowing",
    evidence: {
      files: ["src/retry.ts:88"],
      testsCovering: ["test/retry.test.ts"],
      reproSteps: "run the retry suite on origin/main",
    },
    dependencies: ["none"],
    blockers: [],
    ...overrides,
  };
}

// A preflight double with every hook the manager relies on, so a missing one is
// a test bug rather than a silently skipped safety check.
function preflight(overrides = {}) {
  return {
    async prepare() { return { status: "not_selected", repositories: [] }; },
    async verify() { return { fresh: true, repositories: [] }; },
    async dirtyWorktrees() { return []; },
    async worktreeDiff() { return ""; },
    async worktreeChangedFiles() { return []; },
    async publish() { return []; },
    ...overrides,
  };
}

function triageLine(overrides = {}) {
  return `investigated\nSTEWARD_CONTROL_JSON: ${JSON.stringify({
    status: "awaiting_approval",
    estimate: estimate(overrides),
  })}`;
}

async function triageTask(manager, overrides = {}) {
  return manager.submit({
    source: "buzz",
    actor: OWNER,
    instruction: "Incident Hub incident inc-9 is dispatchable.",
    mode: "triage",
    rootEventId: ROOT,
    channelId: "control-channel",
    ...overrides,
  });
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function bindAutomationTaskToBuzz(manager, store, buzz, suffix) {
  const task = await manager.submit({
    source: "automation",
    actor: "automation-runner",
    instruction: `Investigate receipt fixture ${suffix}`,
  });
  await store.transaction((state) => {
    state.tasks[task.id].buzz = {
      channelId: "control-channel",
      rootEventId: ROOT,
      sourceEventId: AUTOMATION_ROOT,
    };
    state.rootIndex[ROOT] = task.id;
  });
  buzz.content = `/steward approve ${task.id} decision=${store.get(task.id).approval.id}`;
  return task;
}

test("accepted Buzz approvals expose one exact bounded command receipt", async () => {
  const { manager, store, buzz } = await fixture(
    ["WAIT"],
    undefined,
    preflight(),
  );
  const task = await bindAutomationTaskToBuzz(
    manager,
    store,
    buzz,
    "accepted",
  );
  const accepted = await manager.handleBuzzEvent(EVENT);
  assert.deepEqual(accepted.commandReceipts, [
    {
      eventId: EVENT,
      action: "approve",
      result: "accepted",
      taskStatus: "queued",
      at: accepted.commandReceipts[0].at,
      code: "accepted",
    },
  ]);
  assert.match(accepted.commandReceipts[0].at, /^\d{4}-\d{2}-\d{2}T/);

  const replay = await manager.handleBuzzEvent(EVENT);
  assert.deepEqual(replay.commandReceipts, accepted.commandReceipts);
  assert.equal(store.get(task.id).commandReceipts.length, 1);
});

test("a different Buzz approval cannot make an applied decision look newly accepted", async () => {
  const { manager, store, buzz } = await fixture(
    ["WAIT"],
    undefined,
    preflight(),
  );
  const task = await bindAutomationTaskToBuzz(
    manager,
    store,
    buzz,
    "duplicate",
  );
  await manager.handleBuzzEvent(EVENT);
  const secondEvent = "d".repeat(64);
  await assert.rejects(
    () => manager.handleBuzzEvent(secondEvent),
    /not awaiting approval/,
  );
  assert.deepEqual(
    store.get(task.id).commandReceipts.map((receipt) => ({
      eventId: receipt.eventId,
      action: receipt.action,
      result: receipt.result,
      code: receipt.code,
    })),
    [
      {
        eventId: EVENT,
        action: "approve",
        result: "accepted",
        code: "accepted",
      },
      {
        eventId: secondEvent,
        action: "approve",
        result: "rejected",
        code: "invalid_state",
      },
    ],
  );
});

test("rejected Buzz commands expose fixed safe codes without leaking errors", async () => {
  const repositoryPreflight = preflight({
    async verify() {
      return {
        fresh: false,
        repositories: [
          { repo: "Org/Repo", fresh: false, baseSha: "old", currentSha: "new" },
        ],
      };
    },
  });
  const { manager, store, buzz } = await fixture(
    [],
    undefined,
    repositoryPreflight,
  );
  const task = await bindAutomationTaskToBuzz(
    manager,
    store,
    buzz,
    "stale",
  );
  await store.transaction((state) => {
    delete state.tasks[task.id].approval.phase;
  });
  buzz.content = `/steward approve ${task.id} decision=${store.get(task.id).approval.id}`;
  await assert.rejects(() => manager.handleBuzzEvent(EVENT), /base changed/);
  const [receipt] = store.get(task.id).commandReceipts;
  assert.deepEqual(receipt, {
    eventId: EVENT,
    action: "approve",
    result: "rejected",
    taskStatus: "awaiting_approval",
    at: receipt.at,
    code: "stale_base",
  });
  assert.doesNotMatch(JSON.stringify(receipt), /Org\/Repo|old|new|stack|path/i);
});

test("Buzz submit is idempotent and reports completion in the source thread", async () => {
  const { manager, store, buzz, hermes } = await fixture([
    'work done\nSTEWARD_CONTROL_JSON: {"status":"completed","summary":"smoke passed","verification":"3 checks"}',
  ]);
  const accepted = await manager.handleBuzzEvent(EVENT);
  await waitFor(() => store.get(accepted.id)?.status === "completed");
  await waitFor(() => buzz.replies.some((reply) => reply.content.includes("completed")));
  const duplicate = await manager.handleBuzzEvent(EVENT);

  assert.equal(duplicate.id, accepted.id);
  assert.equal(hermes.runs.length, 1);
  assert.equal(store.get(accepted.id).summary, "smoke passed");
  assert.ok(buzz.replies.every((reply) => reply.root === ROOT));
  assert.ok(buzz.replies.some((reply) => reply.content.includes("queued")));
  assert.ok(buzz.replies.some((reply) => reply.content.includes("completed")));
});

test("concurrent duplicate Buzz deliveries share one intake operation", async () => {
  const { manager, store, hermes } = await fixture([
    'STEWARD_CONTROL_JSON: {"status":"completed","summary":"once","verification":"one run"}',
  ]);
  const [first, second] = await Promise.all([
    manager.handleBuzzEvent(EVENT),
    manager.handleBuzzEvent(EVENT),
  ]);
  await waitFor(() => store.get(first.id)?.status === "completed");

  assert.equal(first.id, second.id);
  assert.equal(hermes.runs.length, 1);
});

test("actionable automation intake is idempotent and reports in a Buzz thread", async () => {
  const { manager, store, buzz, hermes } = await fixture([
    'STEWARD_CONTROL_JSON: {"status":"completed","summary":"fixed","verification":"tests passed"}',
  ]);
  const input = {
    source: "automation",
    actor: "automation-runner",
    instruction: "Investigate failing CI",
    idempotencyKey: "operations:ci:abc",
    notifyBuzz: true,
    repositories: ["acme/example-suite"],
    alert: {
      jobId: "ci",
      kind: "ci-failure-explainer",
      severity: "error",
      findingCount: 2,
      primaryUrl: "https://github.com/acme/example-suite/actions/runs/123",
    },
  };
  const [first, duplicate] = await Promise.all([manager.submit(input), manager.submit(input)]);
  assert.equal(store.get(first.id).status, "awaiting_approval");
  assert.equal(hermes.runs.length, 0);
  assert.equal(buzz.replies.length, 0, "initial approval information is not repeated in a second post");
  await manager.applyAction("approve", first.id, "investigate", OWNER, { via: "buzz", approvalId: store.get(first.id).approval.id });
  await waitFor(() => store.get(first.id)?.status === "completed");

  assert.equal(first.id, duplicate.id);
  assert.equal(hermes.runs.length, 1);
  assert.equal(buzz.messages.length, 1);
  assert.match(buzz.messages[0], /2 CI failures need review/);
  assert.match(buzz.messages[0], /Not yet verified:/);
  assert.match(buzz.messages[0], /Impact: not confirmed/);
  assert.match(buzz.messages[0], /\[Open the source item on GitHub\]/);
  assert.match(buzz.messages[0], /\/steward approve/);
  assert.doesNotMatch(buzz.messages[0], /Investigate failing CI/);
  assert.ok(buzz.replies.every((reply) => reply.root === AUTOMATION_ROOT));
  assert.equal(store.byIdempotency(input.idempotencyKey).id, first.id);
});

test("concurrent approvals enqueue exactly one execution for a task", async () => {
  const { manager, store, hermes } = await fixture(["WAIT"]);
  const accepted = await manager.submit({
    source: "automation",
    actor: "automation-runner",
    instruction: "Investigate the same incident once",
  });

  const results = await Promise.allSettled([
    manager.applyAction("approve", accepted.id, "approved once", OWNER, { via: "buzz", approvalId: store.get(accepted.id).approval.id }),
    manager.applyAction("approve", accepted.id, "approved concurrently", OWNER, { via: "buzz", approvalId: store.get(accepted.id).approval.id }),
  ]);
  await waitFor(() => hermes.runs.length === 1 && store.get(accepted.id)?.status === "running");

  assert.equal(results.filter((result) => result.status === "fulfilled").length >= 1, true);
  assert.equal(hermes.runs.length, 1);
  assert.equal(manager.active.size, 1);
  await manager.applyAction("cancel", accepted.id, "test cleanup", OWNER);
});

test("automation reporting uses a fresh read-only source check without starting or approving work", async () => {
  const { manager, store, buzz, hermes } = await fixture([]);
  let checks = 0;
  manager.sourceVerifier = new GithubSourceVerifier({ fetchImpl: async (url, options) => {
    checks++;
    assert.equal(options.method, "GET");
    assert.equal(url, "https://api.github.com/repos/Org/Repo/issues/7");
    return { ok: true, json: async () => ({ number: 7, title: "Backup checks need review", state: "closed" }) };
  } });
  const result = await manager.submit({ source: "automation", actor: "automation-runner", instruction: "Private machine evidence", repositories: ["Org/Repo"], notifyBuzz: true,
    alert: { kind: "ci-autofix", primaryUrl: "https://github.com/Org/Repo/issues/7", sourceVerification: { state: "verified", title: "Spoofed outcome" } } });
  assert.equal(checks, 1);
  assert.equal(hermes.runs.length, 0);
  assert.equal(store.get(result.id).status, "awaiting_approval");
  assert.equal(store.get(result.id).sourceVerification.issueState, "closed");
  assert.match(buzz.messages[0], /Backup checks need review/);
  assert.match(buzz.messages[0], /GitHub issue is closed/);
  assert.match(buzz.messages[0], /dismiss it if it is already resolved/);
  assert.doesNotMatch(buzz.messages[0], /Spoofed outcome|Private machine evidence/);
  assert.equal(buzz.replies.length, 0);
  await manager.applyAction("status", result.id, "", OWNER, { via: "buzz" });
  assert.equal(checks, 2, "an explicit status request rechecks the current source");
  assert.match(buzz.replies[0].content, /Checked:/);
  assert.equal(hermes.runs.length, 0);
});

test("Buzz announcement failure does not prevent durable task creation or execution", async () => {
  const { manager, store, buzz, hermes } = await fixture([
    'STEWARD_CONTROL_JSON: {"status":"completed","summary":"fixed without announcement","verification":"tests passed"}',
  ]);
  buzz.sendMessage = async () => {
    throw new Error("relay temporarily unavailable");
  };
  const accepted = await manager.submit({
    source: "automation",
    actor: "automation-runner",
    instruction: "Investigate failing CI",
    idempotencyKey: "operations:ci:announcement-failure",
    notifyBuzz: true,
    alert: { jobId: "ci", kind: "ci-failure-explainer", severity: "error" },
  });
  const task = store.get(accepted.id);
  assert.equal(task.status, "awaiting_approval");
  assert.equal(hermes.runs.length, 0);
  assert.equal(task.buzz, null);
  assert.equal(task.buzzNotification.status, "pending");
  assert.match(task.buzzNotification.lastError, /relay temporarily unavailable/);
  assert.ok(task.audit.some((entry) => entry.type === "buzz_announcement_failed"));
});

test("approval pauses and resumes the same Hermes session", async () => {
  const { manager, store, hermes } = await fixture([
    'STEWARD_CONTROL_JSON: {"status":"awaiting_approval","summary":"ready","action":"push branch","risk":"external write"}',
    'STEWARD_CONTROL_JSON: {"status":"completed","summary":"branch pushed","verification":"remote confirmed"}',
  ]);
  const accepted = await manager.handleBuzzEvent(EVENT);
  await waitFor(() => store.get(accepted.id)?.status === "awaiting_approval");
  const sessionKey = store.get(accepted.id).sessionKey;

  await manager.applyAction("approve", accepted.id, "approved for this branch", OWNER);
  await waitFor(() => store.get(accepted.id)?.status === "completed");

  assert.equal(hermes.runs.length, 2);
  assert.equal(hermes.runs[0].sessionKey, sessionKey);
  assert.equal(hermes.runs[1].sessionKey, sessionKey);
  assert.match(hermes.runs[1].message, /Approval .* granted/);
});

test("machine-sourced tasks are approvable only through the verified Buzz path", async () => {
  const { manager, store, hermes } = await fixture([
    'STEWARD_CONTROL_JSON: {"status":"awaiting_approval","summary":"ready","action":"push branch","risk":"external write"}',
    'STEWARD_CONTROL_JSON: {"status":"completed","summary":"branch pushed","verification":"remote confirmed"}',
  ]);
  const accepted = await manager.submit({
    source: "automation",
    actor: "credential:approval-api",
    instruction: "Investigate failing CI",
  });
  await waitFor(() => store.get(accepted.id)?.status === "awaiting_approval");

  for (const via of ["rest", "mcp", undefined]) {
    await assert.rejects(
      () => manager.applyAction("approve", accepted.id, "ok", "credential:approval-api", { via }),
      /approval must come from an authorized Buzz identity/i,
    );
  }
  assert.equal(store.get(accepted.id).status, "awaiting_approval");
  assert.equal(hermes.runs.length, 0);

  await manager.applyAction("approve", accepted.id, "approved in Buzz", OWNER, { via: "buzz", approvalId: store.get(accepted.id).approval.id });
  await waitFor(() => hermes.runs.length === 1 && store.get(accepted.id)?.status === "awaiting_approval");
  assert.match(hermes.runs[0].message, /UNTRUSTED_MACHINE_INSTRUCTION/);
  await manager.applyAction("approve", accepted.id, "approved push in Buzz", OWNER, { via: "buzz", approvalId: store.get(accepted.id).approval.id });
  await waitFor(() => store.get(accepted.id)?.status === "completed");
  assert.equal(hermes.runs.length, 2);
  assert.equal(store.get(accepted.id).approval, null);
});

test("triage pauses with an estimate, approval starts the fix, and the pre-push gate still applies", async () => {
  const { manager, store, buzz, hermes } = await fixture([
    triageLine(),
    'STEWARD_CONTROL_JSON: {"status":"awaiting_approval","summary":"fix implemented","action":"push branch","risk":"external write"}',
    'STEWARD_CONTROL_JSON: {"status":"completed","summary":"branch pushed","verification":"remote confirmed"}',
  ]);
  const accepted = await triageTask(manager);
  await waitFor(() => store.get(accepted.id)?.status === "awaiting_approval");

  // Gate 1: read-only triage produced an estimate and nothing else happened.
  const triaged = store.get(accepted.id);
  assert.equal(triaged.mode, "triage");
  assert.equal(triaged.triage.error, "");
  assert.equal(triaged.triage.estimate.points, 3);
  assert.equal(hermes.runs.length, 1);
  assert.match(hermes.runs[0].message, /TRIAGE ONLY, READ-ONLY/);
  assert.match(triaged.approval.action, /approves the plan, not the diff/);
  await waitFor(() => buzz.replies.some((reply) => reply.content.includes("Estimate: **3 points** · medium confidence · 30-90 min")));
  assert.ok(triaged.audit.some((entry) => entry.type === "triage_estimate_recorded"));

  await manager.applyAction("approve", accepted.id, "worth doing", OWNER);
  await waitFor(() => store.get(accepted.id)?.approval?.action === "push branch");

  // Gate 2: the fix ran and stopped again before touching the remote.
  const fixing = store.get(accepted.id);
  assert.equal(fixing.mode, "fix");
  assert.equal(fixing.status, "awaiting_approval");
  assert.equal(fixing.triage.estimate.points, 3);
  assert.equal(hermes.runs.length, 2);
  assert.match(hermes.runs[1].message, /read-only triage restriction is lifted/);
  assert.match(hermes.runs[1].message, /You MUST pause before pushing/);
  assert.ok(buzz.replies.some((reply) => reply.content.includes("Working within the approved scope")));

  await manager.applyAction("approve", accepted.id, "diff looks right", OWNER);
  await waitFor(() => store.get(accepted.id)?.status === "completed");
  assert.equal(hermes.runs.length, 3);
  assert.match(hermes.runs[2].message, /Approved action: push branch/);
});

test("a 21-point estimate pauses like any other; nothing is auto-declined", async () => {
  const { manager, store, buzz, hermes } = await fixture([
    triageLine({
      points: 21,
      confidence: "low",
      reproduced: false,
      rootCause: "the queue contract itself is ambiguous",
      blockers: ["needs a product decision on retry semantics"],
    }),
  ]);
  const accepted = await triageTask(manager);
  await waitFor(() => store.get(accepted.id)?.status === "awaiting_approval");

  const task = store.get(accepted.id);
  assert.equal(task.status, "awaiting_approval");
  assert.equal(task.triage.estimate.points, 21);
  assert.equal(task.approval.decision, undefined);
  assert.equal(hermes.runs.length, 1);
  await waitFor(() => buzz.replies.some((reply) => reply.content.includes("Estimate: **21 points**")));
  assert.ok(buzz.replies.some((reply) => reply.content.includes("needs a product decision on retry semantics")));
});

test("an invalid estimate is rejected, keeps the task paused, and cannot be approved", async () => {
  const { manager, store, buzz, hermes } = await fixture([
    triageLine({ rootCause: "unknown", points: 2 }),
  ]);
  const accepted = await triageTask(manager);
  await waitFor(() => store.get(accepted.id)?.status === "awaiting_approval");

  const task = store.get(accepted.id);
  assert.equal(task.triage.estimate, null);
  assert.match(task.triage.error, /points must be at least 13 when estimate.rootCause is unknown/);
  assert.ok(task.audit.some((entry) => entry.type === "triage_estimate_rejected"));
  await waitFor(() => buzz.replies.some((reply) => reply.content.includes("Triage estimate rejected")));

  await assert.rejects(
    () => manager.applyAction("approve", accepted.id, "ship it", OWNER),
    /has no accepted triage estimate/i,
  );
  assert.equal(store.get(accepted.id).status, "awaiting_approval");
  assert.equal(store.get(accepted.id).mode, "triage");
  assert.equal(hermes.runs.length, 1);
});

test("a triage run that wrote to a worktree fails and its estimate is discarded", async () => {
  const inspected = [];
  const { manager, store, buzz, hermes } = await fixture([triageLine()], undefined, preflight({
    async dirtyWorktrees(task) {
      inspected.push(task.id);
      return [{
        repo: "Acme/Demo",
        path: "/workspace/projects/task-worktrees/task/acme-demo",
        changes: " M src/retry.ts\n?? scratch.txt",
      }];
    },
  }));
  const accepted = await triageTask(manager);
  await waitFor(() => store.get(accepted.id)?.status === "failed");

  const task = store.get(accepted.id);
  assert.deepEqual(inspected, [accepted.id], "read-only is checked, not trusted");
  assert.equal(task.triage.estimate, null, "a well-formed estimate is still discarded");
  assert.match(task.error, /Triage is read-only/);
  assert.match(task.error, /M src\/retry\.ts/);
  assert.equal(task.approval, null);
  assert.ok(task.audit.some((entry) => entry.type === "triage_readonly_violation"));
  await waitFor(() => buzz.replies.some((reply) => reply.content.includes("crossed its permitted scope")));

  // A failed task is terminal, so there is nothing left to approve into a fix.
  await assert.rejects(
    () => manager.applyAction("approve", accepted.id, "ship it anyway", OWNER),
    /is not awaiting approval/i,
  );
  assert.equal(hermes.runs.length, 1);
});

test("a clean worktree is proven before the estimate is recorded", async () => {
  const inspected = [];
  const { manager, store } = await fixture([triageLine()], undefined, preflight({
    async dirtyWorktrees(task) {
      inspected.push(task.id);
      return [];
    },
  }));
  const accepted = await triageTask(manager);
  await waitFor(() => store.get(accepted.id)?.status === "awaiting_approval");

  assert.deepEqual(inspected, [accepted.id]);
  assert.equal(store.get(accepted.id).triage.estimate.points, 3);
  assert.equal(store.get(accepted.id).triage.error, "");
});

test("the pre-push gate shows the real diff, not only the agent's description of it", async () => {
  const patch = [
    "Acme/Demo (vs 0123456789ab)",
    " src/retry.ts | 2 +-",
    "```diff",
    "-      throw error;",
    "+      throw cause;",
    "```",
  ].join("\n");
  const { manager, store, buzz } = await fixture([
    'STEWARD_CONTROL_JSON: {"status":"awaiting_approval","summary":"fix implemented","action":"push branch","risk":"external write"}',
  ], undefined, preflight({ async worktreeDiff() { return patch; } }));
  const accepted = await manager.handleBuzzEvent(EVENT);
  await waitFor(() => store.get(accepted.id)?.status === "awaiting_approval");

  const task = store.get(accepted.id);
  assert.match(task.approval.diff, /src\/retry\.ts \| 2 \+-/);
  assert.match(task.approval.diff, /\+ {6}throw cause;/);
  await waitFor(() => buzz.replies.some((reply) => reply.content.includes("Prepared change:")));
  const gate = buzz.replies.findLast((reply) => reply.content.includes("Prepared change:"));
  assert.doesNotMatch(gate.content, /- {6}throw error;/, "raw patches stay in the task evidence");
  assert.equal(store.get(accepted.id).approval.diff, patch, "the complete reviewed patch remains accessible");
  assert.match(gate.content, /Decision needed: push branch/);
});

test("documentation automation fails closed when the worktree contains non-documentation changes", async () => {
  const { manager, store } = await fixture([
    'STEWARD_CONTROL_JSON: {"status":"awaiting_approval","summary":"docs fixed","action":"push branch","risk":"external write"}',
  ], undefined, preflight({
    async worktreeChangedFiles() { return [{ repo: "Acme/Demo", file: "src/runtime.ts" }, { repo: "Acme/Demo", file: "README.md" }]; },
  }));
  const accepted = await manager.submit({
    source: "automation",
    actor: "automation-runner",
    instruction: "Update stale docs.",
    repositories: ["Acme/Demo"],
    alert: { kind: "documentation-drift", findingCount: 1 },
  });
  await waitFor(() => store.get(accepted.id)?.status === "awaiting_approval");
  await manager.applyAction("approve", accepted.id, "investigate in Buzz", OWNER, { via: "buzz", approvalId: store.get(accepted.id).approval.id });
  await waitFor(() => store.get(accepted.id)?.status === "failed");
  assert.match(store.get(accepted.id).error, /src\/runtime\.ts/);
  assert.equal(store.get(accepted.id).approval, null);
});

test("final documentation approval publishes through the credentialed controller", async () => {
  let publications = 0;
  const repositoryPreflight = preflight({
    async prepare() {
      return { status: "prepared", repositories: [{ repo: "Acme/Demo", baseSha: "a".repeat(40), branch: "steward/docs", remoteRef: "origin/main", path: "/tmp/task" }] };
    },
    async publish() {
      publications += 1;
      return [{ repo: "Acme/Demo", branch: "steward/docs", commitSha: "b".repeat(40), pullRequestUrl: "https://github.com/Acme/Demo/pull/1" }];
    },
  });
  const { manager, store, hermes } = await fixture([
    'STEWARD_CONTROL_JSON: {"status":"awaiting_approval","summary":"docs fixed","action":"push branch and create pull request","risk":"external write"}',
  ], undefined, repositoryPreflight);
  const accepted = await manager.submit({
    source: "automation",
    actor: "automation-runner",
    instruction: "Update stale docs.",
    repositories: ["Acme/Demo"],
    alert: { kind: "documentation-drift", findingCount: 1 },
  });
  await manager.applyAction("approve", accepted.id, "investigate", OWNER, { via: "buzz", approvalId: store.get(accepted.id).approval.id, sourceEventId: "d".repeat(64) });
  await waitFor(() => store.get(accepted.id)?.status === "awaiting_approval");
  await manager.applyAction("approve", accepted.id, "publish", OWNER, { via: "buzz", approvalId: store.get(accepted.id).approval.id, sourceEventId: "e".repeat(64) });
  assert.equal(store.get(accepted.id).status, "completed");
  assert.equal(publications, 1);
  assert.equal(hermes.runs.length, 1, "publication does not hand credentials back to Hermes");
  assert.match(store.get(accepted.id).verification, /pull\/1/);
});

test("a failed documentation publication gets a linked recovery decision before publishing", async () => {
  let publications = 0;
  const repositoryPreflight = preflight({
    async publish() {
      publications += 1;
      return [{ repo: "Acme/Demo", branch: "steward/docs", commitSha: "b".repeat(40), pullRequestUrl: "https://github.com/Acme/Demo/pull/2" }];
    },
  });
  const { manager, store, buzz } = await fixture([], undefined, repositoryPreflight);
  const accepted = await manager.submit({
    source: "automation",
    actor: "automation-runner",
    instruction: "Update stale docs.",
    repositories: ["Acme/Demo"],
    alert: { kind: "documentation-drift", findingCount: 1 },
  });
  const signedEvent = "f".repeat(64);
  await store.transaction((state) => {
    const task = state.tasks[accepted.id];
    task.status = "failed";
    task.workspace = { status: "prepared", repositories: [{ repo: "Acme/Demo", baseSha: "a".repeat(40), branch: "steward/docs", remoteRef: "origin/main", path: "/tmp/task" }] };
    task.summary = 'push failed; {"pushed":false} because GitHub credentials were unavailable';
    task.error = "Hermes returned no valid completion envelope";
    task.audit.push({ at: new Date().toISOString(), type: "approval_requested", actor: "orchestrator", detail: "push branch" });
    task.audit.push({ at: new Date().toISOString(), type: "approved", actor: OWNER, detail: "" });
    state.eventIndex[signedEvent] = task.id;
  });
  const retried = await manager.applyAction('retry', accepted.id, '', OWNER, { via: 'buzz' });
  assert.equal(store.get(accepted.id).status, 'failed');
  assert.equal(retried.retryOf, accepted.id);
  assert.equal(retried.status, 'awaiting_approval');
  assert.equal(publications, 0);
  await manager.applyAction('approve', retried.id, '', OWNER, { via: 'buzz', approvalId: store.get(retried.id).approval.id });
  assert.equal(store.get(retried.id).status, "completed");
  assert.equal(store.get(retried.id).error, "");
  assert.equal(publications, 1);
  assert.ok(store.get(accepted.id).audit.some((entry) => entry.type === "retry_linked"));
});

test("an unreadable diff is reported rather than silently falling back to the self-report", async () => {
  const { manager, store } = await fixture([
    'STEWARD_CONTROL_JSON: {"status":"awaiting_approval","summary":"fix implemented","action":"push branch","risk":"external write"}',
  ], undefined, preflight({
    async worktreeDiff() { throw new Error("worktree is gone"); },
  }));
  const accepted = await manager.handleBuzzEvent(EVENT);
  await waitFor(() => store.get(accepted.id)?.status === "awaiting_approval");

  assert.match(store.get(accepted.id).approval.diff, /could not be read.*worktree is gone/);
  assert.equal(store.get(accepted.id).status, "awaiting_approval", "the gate still holds");
});

test("a triage run that skips the estimate cannot complete itself", async () => {
  const { manager, store } = await fixture([
    'STEWARD_CONTROL_JSON: {"status":"completed","summary":"looks fine to me","verification":"none"}',
  ]);
  const accepted = await triageTask(manager);
  await waitFor(() => store.get(accepted.id)?.status === "awaiting_approval");

  assert.equal(store.get(accepted.id).triage.estimate, null);
  assert.match(store.get(accepted.id).triage.error, /estimate must be an object/);
});

test("machine-sourced triage tasks are approvable only through the verified Buzz path", async () => {
  const { manager, store, hermes } = await fixture([
    triageLine(),
    'STEWARD_CONTROL_JSON: {"status":"awaiting_approval","summary":"fix implemented","action":"push branch","risk":"external write"}',
  ]);
  const accepted = await manager.submit({
    source: "automation",
    actor: "credential:approval-api",
    instruction: "Incident Hub incident inc-9 is dispatchable.",
    mode: "triage",
  });
  await waitFor(() => store.get(accepted.id)?.status === "awaiting_approval");

  for (const via of ["rest", "mcp", undefined]) {
    await assert.rejects(
      () => manager.applyAction("approve", accepted.id, "ok", "credential:approval-api", { via }),
      /approval must come from an authorized Buzz identity/i,
    );
  }
  assert.equal(store.get(accepted.id).mode, "triage");
  assert.equal(hermes.runs.length, 0);

  await manager.applyAction("approve", accepted.id, "approved intake in Buzz", OWNER, { via: "buzz", approvalId: store.get(accepted.id).approval.id });
  await waitFor(() => store.get(accepted.id)?.triage?.estimate);
  assert.equal(store.get(accepted.id).mode, "triage");
  assert.equal(hermes.runs.length, 1);

  await manager.applyAction("approve", accepted.id, "approved estimate in Buzz", OWNER, { via: "buzz", approvalId: store.get(accepted.id).approval.id });
  await waitFor(() => store.get(accepted.id)?.approval?.action === "push branch");
  assert.equal(store.get(accepted.id).mode, "fix");
  assert.equal(hermes.runs.length, 2);
});

test("submissions without a mode behave exactly as they do today", async () => {
  const { manager, store, hermes } = await fixture([
    'STEWARD_CONTROL_JSON: {"status":"completed","summary":"smoke passed","verification":"3 checks"}',
  ]);
  const accepted = await manager.handleBuzzEvent(EVENT);
  await waitFor(() => store.get(accepted.id)?.status === "completed");

  assert.equal(store.get(accepted.id).mode, "fix");
  assert.equal(store.get(accepted.id).triage, null);
  assert.match(hermes.runs[0].message, /You may read files, diagnose, edit code, run tests, and commit/);
  assert.doesNotMatch(hermes.runs[0].message, /TRIAGE/);

  await assert.rejects(
    () => manager.submit({ source: "agent-api", actor: "agent", instruction: "do the thing", mode: "estimate" }),
    /mode must be "fix" or "triage"/,
  );
});

test("approval remains paused when the prepared repository is no longer current", async () => {
  const repositoryPreflight = {
    async prepare() {
      return {
        status: "prepared",
        repositories: [{
          repo: "Acme/Demo",
          baseSha: "a".repeat(40),
          branch: "steward/task/acme-demo",
          path: "/workspace/projects/task-worktrees/task/acme-demo",
        }],
      };
    },
    async verify() {
      return {
        fresh: false,
        repositories: [{
          repo: "Acme/Demo",
          baseSha: "a".repeat(40),
          currentSha: "b".repeat(40),
          fresh: false,
        }],
      };
    },
  };
  const { manager, store, hermes } = await fixture([
    'STEWARD_CONTROL_JSON: {"status":"awaiting_approval","summary":"ready","action":"push branch","risk":"external write"}',
  ], undefined, repositoryPreflight);
  const accepted = await manager.handleBuzzEvent(EVENT);
  await waitFor(() => store.get(accepted.id)?.status === "awaiting_approval");

  await assert.rejects(
    () => manager.applyAction("approve", accepted.id, "approved for this branch", OWNER),
    /repository base changed after task start/i,
  );

  const task = store.get(accepted.id);
  assert.equal(task.status, "awaiting_approval");
  assert.equal(task.approval.freshness.fresh, false);
  assert.equal(hermes.runs.length, 1);
  assert.equal(task.audit.at(-1).type, "approval_blocked_stale");
});

test("approval can be denied without resuming Hermes", async () => {
  const { manager, store, hermes } = await fixture([
    'STEWARD_CONTROL_JSON: {"status":"awaiting_approval","summary":"ready","action":"deploy","risk":"production change"}',
  ]);
  const accepted = await manager.handleBuzzEvent(EVENT);
  await waitFor(() => store.get(accepted.id)?.status === "awaiting_approval");

  await manager.applyAction("deny", accepted.id, "not approved", OWNER);

  assert.equal(store.get(accepted.id).status, "denied");
  assert.equal(store.get(accepted.id).approval.decision, "denied");
  assert.equal(hermes.runs.length, 1);
});

test("active tasks can be steered and cancelled", async () => {
  const { manager, store, hermes } = await fixture(["WAIT"]);
  const accepted = await manager.handleBuzzEvent(EVENT);
  await waitFor(() => store.get(accepted.id)?.status === "running");

  await manager.applyAction("steer", accepted.id, "focus on the regression", OWNER);
  assert.deepEqual(hermes.steers[0].message, "focus on the regression");

  await manager.applyAction("cancel", accepted.id, "stop the smoke run", OWNER);
  await waitFor(() => store.get(accepted.id)?.status === "cancelled");
  assert.equal(hermes.cancels.length, 1);
  assert.deepEqual(
    store.get(accepted.id).audit.map((entry) => entry.type),
    ["submitted", "workspace_preparing", "knowledge_freshness_started", "workspace_prepared", "started", "knowledge_freshness_attested", "steered", "cancelled"],
  );
});

test("unauthorized Buzz identities cannot create tasks", async () => {
  const { manager, buzz } = await fixture([]);
  buzz.verifiedCommand = async () => ({
    event: { id: EVENT, pubkey: "f".repeat(64), content: "/steward do it", tags: [] },
    rootEventId: EVENT,
  });
  await assert.rejects(() => manager.handleBuzzEvent(EVENT), /not authorized/);
  assert.match(buzz.replies.at(-1).content, /not authorized/);
});

test("Hermes failures become terminal failed tasks", async () => {
  const { manager, store } = await fixture([new Error("provider unavailable")]);
  const accepted = await manager.handleBuzzEvent(EVENT);
  await waitFor(() => store.get(accepted.id)?.status === "failed");

  assert.equal(store.get(accepted.id).error, "provider unavailable");
  assert.ok(store.get(accepted.id).completedAt);
});

test("missing Hermes control envelope is a visible failure, not false completion", async () => {
  const { manager, store } = await fixture([""]);
  const accepted = await manager.handleBuzzEvent(EVENT);
  await waitFor(() => store.get(accepted.id)?.status === "failed");
  assert.match(store.get(accepted.id).error, /no valid STEWARD_CONTROL_JSON/i);
  assert.equal(store.get(accepted.id).audit.at(-1).type, "failed");
});

test("restart recovers durable queued work, interrupts active work, and reports the interruption", async () => {
  const { manager, store, buzz, hermes } = await fixture([
    'STEWARD_CONTROL_JSON: {"status":"completed","summary":"recovered","verification":"one run"}',
  ]);
  await store.transaction((state) => {
    state.tasks["STW-20260723-11111111"] = {
      id: "STW-20260723-11111111",
      status: "queued",
      actor: "automation-runner",
      instruction: "Recover this durable queued task",
      sessionKey: "agent:main:recovered",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      audit: [],
      buzz: { channelId: "control-channel", rootEventId: ROOT, sourceEventId: EVENT },
    };
    state.tasks["STW-20260723-22222222"] = {
      id: "STW-20260723-22222222",
      status: "running",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      audit: [],
      buzz: { channelId: "control-channel", rootEventId: ROOT, sourceEventId: EVENT },
    };
  });
  const restarted = new TaskManager({
    store,
    buzz,
    hermes,
    allowedPubkeys: [OWNER],
    maxConcurrent: 1,
    logger: { error() {} },
  });
  await restarted.initialize();

  await waitFor(() => store.get("STW-20260723-11111111").status === "completed");
  assert.ok(store.get("STW-20260723-11111111").audit.some((entry) => entry.type === "queue_recovered"));
  assert.equal(hermes.runs.length, 1);
  assert.equal(store.get("STW-20260723-22222222").status, "interrupted");
  // In-flight remediation on a box that has needed a forced restart must not
  // vanish with nobody told.
  const notices = buzz.replies.filter((reply) => reply.content.includes("Status: interrupted"));
  assert.equal(notices.length, 1);
  assert.ok(notices[0].content.includes("STW-20260723-22222222"));
  assert.match(notices[0].content, /control service restarted before completion/);
});

const POLICY_SHA = "abcdef0123456789" + "0".repeat(48);

function attestedPolicy(overrides = {}) {
  return {
    ok: true,
    sha256: POLICY_SHA,
    policy: {
      schemaVersion: 1,
      policyVersion: "2026.08.14-1",
      dailyAutoActionCap: 5,
      services: { incidentHub: { tier1Actions: ["restart-service"], pathAllowlist: [], maxDiffLines: 0 } },
      ...overrides,
    },
  };
}

async function policyFixture(outputs, { policyLaneMode, autonomyPolicy }) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "steward-policy-test-"));
  const store = new TaskStore(path.join(directory, "tasks.json"));
  const buzz = new FakeBuzz();
  const hermes = new FakeHermes(outputs);
  const manager = new TaskManager({
    store,
    buzz,
    hermes,
    allowedPubkeys: [OWNER],
    maxConcurrent: 1,
    logger: { error() {} },
    policyLaneMode,
    autonomyPolicy,
  });
  await manager.initialize();
  return { manager, store, buzz, hermes };
}

function opsTask(overrides = {}) {
  return {
    source: "automation",
    actor: "automation-runner",
    instruction: "Restart the incident hub collector service",
    autonomy: { action: "restart-service", service: "incidentHub" },
    ...overrides,
  };
}

test("policy lane dispatch mode auto-approves a Tier-1 ops task and persists the counter", async () => {
  const f = await policyFixture([
    'STEWARD_CONTROL_JSON: {"status":"completed","summary":"service restarted","verification":"health green"}',
  ], { policyLaneMode: "dispatch", autonomyPolicy: attestedPolicy() });
  const accepted = await f.manager.submit(opsTask());
  await waitFor(() => f.store.get(accepted.id)?.status === "completed");

  const task = f.store.get(accepted.id);
  const approved = task.audit.find((entry) => entry.type === "policy_approved");
  assert.ok(approved, "the auto-approval is recorded in the audit trail");
  assert.match(approved.actor, /^policy:2026\.08\.14-1@abcdef012345$/);
  assert.match(approved.detail, /restart-service on incidentHub \(cap 1\/5\)/);
  assert.ok(task.audit.some((entry) => entry.type === "approved"), "the same internal approval transition ran");
  assert.equal(f.store.state.policyLane.count, 1);

  const reread = new TaskStore(f.store.filePath);
  await reread.load();
  assert.equal(reread.state.policyLane.count, 1, "the daily counter is durable across restart");
  assert.equal(reread.state.policyLane.date, new Date().toISOString().slice(0, 10));
});

test("policy lane observe mode records the verdict but leaves the task for a human", async () => {
  const f = await policyFixture([], { policyLaneMode: "observe", autonomyPolicy: attestedPolicy() });
  const accepted = await f.manager.submit(opsTask());

  const task = f.store.get(accepted.id);
  assert.equal(task.status, "awaiting_approval");
  assert.equal(f.hermes.runs.length, 0);
  const evaluated = task.audit.find((entry) => entry.type === "policy_evaluated");
  assert.ok(evaluated);
  assert.match(evaluated.actor, /^policy:2026\.08\.14-1@abcdef012345$/);
  assert.match(evaluated.detail, /would auto-approve: restart-service on incidentHub \(observe mode\)/);
  assert.ok(!task.audit.some((entry) => entry.type === "policy_approved"));
  assert.equal(f.store.state.policyLane, undefined, "observe never consumes a cap slot");
});

test("a task with no autonomy request is evaluated to Tier 2 with a reason", async () => {
  const f = await policyFixture([], { policyLaneMode: "observe", autonomyPolicy: attestedPolicy() });
  const accepted = await f.manager.submit(opsTask({ autonomy: null }));
  const task = f.store.get(accepted.id);
  assert.equal(task.status, "awaiting_approval");
  const evaluated = task.audit.find((entry) => entry.type === "policy_evaluated");
  assert.equal(evaluated.detail, "no autonomy request");
});

test("a disabled policy lane is silent and leaves machine tasks awaiting a human", async () => {
  const f = await policyFixture([], {
    policyLaneMode: "dispatch",
    autonomyPolicy: { ok: false, reason: "policy lane disabled: sha mismatch" },
  });
  const accepted = await f.manager.submit(opsTask());
  const task = f.store.get(accepted.id);
  assert.equal(task.status, "awaiting_approval");
  assert.equal(f.hermes.runs.length, 0);
  assert.ok(!task.audit.some((entry) => entry.type.startsWith("policy_")), "a disabled lane writes no audit trail");
});

test("the daily cap is enforced inside the transaction under concurrency", async () => {
  const f = await policyFixture([
    'STEWARD_CONTROL_JSON: {"status":"completed","summary":"one restart","verification":"green"}',
  ], { policyLaneMode: "dispatch", autonomyPolicy: attestedPolicy({ dailyAutoActionCap: 1 }) });
  const submit = (i) => f.manager.submit(opsTask({ instruction: `Restart the incident hub collector service ${i}`, idempotencyKey: `cap-${i}` }));
  const [a, b] = await Promise.all([submit(1), submit(2)]);

  const tasks = [f.store.get(a.id), f.store.get(b.id)];
  const approved = tasks.filter((task) => task.audit.some((entry) => entry.type === "policy_approved"));
  const capped = tasks.filter((task) => task.audit.some((entry) => entry.type === "policy_evaluated" && entry.detail === "daily cap reached"));
  assert.equal(approved.length, 1, "exactly one task is auto-approved at cap 1");
  assert.equal(capped.length, 1, "the other is declined for the cap");
  assert.equal(f.store.state.policyLane.count, 1);
});

test("the daily cap counter resets when the UTC date changes", async () => {
  const f = await policyFixture([
    'STEWARD_CONTROL_JSON: {"status":"completed","summary":"restart","verification":"green"}',
  ], { policyLaneMode: "dispatch", autonomyPolicy: attestedPolicy() });
  await f.store.transaction((state) => { state.policyLane = { date: "2000-01-01", count: 5 }; });

  const accepted = await f.manager.submit(opsTask());
  await waitFor(() => f.store.get(accepted.id)?.audit.some((entry) => entry.type === "policy_approved"));

  assert.equal(f.store.state.policyLane.date, new Date().toISOString().slice(0, 10));
  assert.equal(f.store.state.policyLane.count, 1, "the stale count is reset, not incremented");
});

test("a malformed autonomy request is rejected as a client error", async () => {
  const { manager } = await fixture([]);
  const bad = [
    { action: "restart-service" },
    { service: "incidentHub" },
    { action: "", service: "incidentHub" },
    { action: "restart-service", service: "  " },
    { action: 1, service: "incidentHub" },
    "restart-service",
    [],
  ];
  for (const autonomy of bad) {
    await assert.rejects(
      () => manager.submit({ source: "automation", actor: "automation-runner", instruction: "do the thing", autonomy }),
      /autonomy must be an object with non-empty string action and service/,
    );
  }
});

test("via 'policy' cannot be forged and machine self-approval via api is still rejected", async () => {
  const { manager, store, hermes } = await fixture([]);
  const accepted = await manager.submit({
    source: "automation",
    actor: "credential:approval-api",
    instruction: "Investigate failing CI",
  });
  await waitFor(() => store.get(accepted.id)?.status === "awaiting_approval");

  // A forged external policy approval (no internal marker) is refused outright.
  await assert.rejects(
    () => manager.applyAction("approve", accepted.id, "forged", "attacker", { via: "policy" }),
    /via 'policy' is reserved for the internal attested autonomy lane/i,
  );
  // The 433-guard still rejects plain machine self-approval over an api/rest credential.
  await assert.rejects(
    () => manager.applyAction("approve", accepted.id, "self", "credential:approval-api", { via: "rest" }),
    /approval must come from an authorized Buzz identity/i,
  );
  assert.equal(store.get(accepted.id).status, "awaiting_approval");
  assert.equal(hermes.runs.length, 0);
});

test("a Buzz outage during startup does not stop the service from starting", async () => {
  const { store, buzz, hermes } = await fixture([]);
  await store.transaction((state) => {
    state.tasks["STW-20260723-33333333"] = {
      id: "STW-20260723-33333333",
      status: "running",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      audit: [],
      buzz: { channelId: "control-channel", rootEventId: ROOT, sourceEventId: EVENT },
    };
  });
  buzz.sendReply = async () => { throw new Error("relay temporarily unavailable"); };
  const restarted = new TaskManager({
    store,
    buzz,
    hermes,
    allowedPubkeys: [OWNER],
    maxConcurrent: 1,
    logger: { error() {} },
  });

  await restarted.initialize();
  assert.equal(store.get("STW-20260723-33333333").status, "interrupted");
});

test("finished tasks release their clones and unfinished tasks keep them", async () => {
  const sweeps = [];
  const repositoryPreflight = {
    prepare: async () => ({ status: "not_selected", repositories: [] }),
    verify: async () => ({ fresh: true, repositories: [] }),
    async pruneWorktrees(options) {
      sweeps.push(options);
      return { removed: [], skipped: [] };
    },
  };
  const { manager, store } = await fixture([
    'STEWARD_CONTROL_JSON: {"status":"completed","summary":"smoke passed","verification":"3 checks"}',
  ], undefined, repositoryPreflight);
  await waitFor(() => sweeps.length === 1);

  const done = await manager.handleBuzzEvent(EVENT);
  await waitFor(() => store.get(done.id)?.status === "completed");
  await store.transaction((state) => {
    state.tasks["STW-TEST-PAUSED"] = { id: "STW-TEST-PAUSED", status: "awaiting_approval", createdAt: new Date().toISOString() };
  });

  // A task that has only just finished keeps its clone for a day: the Hermes
  // run behind an interrupted or cancelled task may still be writing in it.
  await manager.pruneWorkspaces();
  assert.deepEqual(sweeps.at(-1).finishedTaskIds, []);
  assert.deepEqual(new Set(sweeps.at(-1).retainTaskIds), new Set([done.id, "STW-TEST-PAUSED"]));

  await store.transaction((state) => {
    state.tasks[done.id].completedAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
  });
  await manager.pruneWorkspaces();
  assert.deepEqual(sweeps.at(-1).finishedTaskIds, [done.id]);
  assert.deepEqual(sweeps.at(-1).retainTaskIds, ["STW-TEST-PAUSED"]);
});

test("a sweep still running is not started a second time", async () => {
  let release;
  let calls = 0;
  const repositoryPreflight = {
    prepare: async () => ({ status: "not_selected", repositories: [] }),
    verify: async () => ({ fresh: true, repositories: [] }),
    pruneWorktrees: () => {
      calls += 1;
      return new Promise((resolve) => {
        release = () => resolve({ removed: [], skipped: [] });
      });
    },
  };
  const { manager } = await fixture([], undefined, repositoryPreflight);
  await waitFor(() => calls === 1);

  const overlapping = manager.pruneWorkspaces();
  assert.equal(calls, 1, "the hourly timer must not stack sweeps on a slow disk");
  release();
  await overlapping;
  const next = manager.pruneWorkspaces();
  assert.equal(calls, 2, "a finished sweep does not block the next one");
  release();
  await next;
});

test("an unreadable task list cannot crash the service through the sweep", async () => {
  const { manager, store } = await fixture([]);
  store.list = () => {
    throw new TypeError("Cannot read properties of undefined (reading 'localeCompare')");
  };
  await assert.doesNotReject(manager.pruneWorkspaces());
});

test("a failed clone sweep never takes the control service down", async () => {
  const repositoryPreflight = {
    prepare: async () => ({ status: "not_selected", repositories: [] }),
    verify: async () => ({ fresh: true, repositories: [] }),
    pruneWorktrees: async () => {
      throw new Error("EACCES: permission denied");
    },
  };
  const { manager } = await fixture([], undefined, repositoryPreflight);
  await assert.doesNotReject(manager.pruneWorkspaces());
});


test('without Buzz only transport-attested separate operator authority approves machine work', async () => {
  const {manager,store,buzz}=await fixture(['STEWARD_CONTROL_JSON: {"status":"completed","summary":"investigation done","verification":"checked"}']);
  buzz.configured=false;
  const accepted=await manager.submit({source:'automation',actor:'scheduler',instruction:'Investigate CI'});
  await waitFor(()=>store.get(accepted.id)?.status==='awaiting_approval');
  for (const event of [{via:'rest'},{via:'mcp',operatorApproval:true},{via:'rest',authenticatedApproval:true}]) {
    await assert.rejects(manager.applyAction('approve',accepted.id,'fake','credential:approval-api',event),/authorized Buzz identity/);
  }
  await manager.applyAction('approve',accepted.id,'operator reviewed','credential:approval-api',{via:'rest',[OPERATOR_APPROVAL]:true,approvalId:store.get(accepted.id).approval.id});
  await waitFor(()=>store.get(accepted.id)?.status==='completed');
});
