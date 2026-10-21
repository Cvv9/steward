import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { ProjectIndexer } from "./indexer.mjs";

test("workspace overlay trusts only the validated exact task worktree", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-workspace-"));
  const workspace = path.join(root, "task-1", "acme-demo");
  await mkdir(workspace, { recursive: true });
  await writeFile(path.join(workspace, "README.md"), "# Demo\n[original](./assets/original.docx) [directory](./assets/)\n", "utf8");
  await mkdir(path.join(workspace,"assets"));
  await writeFile(path.join(workspace,"assets","original.docx"),Buffer.from([0,1,2,3]));
  const calls = [];
  const indexer = new ProjectIndexer({
    store: {},
    taskRoot: root,
    git: {
      async git(args) {
        calls.push(args);
        return { stdout: "" };
      },
    },
  });
  try {
    const overlay = await indexer.indexWorkspace({ repo: "acme/demo", baseSha: "a".repeat(40), workspacePath: workspace });
    assert.equal(calls.length, 2);
    for (const args of calls) {
      assert.deepEqual(args.slice(0, 4), ["-c", `safe.directory=${workspace}`, "-C", workspace]);
      assert.ok(!args.includes("safe.directory=*"));
    }
    assert.equal(overlay.counts.files, 1);
    assert.equal(overlay.drift.some(item=>item.kind === "broken-document-link"),false);
    assert.ok(!Object.hasOwn(overlay, "files"));
    assert.ok(!Object.hasOwn(overlay, "entities"));
    assert.ok(!Object.hasOwn(overlay, "edges"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
