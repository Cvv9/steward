import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { TaskStore } from "./store.mjs";

test("TaskStore grants its configured read group access to existing and newly persisted authority state", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "steward-shared-store-"));
  const filePath = path.join(directory, "tasks.json");
  const ownership = [];
  const permissions = [];
  await writeFile(filePath, '{"tasks":{}}\n');

  try {
    const store = new TaskStore(filePath, {
      sharedReadGid: 10000,
      chownFile: async (target, uid, gid) => ownership.push({ target, uid, gid }),
      chmodFile: async (target, mode) => permissions.push({ target, mode }),
    });
    await store.load();
    await store.transaction((state) => {
      state.tasks["STW-SHARED"] = { id: "STW-SHARED", createdAt: "2026-08-30T00:00:00.000Z" };
    });

    assert.equal(ownership.length, 2);
    assert.deepEqual(ownership.map(({ gid }) => gid), [10000, 10000]);
    assert.deepEqual(permissions.map(({ mode }) => mode), [0o640, 0o640]);
    assert.equal(ownership[0].target, filePath);
    assert.match(ownership[1].target, /tasks\.json\.\d+\.tmp$/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
