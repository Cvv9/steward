import assert from "node:assert/strict";
import test from "node:test";

import {
  TRIAGE_POINTS,
  bearerToken,
  continuationPrompt,
  formatTriageEstimate,
  initialAgentPrompt,
  listPublicTasks,
  newTaskId,
  parseCommand,
  parseControlEnvelope,
  publicTask,
  threadRootForEvent,
  timingSafeEqualText,
  triageEstimateError,
} from "./control.mjs";

test("completed tasks do not expose a stale historical error", () => {
  assert.equal(publicTask({ id: "STW-1", status: "completed", error: "old failure" }).error, "");
  assert.equal(publicTask({ id: "STW-2", status: "failed", error: "current failure" }).error, "current failure");
});

test("listPublicTasks filters and paginates safe summaries newest first", () => {
  const tasks = [
    { id: "STW-1", status: "running", mode: "fix", repositories: ["acme/app"], instruction: "private prompt one", audit: [{ detail: "private" }], workspace: { path: "private" }, createdAt: "2026-08-30T08:00:00.000Z", updatedAt: "2026-08-30T08:01:00.000Z" },
    { id: "STW-2", status: "queued", mode: "triage", repositories: ["acme/app"], instruction: "private prompt two", createdAt: "2026-08-30T09:00:00.000Z", updatedAt: "2026-08-30T09:01:00.000Z" },
    { id: "STW-3", status: "running", mode: "fix", repositories: ["acme/other"], instruction: "private prompt three", createdAt: "2026-08-30T10:00:00.000Z", updatedAt: "2026-08-30T10:01:00.000Z" },
  ];

  const first = listPublicTasks(tasks, { repository: "acme/app", limit: 1 });
  assert.deepEqual(first.tasks.map((task) => task.id), ["STW-2"]);
  assert.ok(first.nextCursor);
  assert.equal("instruction" in first.tasks[0], false);
  assert.equal("audit" in first.tasks[0], false);
  assert.equal("workspace" in first.tasks[0], false);

  const second = listPublicTasks(tasks, { repository: "acme/app", limit: 1, cursor: first.nextCursor });
  assert.deepEqual(second.tasks.map((task) => task.id), ["STW-1"]);
  assert.equal(listPublicTasks(tasks, { status: "running" }).total, 2);
  assert.throws(() => listPublicTasks(tasks, { limit: 0 }), /limit/i);
  assert.throws(() => listPublicTasks(tasks, { cursor: "broken" }), /cursor/i);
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

test("parses submit and lifecycle commands", () => {
  assert.deepEqual(parseCommand("/steward fix GitHub issue #42"), {
    action: "submit",
    instruction: "fix GitHub issue #42",
  });
  assert.deepEqual(parseCommand("@Steward: investigate the failing test"), {
    action: "submit",
    instruction: "investigate the failing test",
  });
  assert.deepEqual(parseCommand("/steward approve STW-20260723-A1B2C3D4 looks good"), {
    action: "approve",
    taskId: "STW-20260723-A1B2C3D4",
    detail: "looks good",
  });
  assert.deepEqual(parseCommand("/steward steer add a regression test", "STW-20260723-A1B2C3D4"), {
    action: "steer",
    taskId: "STW-20260723-A1B2C3D4",
    detail: "add a regression test",
  });
});

test("parses commands copied with common Markdown wrappers", () => {
  assert.deepEqual(parseCommand("`/steward approve STW-20260803-9AED6CF0`"), {
    action: "approve",
    taskId: "STW-20260803-9AED6CF0",
    detail: "",
  });
  assert.deepEqual(parseCommand("**/steward approve STW-20260803-9AED6CF0**"), {
    action: "approve",
    taskId: "STW-20260803-9AED6CF0",
    detail: "",
  });
});

test("does not treat ordinary chat as a Steward command", () => {
  assert.deepEqual(parseCommand("please ask Steward later"), { action: "ignore" });
});

test("resolves NIP-10 thread roots", () => {
  const eventId = "a".repeat(64);
  const rootId = "b".repeat(64);
  const parentId = "c".repeat(64);
  assert.equal(threadRootForEvent({ id: eventId, tags: [] }), eventId);
  assert.equal(
    threadRootForEvent({
      id: eventId,
      tags: [["e", rootId, "", "root"], ["e", parentId, "", "reply"]],
    }),
    rootId,
  );
  assert.equal(
    threadRootForEvent({ id: eventId, tags: [["e", parentId, "", "reply"]] }),
    parentId,
  );
});

test("parses only valid final control envelopes", () => {
  assert.deepEqual(
    parseControlEnvelope('done\nSTEWARD_CONTROL_JSON: {"status":"completed","summary":"fixed","verification":"tests passed"}'),
    { status: "completed", summary: "fixed", verification: "tests passed" },
  );
  assert.equal(parseControlEnvelope("STEWARD_CONTROL_JSON: not-json"), null);
  assert.equal(parseControlEnvelope('STEWARD_CONTROL_JSON: {"status":"deploying"}'), null);
});

test("preflight prompt makes controller freshness authoritative without sandbox credentials", () => {
  const prompt = initialAgentPrompt({
    id: "STW-20260725-TEST0001",
    actor: "operations",
    source: "automation",
    instruction: "Investigate CI",
    workspace: {
      status: "prepared",
      repositories: [{
        repo: "Example/Repo",
        path: "/workspace/projects/task-worktrees/test/example-repo",
        branch: "steward/test/example-repo",
        remoteRef: "origin/main",
        baseSha: "0123456789abcdef",
      }],
    },
  });

  assert.match(prompt, /authoritative fresh-origin attestation/);
  assert.match(prompt, /git rev-parse HEAD/);
  assert.match(prompt, /Do not independently contact GitHub, request credentials, or repeat the authenticated fetch/);
  assert.match(prompt, /controller performs a separate authenticated freshness check/);
});

test("a complete triage estimate is accepted", () => {
  assert.equal(triageEstimateError(estimate()), "");
  assert.equal(triageEstimateError(estimate({ points: 21 })), "");
  assert.equal(
    triageEstimateError(estimate({
      reproduced: false,
      confidence: "low",
      evidence: { files: [], testsCovering: [], reproSteps: null },
      dependencies: ["migration", "cross-repo:acme/one"],
      blockers: ["the staging database is unreachable"],
    })),
    "",
  );
});

test("rule 1: points outside the Fibonacci anchors are rejected", () => {
  for (const points of [0, 4, 6, 7, 20, 34, "3", 3.5, null]) {
    assert.match(
      triageEstimateError(estimate({ points })),
      /points must be exactly one of 1, 2, 3, 5, 8, 13, 21/,
      `points ${points} must be rejected`,
    );
  }
});

test("rule 2: an unreproduced failure cannot be estimated with high confidence", () => {
  assert.match(
    triageEstimateError(estimate({ reproduced: false, confidence: "high" })),
    /confidence cannot be high when the failure was not reproduced/,
  );
  assert.equal(triageEstimateError(estimate({ reproduced: false, confidence: "medium" })), "");
  assert.equal(triageEstimateError(estimate({ reproduced: true, confidence: "high" })), "");
  assert.match(triageEstimateError(estimate({ reproduced: "yes" })), /reproduced must be a boolean/);
  assert.match(triageEstimateError(estimate({ confidence: "certain" })), /confidence must be high, medium, or low/);
});

test("rule 3: an unknown root cause cannot be sold as cheap work", () => {
  for (const points of [1, 2, 3, 5, 8]) {
    assert.match(
      triageEstimateError(estimate({ rootCause: "unknown", points })),
      /points must be at least 13 when estimate.rootCause is unknown/,
      `unknown root cause at ${points} points must be rejected`,
    );
  }
  assert.equal(triageEstimateError(estimate({ rootCause: "unknown", points: 13 })), "");
  assert.equal(triageEstimateError(estimate({ rootCause: "unknown", points: 21 })), "");
  assert.match(triageEstimateError(estimate({ rootCause: "" })), /rootCause must be a non-empty string/);
});

test("rule 4: the time range must be ordered positive integers", () => {
  assert.match(
    triageEstimateError(estimate({ timeEstimateMinutes: { low: 90, high: 30 } })),
    /low must not exceed/,
  );
  for (const range of [{ low: 0, high: 30 }, { low: -5, high: 30 }, { low: 20, high: 60.5 }, { low: "20", high: 60 }]) {
    assert.match(
      triageEstimateError(estimate({ timeEstimateMinutes: range })),
      /must be positive integers/,
      `${JSON.stringify(range)} must be rejected`,
    );
  }
  assert.match(
    triageEstimateError(estimate({ timeEstimateMinutes: { low: 20 } })),
    /timeEstimateMinutes is missing required field\(s\): high/,
  );
  assert.equal(triageEstimateError(estimate({ timeEstimateMinutes: { low: 45, high: 45 } })), "");
});

test("rule 5: every listed field is required", () => {
  assert.match(triageEstimateError(undefined), /estimate must be an object/);
  assert.match(triageEstimateError([estimate()]), /estimate must be an object/);
  for (const field of Object.keys(estimate())) {
    const incomplete = estimate();
    delete incomplete[field];
    assert.match(
      triageEstimateError(incomplete),
      new RegExp(`estimate is missing required field\\(s\\): ${field}`),
      `a missing ${field} must be rejected`,
    );
  }
  assert.match(
    triageEstimateError(estimate({ evidence: { files: [], testsCovering: [] } })),
    /estimate.evidence is missing required field\(s\): reproSteps/,
  );
  assert.match(triageEstimateError(estimate({ kind: "plan" })), /kind must be "triage"/);
  assert.match(triageEstimateError(estimate({ v: 2 })), /v must be 1/);
  assert.match(triageEstimateError(estimate({ evidence: { files: "src/retry.ts", testsCovering: [], reproSteps: null } })), /files must be an array of strings/);
  assert.match(triageEstimateError(estimate({ dependencies: [] })), /dependencies must list at least one value/);
  assert.match(triageEstimateError(estimate({ dependencies: ["postgres"] })), /dependencies contains an unsupported value/);
});

test("unknown extra keys are ignored instead of burning the run", () => {
  // A single unexpected key used to fail the whole envelope after an ~11-minute
  // agent run. The fields that matter are still validated strictly.
  assert.equal(triageEstimateError({ ...estimate(), autoApprove: true }), "");
  assert.equal(triageEstimateError(estimate({ blastRadius: "cross-service", recommendation: "proceed" })), "");
  assert.equal(
    triageEstimateError(estimate({
      evidence: { files: [], testsCovering: [], reproSteps: null, logs: ["extra"] },
      timeEstimateMinutes: { low: 10, high: 20, likely: 15 },
    })),
    "",
  );
  // Ignoring extras does not soften any rule.
  assert.match(triageEstimateError({ ...estimate({ points: 4 }), extra: 1 }), /points must be exactly one of/);
});

test("the triage contract forbids writes, commits, and pushes", () => {
  const prompt = initialAgentPrompt({
    id: "STW-20260728-TEST0001",
    actor: "incident-hub-poller",
    source: "automation",
    mode: "triage",
    instruction: "Fix the failing retry helper",
    workspace: {
      status: "prepared",
      repositories: [{
        repo: "Example/Repo",
        path: "/workspace/projects/task-worktrees/test/example-repo",
        branch: "steward/test/example-repo",
        remoteRef: "origin/main",
        baseSha: "0123456789abcdef",
      }],
    },
  });

  assert.match(prompt, /TRIAGE ONLY, READ-ONLY/);
  assert.match(prompt, /MUST NOT create, modify, or delete any repository file/);
  assert.match(prompt, /MUST NOT run `git add`, `git commit`, `git checkout`, `git branch`, `git push`, open or merge a pull request, deploy/);
  assert.match(prompt, /git status --porcelain` must be empty/);
  assert.match(prompt, /Do not fix it\. Stop at the estimate\./);
  assert.match(prompt, /1 = single-file constant or config change/);
  assert.match(prompt, /21 = needs an architectural or product decision/);
  assert.match(prompt, /Every estimate pauses for a human decision, including a 21 and including a 1\./);
  assert.match(prompt, /controller runs that check itself afterwards/);
  // The fix-mode permission must not leak into a triage run.
  assert.doesNotMatch(prompt, /edit code, run tests, and commit/);
});

test("the prompt states the point anchors once, from the validator's own list", () => {
  const prompt = initialAgentPrompt({
    id: "STW-20260728-TEST0004",
    actor: "incident-hub-poller",
    source: "automation",
    mode: "triage",
    instruction: "Fix the failing retry helper",
    workspace: { status: "not_selected", reason: "No registered repository was selected." },
  });

  for (const points of TRIAGE_POINTS) {
    const anchors = prompt.match(new RegExp(`^- ${points} = `, "gm")) || [];
    assert.equal(anchors.length, 1, `point ${points} must be anchored exactly once`);
  }
  // The rule set is not restated a second time in the same prompt.
  assert.doesNotMatch(prompt, /points must be exactly one of/);
  assert.match(prompt, /points must be one of the anchors above/);
  // The values the validator enforces are interpolated, not retyped.
  assert.match(prompt, /rootCause "unknown" requires points of 13 or more/);
  assert.match(prompt, /confidence is high, medium, or low/);
  assert.doesNotMatch(prompt, /blastRadius|recommendation/);
});

test("a submission without a mode keeps the unchanged fix contract", () => {
  const task = {
    id: "STW-20260728-TEST0002",
    actor: "operations",
    source: "automation",
    instruction: "Investigate CI",
    workspace: { status: "not_selected", reason: "No registered repository was selected." },
  };

  assert.equal(initialAgentPrompt(task), initialAgentPrompt({ ...task, mode: "fix" }));
  assert.match(initialAgentPrompt(task), /You may read files, diagnose, edit code, run tests, and commit/);
  assert.doesNotMatch(initialAgentPrompt(task), /TRIAGE/);
});

test("approving a triage estimate lifts read-only and restates the pre-push gate", () => {
  const prompt = continuationPrompt(
    { id: "STW-20260728-TEST0003", mode: "triage", triage: { estimate: estimate() } },
    "approve",
    "worth doing",
    "owner",
  );

  assert.match(prompt, /read-only triage restriction is lifted/);
  assert.match(prompt, /Implement the fix for: the retry helper reports the wrong error/);
  assert.match(prompt, /You MUST pause before pushing, opening or merging a pull request/);
  assert.match(prompt, /Stay inside the estimated scope/);
  // A fix-phase approval keeps the original, narrower resume message.
  assert.match(
    continuationPrompt({ id: "STW-20260728-TEST0003", mode: "fix", approval: { action: "push branch" } }, "approve", "", "owner"),
    /Approved action: push branch/,
  );
});

test("the estimate renders for a human rather than as JSON", () => {
  const rendered = formatTriageEstimate(estimate({ points: 1, dependencies: ["migration"], blockers: [] }));

  assert.match(rendered, /Estimate: \*\*1 point\*\* · medium confidence · 30-90 min/);
  assert.match(rendered, /Reproduced: yes/);
  assert.match(rendered, /Blockers: none/);
  assert.match(rendered, /Dependencies: migration/);
  assert.match(formatTriageEstimate(estimate({ points: 13 })), /\*\*13 points\*\*/);
  assert.doesNotMatch(rendered, /[{}]/);
  // The two advisory-only fields were removed from the schema entirely.
  assert.doesNotMatch(rendered, /Blast radius|recommendation/i);
});

test("auth comparison and identifiers are deterministic", () => {
  assert.equal(bearerToken("Bearer abc"), "abc");
  assert.equal(bearerToken("Basic abc"), "");
  assert.equal(timingSafeEqualText("same", "same"), true);
  assert.equal(timingSafeEqualText("same", "different"), false);
  assert.equal(
    newTaskId(new Date("2026-07-23T10:00:00Z"), Buffer.from("01020304", "hex")),
    "STW-20260723-01020304",
  );
});
