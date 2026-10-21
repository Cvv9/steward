import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { IntelligenceService } from "./service.mjs";
import { IntelligenceStore } from "./store.mjs";
import { normalizeSnapshot, searchSnapshot, sourceFreshness } from "./sources.mjs";

test("normalizes source snapshots with provenance, checksum, expiry, and searchable facts", () => {
  const snapshot = normalizeSnapshot("runtime-aws-business", {
    kind: "runtime", environment: "production", producer: "collector", capturedAt: "2026-08-01T00:00:00.000Z", ttlSeconds: 600,
    facts: [{ id: "container-bookstack", type: "container", name: "BookStack", attributes: { image: "bookstack:stable", health: "healthy" }, relationships: [{ type: "runs-on", target: "aws-business" }] }],
    documents: [{ id: "architecture", title: "Architecture", content: "BookStack runs on the business node.", updatedAt: "2026-08-01T00:00:00.000Z" }],
  }, { now: new Date("2026-08-01T00:00:00.000Z") });
  assert.match(snapshot.checksum, /^[a-f0-9]{64}$/);
  assert.equal(snapshot.expiresAt, "2026-08-01T00:10:00.000Z");
  assert.equal(searchSnapshot(snapshot, "BookStack business").length, 2);
  assert.equal(searchSnapshot(snapshot, "where is unrelated").length, 0);
  assert.equal(sourceFreshness({ snapshotId: snapshot.snapshotId, expiresAt: snapshot.expiresAt }, new Date("2026-08-01T00:05:00.000Z")).fresh, true);
  assert.equal(sourceFreshness({ snapshotId: snapshot.snapshotId, expiresAt: snapshot.expiresAt }, new Date("2026-08-01T00:11:00.000Z")).status, "stale");
});

test("rejects secret-shaped fields anywhere in submitted evidence", () => {
  assert.throws(() => normalizeSnapshot("bad-source", { facts: [{ id: "x", attributes: { password: "must-not-store" } }] }), /forbidden sensitive field/);
  assert.throws(() => normalizeSnapshot("bad-source", { metadata: { environment: { SAFE: "still forbidden because raw env maps are not evidence" } } }), /forbidden sensitive field/);
});

test("rejects future-dated and overlong source freshness claims", () => {
  const now = new Date("2026-08-01T00:00:00.000Z");
  assert.throws(() => normalizeSnapshot("runtime-test", { capturedAt: "2026-08-01T00:06:00.000Z" }, { now }), /future/);
  assert.throws(() => normalizeSnapshot("runtime-test", { capturedAt: now.toISOString(), expiresAt: "2026-09-15T00:00:00.000Z" }, { now }), /retention/);
});

test("persists independently fresh source snapshots and searches them through the service", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-intelligence-sources-"));
  try {
    const store = new IntelligenceStore(root);
    const service = new IntelligenceService({ store, indexer: {}, git: {}, catalog: [] });
    await service.initialize();
    await service.ingestSource("bookstack", { kind: "documentation", environment: "production", producer: "test", ttlSeconds: 3600, facts: [{ id: "exampleapi", type: "book", name: "Example API Architecture" }] });
    assert.equal(service.listSources()[0].sourceId, "bookstack");
    assert.equal((await service.searchSources("Example API")).results[0].fact.name, "Example API Architecture");
    assert.ok(await store.loadSourceSnapshot("bookstack"));
    service.stop();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("an incomplete refresh does not replace an unexpired complete snapshot", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-intelligence-source-refresh-"));
  try {
    const store = new IntelligenceStore(root);
    const service = new IntelligenceService({ store, indexer: {}, git: {}, catalog: [] });
    await service.initialize();
    const complete = await service.ingestSource("github-operations", { ttlSeconds: 3600, facts: [{ id: "complete", type: "repository", name: "Complete evidence" }] });
    const attempted = await service.ingestSource("github-operations", { ttlSeconds: 3600, complete: false, facts: [{ id: "partial", type: "repository", name: "Partial evidence" }] });
    assert.equal(attempted.snapshotId, complete.snapshotId);
    assert.equal(attempted.fresh, true);
    assert.equal(attempted.lastAttemptStatus, "incomplete");
    assert.notEqual(attempted.lastAttemptSnapshotId, complete.snapshotId);
    assert.equal((await service.searchSources("Complete evidence")).results.length, 1);
    assert.equal((await service.searchSources("Partial")).results.length, 0);
    service.stop();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("builds a cross-source architecture graph with project, repository, documentation, runtime, and cloud provenance", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-intelligence-architecture-"));
  try {
    const store = new IntelligenceStore(root);
    const catalog = [{ projectId: "demo", projectIds: ["demo"], projectName: "Demo", projectNames: ["Demo"], repo: "acme/demo", label: "app" }];
    const service = new IntelligenceService({ store, indexer: {}, git: {}, catalog });
    await service.initialize();
    await service.ingestSource("github-operations", { environment: "all", facts: [{ id: "repo", type: "github-repository", name: "acme/demo" }] });
    await service.ingestSource("bookstack", { environment: "production", facts: [{ id: "book", type: "knowledge-book", name: "Demo" }] });
    await service.ingestSource("aws-cloud", { environment: "production", facts: [{ id: "host", type: "aws-lightsail-instance", name: "demo-host" }] });
    await service.ingestSource("runtime-demo", { environment: "production", sourceUrl: "aws://lightsail/demo-host", facts: [{ id: "node", type: "runtime-node", name: "demo-runtime" }] });
    await service.ingestSource("system-maps", { environment: "all", facts: [{ id: "map-demo", type: "curated-system-map", name: "Demo", attributes: { projectId: "demo" } }] });
    const graph = await service.architecture({ environment: "production", limit: 100 });
    assert.ok(graph.edges.some((edge) => edge.type === "owns-repository"));
    assert.ok(graph.edges.some((edge) => edge.type === "implemented-by"));
    assert.ok(graph.edges.some((edge) => edge.type === "documented-by"));
    assert.ok(graph.edges.some((edge) => edge.type === "runs-on-cloud-resource"));
    assert.ok(graph.edges.some((edge) => edge.type === "explained-by"));
    assert.ok(graph.nodes.some((node) => node.provenance?.sourceId === "aws-cloud"));
    service.stop();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("explicit repositories recover canonical scope from a stale caller-side project alias", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-intelligence-alias-"));
  try {
    const store = new IntelligenceStore(root);
    const service = new IntelligenceService({
      store,
      indexer: {},
      git: {},
      catalog: [{ repo: "acme/demo", projectId: "canonical", projectIds: ["canonical"], projectName: "Canonical", projectNames: ["Canonical"] }],
    });
    await service.initialize();
    await service.ingestSource("bookstack", { ttlSeconds: 3600, facts: [{ id: "canonical", type: "book", name: "Canonical deployment" }] });
    const result = await service.retrieve("Canonical deployment", { projects: ["legacy-canonical"], repositories: ["acme/demo"], sourceIds: ["*"], limit: 5 });
    assert.equal(result.scope.ambiguous, false);
    assert.deepEqual(result.scope.projects, [{ id: "canonical", name: "Canonical" }]);
    assert.ok(result.sourceFreshness.length > 0);
    service.stop();
  } finally { await rm(root, { recursive: true, force: true }); }
});


test("failed first collection retains source identity for overview and readiness", () => {
  const failed = { sourceId: "bookstack", status: "failed", error: "upstream unavailable" };
  const service = new IntelligenceService({ store: { state: { sources: { bookstack: failed, runtime: { sourceId: "runtime" } } } }, indexer: {}, git: {}, catalog: [] });
  assert.deepEqual(service.listSources().map(({ sourceId, status, fresh }) => ({ sourceId, status, fresh })), [
    { sourceId: "bookstack", status: "failed", fresh: false },
    { sourceId: "runtime", status: "missing", fresh: false },
  ]);
  assert.equal(sourceFreshness(failed).error, "upstream unavailable");
});
