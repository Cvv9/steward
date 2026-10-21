import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { IntelligenceService, MAX_QUERY_GENERATION_BYTES } from "./service.mjs";
import { IntelligenceStore } from "./store.mjs";

const catalog = [
  { projectId: "ALPHA", projectIds: ["ALPHA"], projectName: "Alpha", projectNames: ["Alpha"], repo: "org/alpha-api" },
  { projectId: "ALPHA", projectIds: ["ALPHA"], projectName: "Alpha", projectNames: ["Alpha"], repo: "org/alpha-web" },
  { projectId: "BETA", projectIds: ["BETA"], projectName: "Beta", projectNames: ["Beta"], repo: "org/beta-api" },
  { projectId: "HUGE", projectIds: ["HUGE"], projectName: "Huge", projectNames: ["Huge"], repo: "org/huge-monorepo" },
];

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-mem-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new IntelligenceStore(root);
  await store.load();
  const loads = [];
  const original = store.loadGeneration.bind(store);
  store.loadGeneration = (repo, sha, options) => { loads.push(repo); return original(repo, sha, options); };
  for (const entry of catalog) {
    const generation = { sha: "a".repeat(40), generation: 1, indexVersion: 1, files: { "README.md": { path: "README.md", hash: "h", document: { content: `${entry.repo} deployment notes`, headings: [] } } } };
    await mkdir(path.dirname(store.generationFile(entry.repo, generation.sha)), { recursive: true });
    await writeFile(store.generationFile(entry.repo, generation.sha), JSON.stringify(generation));
    if (entry.repo === "org/huge-monorepo") await writeFile(store.generationFile(entry.repo, generation.sha), JSON.stringify({ ...generation, padding: "x".repeat(2_000_000) }));
    store.state.repositories[entry.repo] = { indexedSha: generation.sha, status: "current" };
  }
  loads.length = 0;
  return { store, loads, service: new IntelligenceService({ store, indexer: {}, git: {}, catalog }) };
}

test("project-scoped retrieve parses only that project's repositories, never every index", async (t) => {
  const { service, loads } = await fixture(t);
  await service.retrieve("deployment notes", { projects: ["ALPHA"], repositories: ["*"] });
  assert.deepEqual(loads.sort(), ["org/alpha-api", "org/alpha-web"]);
  loads.length = 0;
  await service.retrieve("deployment notes", { projects: ["BETA"], repositories: ["*"] });
  assert.deepEqual(loads, ["org/beta-api"]);
});

test("oversized generations are skipped and reported instead of parsed", async (t) => {
  const { store, service } = await fixture(t);
  await assert.rejects(store.loadGeneration("org/huge-monorepo", "a".repeat(40), { maxBytes: 1_000_000 }), { code: "GENERATION_TOO_LARGE" });
  const unscoped = await service.retrieve("deployment notes", { repositories: ["*"] });
  assert.ok(unscoped.results.length >= 1);
  const scoped = await service.retrieve("deployment notes", { projects: ["HUGE"], repositories: ["*"] });
  assert.equal(scoped.skippedRepositories, undefined, "default cap is far above this fixture size");
  const capped = new IntelligenceService({ store, indexer: {}, git: {}, catalog, maxQueryGenerationBytes: 1_000_000 });
  const skipped = await capped.retrieve("deployment notes", { projects: ["HUGE"], repositories: ["*"] });
  assert.deepEqual(skipped.skippedRepositories, [{ repo: "org/huge-monorepo", reason: "index-too-large" }]);
});

test("default cap admits the largest current index (buzz, 143 MB)", () => {
  assert.ok(MAX_QUERY_GENERATION_BYTES >= 143_194_417);
});

test("concurrent retrieves never overlap, so two large parses cannot coexist", async (t) => {
  const { store, service } = await fixture(t);
  let active = 0; let peak = 0;
  const original = store.loadGeneration.bind(store);
  store.loadGeneration = async (...args) => { active += 1; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 5)); try { return await original(...args); } finally { active -= 1; } };
  await Promise.all([1, 2, 3].map(() => service.retrieve("deployment notes", { repositories: ["*"] })));
  assert.equal(peak, 1);
});
