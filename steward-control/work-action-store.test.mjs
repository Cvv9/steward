import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { WorkActionStore } from "./work-action-store.mjs";

test("WorkActionStore atomically persists and reloads receipts", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "work-actions-"));
  const file = path.join(dir, "receipts.json");
  const store = new WorkActionStore(file);
  await store.load();
  assert.equal(store.get("a"), null);

  await store.transaction((state) => {
    state.receipts.a = { actionId: "a", status: "requested" };
  });
  assert.equal(store.get("a").status, "requested");
  assert.equal((await readFile(file, "utf8")).includes('"schemaVersion": 1'), true);

  const reloaded = new WorkActionStore(file);
  await reloaded.load();
  assert.deepEqual(reloaded.get("a"), { actionId: "a", status: "requested" });
});
