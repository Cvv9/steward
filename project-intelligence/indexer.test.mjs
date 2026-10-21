import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { GitMirrorManager } from "./git.mjs";
import { ProjectIndexer } from "./indexer.mjs";
import { IntelligenceStore } from "./store.mjs";

const run = promisify(execFile);

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-index-"));
  const remote = path.join(root, "remote.git");
  const work = path.join(root, "work");
  await run("git", ["init", "--bare", remote]);
  await run("git", ["init", "-b", "main", work]);
  await run("git", ["-C", work, "config", "user.email", "test@example.com"]);
  await run("git", ["-C", work, "config", "user.name", "Test"]);
  await mkdir(path.join(work, "src"), { recursive: true });
  await mkdir(path.join(work, "docs"), { recursive: true });
  await writeFile(path.join(work, "src", "old.js"), "export function oldFunction() { return 1; }\n");
  await writeFile(path.join(work, "docs", "guide.md"), "# Guide\nSee [code](../src/old.js) and `oldFunction`.\n");
  await run("git", ["-C", work, "add", "."]);
  await run("git", ["-C", work, "commit", "-m", "first"]);
  await run("git", ["-C", work, "remote", "add", "origin", remote]);
  await run("git", ["-C", work, "push", "-u", "origin", "main"]);
  await run("git", ["--git-dir", remote, "symbolic-ref", "HEAD", "refs/heads/main"]);
  const { stdout: first } = await run("git", ["-C", work, "rev-parse", "HEAD"]);
  const store = new IntelligenceStore(path.join(root, "data"));
  await store.load();
  const git = new GitMirrorManager({ root: path.join(root, "mirrors") });
  git.remoteUrl = () => remote;
  git.validateRemote = () => true;
  const indexer = new ProjectIndexer({ store, git, taskRoot: path.join(root, "tasks") });
  return { root, remote, work, store, git, indexer, first: first.trim() };
}

test("incremental generations remove deleted facts and preserve exact historical SHA", async () => {
  const f = await fixture();
  await f.indexer.indexRepository({ repo: "acme/demo", sha: f.first, defaultBranch: "main", reason: "test-first" });
  const firstGeneration = await f.store.loadGeneration("acme/demo", f.first);
  assert.ok(firstGeneration.entities.some((item) => item.name === "oldFunction"));

  await run("git", ["-C", f.work, "rm", "src/old.js"]);
  await mkdir(path.join(f.work, "src"), { recursive: true });
  await writeFile(path.join(f.work, "src", "new.js"), "export function newFunction() { return 2; }\n");
  await run("git", ["-C", f.work, "add", "."]);
  await run("git", ["-C", f.work, "commit", "-m", "replace"]);
  await run("git", ["-C", f.work, "push", "origin", "main"]);
  const { stdout: second } = await run("git", ["-C", f.work, "rev-parse", "HEAD"]);
  const result = await f.indexer.indexRepository({ repo: "acme/demo", sha: second.trim(), beforeSha: f.first, defaultBranch: "main", reason: "test-second" });
  assert.equal(result.mode, "incremental");
  const secondGeneration = await f.store.loadGeneration("acme/demo", second.trim());
  assert.equal(secondGeneration.entities.some((item) => item.name === "oldFunction"), false);
  assert.equal(secondGeneration.entities.some((item) => item.name === "newFunction"), true);
  assert.ok(secondGeneration.drift.some((item) => item.target === "src/old.js"));
  assert.ok((await f.store.loadGeneration("acme/demo", f.first)).entities.some((item) => item.name === "oldFunction"));
});

test("a stale remembered default branch falls back to remote symbolic HEAD", async () => {
  const f = await fixture();
  const head = await f.git.defaultHead("acme/demo", "master");
  assert.equal(head.branch, "main");
  assert.equal(head.sha, f.first);
});

test("committed binary links resolve and asset deletion creates drift in the next exact generation", async () => {
  const f = await fixture();
  await writeFile(path.join(f.work, "docs", "original.docx"), Buffer.from([0, 1, 2, 3]));
  await writeFile(path.join(f.work, "docs", "guide.md"), "# Guide\n[original](./original.docx) [directory](../src/)\n");
  await run("git", ["-C", f.work, "add", "."]);
  await run("git", ["-C", f.work, "commit", "-m", "link original"]);
  await run("git", ["-C", f.work, "push", "origin", "main"]);
  const {stdout: first} = await run("git", ["-C", f.work, "rev-parse", "HEAD"]);
  await f.indexer.indexRepository({repo:"acme/demo",sha:first.trim()});
  const original = await f.store.loadGeneration("acme/demo", first.trim());
  assert.equal(original.drift.some(item => item.kind === "broken-document-link"), false);
  assert.equal(original.files["docs/original.docx"], undefined);
  await run("git", ["-C", f.work, "rm", "docs/original.docx"]);
  await run("git", ["-C", f.work, "commit", "-m", "remove original"]);
  await run("git", ["-C", f.work, "push", "origin", "main"]);
  const {stdout: second} = await run("git", ["-C", f.work, "rev-parse", "HEAD"]);
  const indexed = await f.indexer.indexRepository({repo:"acme/demo",sha:second.trim()});
  assert.equal(indexed.mode,"incremental");
  const deleted = await f.store.loadGeneration("acme/demo", second.trim());
  assert.deepEqual(deleted.drift.filter(item => item.kind === "broken-document-link").map(item=>item.target), ["docs/original.docx"]);
  assert.equal((await f.store.loadGeneration("acme/demo",first.trim())).drift.some(item=>item.kind === "broken-document-link"), false);
});
