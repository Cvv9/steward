import assert from "node:assert/strict";
import test from "node:test";

import { chunkText, repositoryChunks, resolveProjectScope, sourceChunks } from "./retrieval.mjs";

const catalog = [
  { projectId: "EXAMPLEAPP", projectIds: ["EXAMPLEAPP"], projectName: "Example App", projectNames: ["Example App"], repo: "Acme/Example App" },
  { projectId: "EXAMPLEAPI", projectIds: ["EXAMPLEAPI"], projectName: "Example API", projectNames: ["Example API"], repo: "Acme/Example API" },
];

const collidingCatalog = [
  { projectId: "incident-hub-acme-acme-suite", projectName: "acme-suite", repo: "acme/example-suite" },
  { projectId: "ACME-SUITE", projectName: "Acme Suite", repo: "acme/steward" },
];

test("explicit registered project IDs take precedence over another project's display name", () => {
  const scope = resolveProjectScope("architecture deployment", collidingCatalog, ["acme-suite"]);
  assert.equal(scope.ambiguous, false);
  assert.deepEqual(scope.projects.map(project => project.id), ["ACME-SUITE"]);
});

test("explicit display names still fail closed when multiple projects share the name", () => {
  const named = collidingCatalog.map((entry, index) => ({ ...entry, projectId: `project-${index}` }));
  const scope = resolveProjectScope("architecture deployment", named, ["Acme Suite"]);
  assert.equal(scope.ambiguous, true);
});

test("explicit unknown projects fail closed and unique display names remain selectable", () => {
  assert.equal(resolveProjectScope("architecture", catalog, ["unknown-project"]).ambiguous, true);
  const scope = resolveProjectScope("architecture", [{ projectId: "project-alpha", projectName: "Alpha", repo: "org/alpha" }], ["Alpha"]);
  assert.equal(scope.ambiguous, false);
  assert.deepEqual(scope.projects.map(project => project.id), ["project-alpha"]);
});

test("registered IDs that collide after normalization remain ambiguous", () => {
  const scope = resolveProjectScope("architecture", [
    { projectId: "alpha-one", projectName: "First", repo: "org/first" },
    { projectId: "alpha_one", projectName: "Second", repo: "org/second" },
  ], ["alpha-one"]);
  assert.equal(scope.ambiguous, true);
});

test("metadata-free source documents and facts cannot claim ownership through a shared project alias", () => {
  const scope = resolveProjectScope("architecture deployment", collidingCatalog, ["ACME-SUITE"]);
  const snapshot = {
    sourceId: "company-library", snapshotId: "snapshot", documents: [
      { id: "ambiguous-doc", title: "acme-suite architecture deployment", content: "acme-suite architecture deployment", attributes: {} },
      { id: "unique-doc", title: "steward architecture deployment", content: "steward architecture deployment", attributes: {} },
      { id: "owned-doc", title: "acme-suite architecture deployment", content: "acme-suite architecture deployment", attributes: { projectId: "ACME-SUITE" } },
    ], facts: [
      { id: "ambiguous-fact", type: "deployment", name: "acme-suite architecture deployment", attributes: {} },
      { id: "unique-fact", type: "deployment", name: "steward architecture deployment", attributes: {} },
    ],
  };
  const results = sourceChunks(snapshot, "architecture deployment", scope);
  assert.deepEqual(results.map(item => item.document?.id || item.fact?.id).sort(), ["owned-doc", "unique-doc", "unique-fact"]);
  assert.ok(results.every(item => item.projectId.toUpperCase() === "ACME-SUITE"));
});

test("resolves a named project deterministically and does not confuse another project", () => {
  const scope = resolveProjectScope("Where is Example App deployed?", catalog);
  assert.deepEqual(scope.projects.map((project) => project.id), ["EXAMPLEAPP"]);
  assert.equal(scope.ambiguous, false);
});

test("chunks long documents into bounded overlapping evidence", () => {
  const chunks = chunkText(`Deployment\n\n${"cloud run production ".repeat(180)}`, { max: 500, overlap: 50 });
  assert.ok(chunks.length > 2);
  assert.ok(chunks.every((chunk) => chunk.length <= 500));
});

test("hard project scope removes cross-project source evidence", () => {
  const scope = resolveProjectScope("Where is Example App deployed?", catalog);
  const snapshot = {
    sourceId: "company-library", snapshotId: "snap", capturedAt: "2026-08-03T00:00:00Z", expiresAt: "2026-08-04T00:00:00Z", facts: [],
    documents: [
      { id: "arogya", title: "Example App deployment", content: "Example App is deployed to GCP Cloud Run.", attributes: {} },
      { id: "court", title: "High Court scraper", content: "Example API uses the HC Services roster scraper.", attributes: {} },
    ],
  };
  const results = sourceChunks(snapshot, "Where is Example App deployed?", scope);
  assert.ok(results.some((item) => item.document.id === "arogya"));
  assert.ok(results.every((item) => item.document.id !== "court"));
});

test("explicit source ownership cannot be overridden by a textual project mention", () => {
  const scope = resolveProjectScope("Where is Example API deployed?", catalog);
  const snapshot = {
    sourceId: "system-maps", snapshotId: "snap", capturedAt: "2026-08-03T00:00:00Z", expiresAt: "2026-08-04T00:00:00Z", documents: [],
    facts: [
      { id: "suite", type: "system-map", name: "Acme Suite including Example API", attributes: { projectId: "acme-suite" } },
      { id: "exampleapi", type: "system-map", name: "Example API deployment", attributes: { projectId: "EXAMPLEAPI" } },
    ],
  };
  const results = sourceChunks(snapshot, "Where is Example API deployed?", scope);
  assert.deepEqual(results.map((item) => item.fact.id), ["exampleapi"]);
});

test("repository chunks retain exact SHA provenance and obey scope", () => {
  const scope = resolveProjectScope("Example App deployment", catalog);
  const generation = { sha: "a".repeat(40), generation: 2, files: { "DEPLOYMENT.md": { path: "DEPLOYMENT.md", hash: "h", document: { headings: [{ text: "Deployment" }], content: "Example App runs on Cloud Run." } } } };
  const good = repositoryChunks(generation, catalog[0], "deployment Cloud Run", scope);
  const wrong = repositoryChunks(generation, catalog[1], "deployment Cloud Run", scope);
  assert.equal(good[0].sha, generation.sha);
  assert.equal(wrong.length, 0);
});
