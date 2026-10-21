import assert from "node:assert/strict";
import test from "node:test";

import { WorkActionService } from "./work-actions.mjs";

const VERSION = "a".repeat(64);
const ACTION_ID = "buzz:action:12345678";

class MemoryStore {
  constructor(receipts = {}) { this.state = { receipts: { ...receipts } }; }
  get(id) { return this.state.receipts[id] || null; }
  list() { return Object.values(this.state.receipts); }
  async transaction(change) { return change(this.state); }
}

function item(status = "awaiting_approval") {
  const phase = status === "awaiting_approval" ? "awaiting_approval" : status === "running" ? "executing" : status === null ? "triage" : "reviewing";
  return {
    key: "ticket:acme/app#7",
    projectionVersion: VERSION,
    canonical: { repo: "acme/app", number: 7, url: "https://github.com/acme/app/issues/7", state: "open", labels: ["project:alpha", "loop:triage"] },
    execution: {
      implementationTask: status === null ? null : { id: "STW-7", status },
      qaTask: null,
    },
    derived: {
      phase,
      drift: [],
      freshness: {
        github: { available: true, stale: false },
        steward: { available: true, stale: false },
      },
    },
  };
}

function request(overrides = {}) {
  return {
    actionId: ACTION_ID,
    action: "cancel",
    workItemKey: "ticket:acme/app#7",
    taskId: "STW-7",
    expectedProjectionVersion: VERSION,
    reason: "Stop the obsolete work",
    source: { kind: "api" },
    ...overrides,
  };
}

function fixture({ projected = item(), receipts = {} } = {}) {
  const calls = [];
  const manager = {
    async submit(input) { calls.push(["submit", input]); return { id: "STW-NEW", status: "awaiting_approval" }; },
    async applyAction(...args) { calls.push(["action", ...args]); return { id: args[1], status: args[0] === "cancel" ? "cancelled" : "queued" }; },
  };
  const projection = { async get() { return projected; } };
  const store = new MemoryStore(receipts);
  const verified = [];
  const service = new WorkActionService({
    manager,
    projection,
    store,
    verifyBuzzSource: async (eventId) => verified.push(eventId),
    now: () => "2026-08-30T10:00:00.000Z",
  });
  return { service, calls, store, verified };
}

test("structured action applies once and identical replay returns its receipt", async () => {
  const f = fixture();
  const credential = { identity: "credential:control-api", canApprove: false };
  const first = await f.service.apply(request(), credential);
  const replay = await f.service.apply(request(), credential);

  assert.equal(first.status, "applied");
  assert.equal(first.afterStatus, "cancelled");
  assert.deepEqual(replay, first);
  assert.deepEqual(f.service.getReceipt(request().actionId), first);
  assert.equal(f.calls.length, 1);
});

test("stale projection and task mismatch fail before any authority mutation", async () => {
  const f = fixture();
  await assert.rejects(f.service.apply(request({ expectedProjectionVersion: "b".repeat(64) }), { identity: "x" }), (error) => error.code === "stale_projection" && error.statusCode === 409);
  await assert.rejects(f.service.apply(request({ actionId: "api:mismatch:12345678", taskId: "STW-OTHER" }), { identity: "x" }), /not linked/i);
  assert.deepEqual(f.calls, []);
  assert.equal(Object.keys(f.store.state.receipts).length, 0);
});

test("one action id cannot be replayed with different content", async () => {
  const f = fixture();
  await f.service.apply(request(), { identity: "x" });
  await assert.rejects(f.service.apply(request({ reason: "A different reason" }), { identity: "x" }), (error) => error.code === "idempotency_conflict" && error.statusCode === 409);
  assert.equal(f.calls.length, 1);
});

test("concurrent requests cannot reuse an in-flight action id for different content", async () => {
  const f = fixture();
  const first = f.service.apply(request(), { identity: "x" });

  await assert.rejects(
    f.service.apply(request({ reason: "A concurrent but different request" }), { identity: "x" }),
    (error) => error.code === "idempotency_conflict" && error.statusCode === 409,
  );
  await first;
  assert.equal(f.calls.length, 1);
});

test("approval and steering require approval authority", async () => {
  const f = fixture();
  for (const action of ["approve", "steer"]) {
    await assert.rejects(f.service.apply(request({ actionId: `api:${action}:12345678`, action, instruction: action === "steer" ? "Focus on the regression" : undefined }), { identity: "submit", canApprove: false }), /approval credential/i);
  }
  assert.deepEqual(f.calls, []);
});

test("submit is tied to the canonical repository and a stable idempotency key", async () => {
  const f = fixture({ projected: item(null) });
  const receipt = await f.service.apply(request({ actionId: "api:submit:12345678", action: "submit", taskId: undefined, instruction: "Fix the linked issue safely" }), { identity: "credential:control-api" });
  assert.equal(receipt.taskId, "STW-NEW");
  assert.equal(f.calls[0][0], "submit");
  assert.deepEqual(f.calls[0][1].repositories, ["acme/app"]);
  assert.equal(f.calls[0][1].idempotencyKey, "work-action:api:submit:12345678");
});

test("server-side eligibility rejects closed, drifted, stale, and duplicate submissions", async () => {
  const closed = item(null);
  closed.canonical.state = "closed";
  closed.derived.phase = "closed";
  await assert.rejects(fixture({ projected: closed }).service.apply(request({ actionId: "api:closed:12345678", action: "submit", taskId: undefined, instruction: "Do closed work" }), { identity: "x" }), (error) => error.code === "work_item_ineligible");

  const stale = item(null);
  stale.derived.phase = "drifted";
  stale.derived.freshness.github = { available: false, stale: true };
  await assert.rejects(fixture({ projected: stale }).service.apply(request({ actionId: "api:stale:12345678", action: "submit", taskId: undefined, instruction: "Do stale work" }), { identity: "x" }), (error) => error.code === "source_not_fresh");

  await assert.rejects(fixture({ projected: item("running") }).service.apply(request({ actionId: "api:active:12345678", action: "submit", taskId: undefined, instruction: "Duplicate active work" }), { identity: "x" }), (error) => error.code === "work_item_ineligible");

  const unlabeled = item(null);
  unlabeled.canonical.labels = ["project:alpha"];
  await assert.rejects(fixture({ projected: unlabeled }).service.apply(request({ actionId: "api:unlabelled:12345678", action: "submit", taskId: undefined, instruction: "Unlabelled work" }), { identity: "x" }), (error) => error.code === "work_item_ineligible");

  const original = request({ actionId: "api:first:12345678", action: "submit", taskId: undefined, instruction: "Start this work" });
  const seeded = fixture({ projected: item(null) });
  await seeded.service.apply(original, { identity: "x" });
  await assert.rejects(seeded.service.apply(request({ actionId: "api:second:12345678", action: "submit", taskId: undefined, instruction: "Start this work again" }), { identity: "x" }), (error) => error.code === "work_already_submitted");
});

test("Buzz-origin actions require verified source events", async () => {
  const f = fixture();
  const eventId = "e".repeat(64);
  f.service.verifyBuzzSource = async (id, expected) => {
    f.verified.push({ id, expected });
    return { actor: "allowed-buzz-signer", rootEventId: "f".repeat(64) };
  };
  await f.service.apply(request({ actionId: "buzz:cancel:12345678", source: { kind: "buzz", eventId } }), { identity: "credential:control-api" });
  assert.equal(f.verified[0].id, eventId);
  assert.equal(f.verified[0].expected.action, "cancel");
  assert.equal(f.store.get("buzz:cancel:12345678").actor, "allowed-buzz-signer");
  assert.equal(f.store.get("buzz:cancel:12345678").buzzRootEventId, "f".repeat(64));
});

test("requested receipts recover only when authority state proves the transition", async () => {
  const original = request();
  const seed = fixture();
  const digest = seed.service.digestRequest(original);
  const receipt = { actionId: ACTION_ID, digest, status: "requested", request: original, actor: "x", requestedAt: "2026-08-30T09:00:00.000Z", beforeStatus: "running" };
  const recovered = fixture({ projected: item("cancelled"), receipts: { [ACTION_ID]: receipt } });

  const result = await recovered.service.apply(original, { identity: "x" });
  assert.equal(result.status, "applied");
  assert.equal(result.recovered, true);
  assert.deepEqual(recovered.calls, []);

  const uncertainRequest = request({ actionId: "api:steer:12345678", action: "steer", instruction: "Try another path" });
  const uncertainDigest = recovered.service.digestRequest(uncertainRequest);
  const uncertain = fixture({ receipts: { [uncertainRequest.actionId]: { actionId: uncertainRequest.actionId, digest: uncertainDigest, status: "requested", request: uncertainRequest } } });
  await assert.rejects(uncertain.service.apply(uncertainRequest, { identity: "approval", canApprove: true }), (error) => error.code === "action_in_doubt" && error.statusCode === 409);
  assert.deepEqual(uncertain.calls, []);
});
