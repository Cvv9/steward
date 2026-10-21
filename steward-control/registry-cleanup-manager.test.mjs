import assert from "node:assert/strict";
import test from "node:test";

import { RegistryCleanupManager, parseAllowedRegistryIds } from "./registry-cleanup-manager.mjs";

const registryId = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/example/providers/Microsoft.ContainerRegistry/registries/exampleacr";
const gcpRegistryId = "projects/example-project/locations/asia-south1/repositories/exampleapp";

class MemoryStore {
  constructor() { this.state = { operations: {} }; }
  async load() { return this.state; }
  get(id) { return this.state.operations[id] || null; }
  list() { return Object.values(this.state.operations); }
  async transaction(change) { return change(this.state); }
}

function plan(overrides = {}) {
  const targets = [{ repository: "app", digest: `sha256:${"a".repeat(64)}`, imageSizeBytes: 10, lastUpdatedAt: "2026-01-01T00:00:00.000Z", tags: [], mediaType: "" }];
  return {
    provider: "azure",
    registryId,
    registryName: "exampleacr",
    host: "exampleacr.azurecr.io",
    staleBefore: "2026-07-05T00:00:00.000Z",
    buildCacheStaleBefore: "2026-07-28T12:00:00.000Z",
    planDigest: "b".repeat(64),
    targetCount: 1,
    targetBytes: 10,
    protectedCount: 2,
    manifestCount: 3,
    targets,
    ...overrides,
  };
}

test("allowed registry configuration is exact and closed", () => {
  assert.deepEqual(parseAllowedRegistryIds(JSON.stringify([registryId, gcpRegistryId])), [registryId, gcpRegistryId]);
  assert.throws(() => parseAllowedRegistryIds("[]"), /INVALID/);
  assert.throws(() => parseAllowedRegistryIds(JSON.stringify(["/subscriptions/guess"])), /INVALID/);
});

test("cleanup requires a reviewed digest and emits a verified receipt", async () => {
  const store = new MemoryStore();
  const calls = [];
  const cleaner = {
    plan: async ({ staleBefore }) => {
      calls.push(["plan", staleBefore]);
      return calls.filter(([kind]) => kind === "plan").length >= 3
        ? plan({ staleBefore, planDigest: "e".repeat(64), targetCount: 0, targetBytes: 0, targets: [] })
        : plan({ staleBefore });
    },
    apply: async (value) => {
      calls.push(["apply", value.planDigest]);
      return { deletedCount: 1, deletedBytes: 10 };
    },
  };
  const manager = new RegistryCleanupManager({
    store,
    cleaner,
    allowedRegistryIds: [registryId],
    now: () => Date.parse("2026-08-04T12:00:00.000Z"),
    randomBytes: () => Buffer.alloc(12, 1),
  });
  await manager.initialize();
  const created = await manager.createPlan({ registryId, actor: "owner" });
  assert.equal(created.status, "awaiting_approval");
  assert.equal(created.buildCacheStaleBefore, "2026-07-28T12:00:00.000Z");
  assert.deepEqual(created.repositories, [{ name: "app", targetCount: 1, targetBytes: 10 }]);
  await assert.rejects(
    () => manager.approve({ id: created.id, planDigest: "c".repeat(64), actor: "owner" }),
    (error) => error.statusCode === 409,
  );
  const applying = await manager.approve({ id: created.id, planDigest: created.planDigest, actor: "owner" });
  assert.equal(applying.status, "applying");
  await new Promise((resolve) => setImmediate(resolve));
  const completed = manager.get(created.id);
  assert.equal(completed.status, "completed");
  assert.deepEqual(completed.receipt, {
    deletedCount: 1,
    deletedBytes: 10,
    remainingTargetCount: 0,
    completedAt: "2026-08-04T12:00:00.000Z",
  });
  assert.deepEqual(calls.map(([kind]) => kind), ["plan", "plan", "apply", "plan"]);
});

test("approval fails closed when the exact target set drifts", async () => {
  const store = new MemoryStore();
  let reads = 0;
  const manager = new RegistryCleanupManager({
    store,
    cleaner: {
      plan: async () => plan({ planDigest: reads++ === 0 ? "b".repeat(64) : "d".repeat(64) }),
      apply: async () => assert.fail("drifted plan must not apply"),
    },
    allowedRegistryIds: [registryId],
    now: () => Date.parse("2026-08-04T12:00:00.000Z"),
    randomBytes: () => Buffer.alloc(12, 2),
  });
  await manager.initialize();
  const created = await manager.createPlan({ registryId, actor: "owner" });
  await assert.rejects(
    () => manager.approve({ id: created.id, planDigest: created.planDigest, actor: "owner" }),
    (error) => error.statusCode === 409,
  );
  assert.equal(manager.get(created.id).status, "replan_required");
  assert.equal(manager.get(created.id).failureCode, "CLEANUP_PLAN_DRIFTED");
});

test("cleanup lifecycle posts Buzz notifications without gating on them", async () => {
  const store = new MemoryStore();
  const messages = [];
  const buzz = { sendMessage: async (content) => { messages.push(content); return { id: "a".repeat(64) }; } };
  let planCalls = 0;
  const manager = new RegistryCleanupManager({
    store,
    cleaner: {
      plan: async ({ staleBefore }) => (++planCalls >= 3
        ? plan({ staleBefore, planDigest: "e".repeat(64), targetCount: 0, targetBytes: 0, targets: [] })
        : plan({ staleBefore })),
      apply: async () => ({ deletedCount: 1, deletedBytes: 10 }),
    },
    allowedRegistryIds: [registryId],
    buzz,
    now: () => Date.parse("2026-08-04T12:00:00.000Z"),
    randomBytes: () => Buffer.alloc(12, 3),
  });
  await manager.initialize();
  const created = await manager.createPlan({ registryId, actor: "owner" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(messages.length, 1);
  assert.match(messages[0], /cleanup plan ready: exampleacr/);
  assert.match(messages[0], /Will delete 1 versions/);
  assert.match(messages[0], /approval stays in Incident Hub/);

  await manager.approve({ id: created.id, planDigest: created.planDigest, actor: "owner" });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(manager.get(created.id).status, "completed");
  assert.equal(messages.length, 2);
  assert.match(messages[1], /cleanup completed: exampleacr/);
  assert.match(messages[1], /Deleted 1 versions/);
});

test("cleanup failures announce on Buzz and Buzz outages never fail the flow", async () => {
  const store = new MemoryStore();
  const attempts = [];
  const buzz = { sendMessage: async (content) => { attempts.push(content); throw new Error("relay down"); } };
  const manager = new RegistryCleanupManager({
    store,
    cleaner: {
      plan: async ({ staleBefore }) => plan({ staleBefore }),
      apply: async () => { throw new Error("CLEANUP_AZURE_DELETE_403"); },
    },
    allowedRegistryIds: [registryId],
    buzz,
    logger: { error: () => {} },
    now: () => Date.parse("2026-08-04T12:00:00.000Z"),
    randomBytes: () => Buffer.alloc(12, 4),
  });
  await manager.initialize();
  const created = await manager.createPlan({ registryId, actor: "owner" });
  assert.equal(created.status, "awaiting_approval");
  await manager.approve({ id: created.id, planDigest: created.planDigest, actor: "owner" });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(manager.get(created.id).status, "failed");
  assert.equal(manager.get(created.id).failureCode, "CLEANUP_AZURE_DELETE_403");
  assert.equal(attempts.length, 2);
  assert.match(attempts[1], /cleanup failed: exampleacr/);
  assert.match(attempts[1], /CLEANUP_AZURE_DELETE_403/);
});
