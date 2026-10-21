import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { INDEX_VERSION } from "./parser.mjs";
import { IntelligenceService, ISOLATION_EVALUATION_VERSION } from "./service.mjs";
import { createIntelligenceServer } from "./server.mjs";
import { IntelligenceStore } from "./store.mjs";

function cachedIsolationFixture(isolationSafe, isolationVersion, validScope) {
  const repo = "org/suite";
  const sha = "c".repeat(40);
  const state = {
    indexedSha: sha, remoteSha: sha, indexVersion: INDEX_VERSION,
    lastEvaluationSha: sha, lastEvaluationIndexVersion: INDEX_VERSION,
    isolationSafe,
    ...(isolationVersion === undefined ? {} : { isolationEvaluation: { sha, indexVersion: INDEX_VERSION, version: isolationVersion, isolationSafe } }),
  };
  const service = new IntelligenceService({
    store: {
      state: { sources: {} }, repository: () => state,
      setRepository: async (_repo, patch) => Object.assign(state, patch),
      loadGeneration: async () => ({ sha, generation: 1, files: {}, drift: [] }),
    },
    indexer: {}, git: {},
    catalog: validScope ? [{ projectId: "SUITE", projectName: "Suite", repo }] : [
      { projectId: "suite-one", projectName: "First", repo },
      { projectId: "suite_one", projectName: "Second", repo: "org/other" },
    ],
  });
  let retrievals = 0;
  const retrieve = service.retrieve.bind(service);
  service.retrieve = async (...args) => { retrievals += 1; return retrieve(...args); };
  return { service, state, repo, sha, retrievals: () => retrievals };
}

test("legacy isolation failures are reevaluated at the same indexed SHA", async () => {
  const fixture = cachedIsolationFixture(false, undefined, true);
  const evaluation = await fixture.service.evaluateCommit(fixture.repo, fixture.sha);
  assert.equal(evaluation.isolationSafe, true);
  assert.equal(evaluation.ready, true);
  assert.equal(fixture.retrievals(), 1);
  assert.equal(fixture.state.isolationEvaluation.version, ISOLATION_EVALUATION_VERSION);
});

test("legacy isolation successes cannot bypass the current isolation rules", async () => {
  const fixture = cachedIsolationFixture(true, undefined, false);
  const evaluation = await fixture.service.evaluateCommit(fixture.repo, fixture.sha);
  assert.equal(evaluation.isolationSafe, false);
  assert.equal(evaluation.ready, false);
  assert.equal(fixture.retrievals(), 1);
  assert.equal(fixture.state.isolationEvaluation.version, ISOLATION_EVALUATION_VERSION);
});

test("current-version isolation results reuse the cache at the same SHA and parser version", async () => {
  for (const isolationSafe of [false, true]) {
    const fixture = cachedIsolationFixture(isolationSafe, ISOLATION_EVALUATION_VERSION, !isolationSafe);
    const evaluation = await fixture.service.evaluateCommit(fixture.repo, fixture.sha);
    assert.equal(evaluation.isolationSafe, isolationSafe);
    assert.equal(fixture.retrievals(), 0);
  }
});

test("skipping isolation does not turn an unevaluated result into a current-version cache entry", async () => {
  const fixture = cachedIsolationFixture(false, undefined, true);
  const skipped = await fixture.service.evaluateCommit(fixture.repo, fixture.sha, { checkIsolation: false });
  assert.equal(skipped.ready, false);
  assert.equal(fixture.state.isolationEvaluation, null);
  assert.equal(fixture.retrievals(), 0);
  const checked = await fixture.service.evaluateCommit(fixture.repo, fixture.sha);
  assert.equal(checked.ready, true);
  assert.equal(fixture.retrievals(), 1);
});

test("legacy flat status writes cannot poison the versioned isolation result after rollback", async () => {
  const fixture = cachedIsolationFixture(true, ISOLATION_EVALUATION_VERSION, true);
  Object.assign(fixture.state, { lastEvaluationSha: fixture.sha, lastEvaluationIndexVersion: INDEX_VERSION, isolationSafe: false });
  const evaluation = await fixture.service.evaluateCommit(fixture.repo, fixture.sha);
  assert.equal(evaluation.ready, true);
  assert.equal(evaluation.isolationSafe, true);
  assert.equal(fixture.retrievals(), 0);
});

test("a legacy writer evaluating a newer SHA cannot inherit an older nested result's version", async () => {
  const fixture = cachedIsolationFixture(false, ISOLATION_EVALUATION_VERSION, true);
  const nextSha = "d".repeat(40);
  Object.assign(fixture.state, { indexedSha: nextSha, remoteSha: nextSha, lastEvaluationSha: nextSha, lastEvaluationIndexVersion: INDEX_VERSION, isolationSafe: false });
  const evaluation = await fixture.service.evaluateCommit(fixture.repo, nextSha);
  assert.equal(evaluation.ready, true);
  assert.equal(evaluation.isolationSafe, true);
  assert.equal(fixture.retrievals(), 1);
  assert.equal(fixture.state.isolationEvaluation.sha, nextSha);
});

test("exact commit evaluation checks isolation through canonical ID scoped retrieval despite display-name collisions", async () => {
  const repo = "acme/steward";
  const sha = "a".repeat(40);
  const state = { indexedSha: sha, remoteSha: sha, indexVersion: INDEX_VERSION };
  const generation = {
    sha, generation: 1, drift: [],
    files: { "README.md": { path: "README.md", hash: "hash", document: { content: "Acme Suite architecture deployment", headings: [] } } },
  };
  const loads = [];
  const service = new IntelligenceService({
    store: {
      state: { sources: { "company-library": { sourceId: "company-library", snapshotId: "snapshot", status: "current", expiresAt: "2099-01-01T00:00:00Z" } } },
      repository: () => state,
      setRepository: async (_repo, patch) => Object.assign(state, patch),
      loadGeneration: async (requestedRepo) => { loads.push(requestedRepo); return generation; },
      loadSourceSnapshot: async () => ({ sourceId: "company-library", snapshotId: "snapshot", documents: [
        { id: "ambiguous-doc", title: "acme-suite architecture deployment", content: "acme-suite architecture deployment", attributes: {} },
        { id: "unique-doc", title: "steward architecture deployment", content: "steward architecture deployment", attributes: {} },
      ], facts: [
        { id: "ambiguous-fact", type: "deployment", name: "acme-suite architecture deployment", attributes: {} },
        { id: "unique-fact", type: "deployment", name: "steward architecture deployment", attributes: {} },
      ] }),
    },
    indexer: {}, git: {},
    catalog: [
      { projectId: "incident-hub-acme-acme-suite", projectName: "acme-suite", repo: "acme/example-suite" },
      { projectId: "ACME-SUITE", projectName: "Acme Suite", repo },
    ],
  });
  const evaluation = await service.evaluateCommit(repo, sha);
  assert.equal(evaluation.isolationSafe, true);
  assert.equal(evaluation.ready, true);
  assert.equal(state.isolationSafe, true);
  assert.ok(loads.length >= 2, "evaluation must actually retrieve indexed evidence before loading drift");
  assert.ok(loads.every(requestedRepo => requestedRepo === repo), "no other project's index may be read");
  const retrieved = await service.retrieve("ACME-SUITE architecture deployment", { projects: ["ACME-SUITE"], repositories: [repo], sourceIds: ["*"] });
  const sourceIds = retrieved.results.filter(result => result.sourceId).map(result => result.document?.id || result.fact?.id).sort();
  assert.deepEqual(sourceIds, ["unique-doc", "unique-fact"], "shared aliases cannot create authoritative project ownership during isolation retrieval");
});

test("authenticated retrieval and release verification preserve canonical scope with a colliding project name", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-isolation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = "acme/steward";
  const sha = "b".repeat(40);
  const catalog = [
    { projectId: "incident-hub-acme-acme-suite", projectName: "acme-suite", repo: "acme/example-suite" },
    { projectId: "ACME-SUITE", projectName: "Acme Suite", repo },
  ];
  const store = new IntelligenceStore(root);
  await store.load();
  await store.publish(repo, {
    sha, generation: 1, indexVersion: INDEX_VERSION, indexedAt: new Date().toISOString(), drift: [],
    files: { "README.md": { path: "README.md", hash: "hash", document: { content: "Acme Suite architecture deployment", headings: [] } } },
  });
  await store.setRepository(repo, { remoteSha: sha });
  const service = new IntelligenceService({ store, indexer: {}, git: {}, catalog });
  const { server } = await createIntelligenceServer({
    env: { PROJECT_INTELLIGENCE_DATA_DIR: root, PROJECT_INTELLIGENCE_CONNECTORS_ENABLED: "false" },
    catalog, store, service, indexer: {},
    credentials: [
      { name: "reader", token: "test-read-token", scopes: ["read"], repositories: [repo], sources: ["*"] },
      { name: "incident-hub-reader", token: "test-incident-hub-token", scopes: ["read"], repositories: ["acme/example-suite"], sources: ["*"] },
    ],
  });
  t.after(async () => { service.stop(); await new Promise(resolve => server.close(resolve)); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const post = (endpoint, body) => fetch(`http://127.0.0.1:${server.address().port}${endpoint}`, {
    method: "POST", headers: { authorization: "Bearer test-read-token", "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const retrieval = await post("/v1/retrieve", { query: "ACME-SUITE architecture deployment", projects: ["ACME-SUITE"], repositories: [repo] });
  assert.equal(retrieval.status, 200);
  const retrieved = await retrieval.json();
  assert.equal(retrieved.scope.ambiguous, false);
  assert.deepEqual(retrieved.scope.projects.map(project => project.id), ["ACME-SUITE"]);
  assert.ok(retrieved.results.length > 0);
  assert.ok(retrieved.results.every(result => result.projectId === "ACME-SUITE" && result.repo === repo));
  const denied = await fetch(`http://127.0.0.1:${server.address().port}/v1/retrieve`, {
    method: "POST", headers: { authorization: "Bearer test-incident-hub-token", "content-type": "application/json" },
    body: JSON.stringify({ query: "ACME-SUITE architecture deployment", projects: ["ACME-SUITE"], sourceIds: ["*"] }),
  });
  assert.equal(denied.status, 404, "visibility of a colliding display name cannot authorize the canonical project ID");
  const verification = await post("/v1/verify-commit", { repository: repo, commitSha: sha });
  assert.equal(verification.status, 200);
  const verified = await verification.json();
  assert.equal(verified.ready, true);
  assert.equal(verified.isolationSafe, true);
  assert.deepEqual(verified.blockingDrift, []);
});
