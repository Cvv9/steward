import assert from "node:assert/strict";
import test from "node:test";

import { ProjectIntelligenceClient } from "./project-intelligence-client.mjs";

const SHA = "a".repeat(40);

test("prepares exact-SHA bounded context and a deterministic attestation", async () => {
  const calls = [];
  const client = new ProjectIntelligenceClient({
    baseUrl: "http://knowledge",
    token: "secret",
    fetchImpl: async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      const payload = url.endsWith("ensure-fresh")
        ? { fresh: true, indexedSha: SHA, generation: 3, counts: { files: 2 } }
        : url.endsWith("retrieve")
          ? { requiredSourcesFresh: true, requiredSources: [{ sourceId: "bookstack", snapshotId: "snapshot-1", checksum: "c".repeat(64), fresh: true }], results: [{ type: "source-fact", fact: { name: "Deployment" } }] }
          : { sha: SHA, results: [{ type: "entity", name: "Example", file: "src/a.js", line: 1 }] };
      return new Response(JSON.stringify(payload), { status: 200 });
    },
  });
  const knowledge = await client.prepare({ id: "STW-1", instruction: "find Example" }, { repositories: [{ repo: "acme/demo", baseSha: SHA, remoteRef: "origin/main", projectId: "demo" }] });
  assert.equal(knowledge.status, "current");
  assert.match(knowledge.contextSha256, /^[a-f0-9]{64}$/);
  assert.equal(calls[0].body.commitSha, SHA);
  assert.equal(calls[1].body.commitSha, SHA);
  assert.equal(knowledge.sources[0].sourceId, "bookstack");
});

test("enforce mode fails closed on a mismatched index SHA", async () => {
  const client = new ProjectIntelligenceClient({ baseUrl: "http://knowledge", token: "secret", fetchImpl: async () => new Response(JSON.stringify({ fresh: true, indexedSha: "b".repeat(40) }), { status: 200 }) });
  await assert.rejects(() => client.prepare({ id: "STW-1", instruction: "test" }, { repositories: [{ repo: "acme/demo", baseSha: SHA }] }), /knowledge SHA mismatch/);
});

test("enforce mode fails closed when a required company source is stale", async () => {
  const client = new ProjectIntelligenceClient({
    baseUrl: "http://knowledge", token: "secret",
    fetchImpl: async (url) => new Response(JSON.stringify(url.endsWith("ensure-fresh")
      ? { fresh: true, indexedSha: SHA, generation: 1 }
      : url.endsWith("retrieve")
        ? { requiredSourcesFresh: false, requiredSources: [{ sourceId: "aws-cloud", fresh: false }], results: [] }
        : { sha: SHA, results: [] }), { status: 200 }),
  });
  await assert.rejects(() => client.prepare({ id: "STW-2", instruction: "deploy" }, { repositories: [{ repo: "acme/demo", baseSha: SHA }] }), /aws-cloud/);
});

test("approval accepts a newer fresh source snapshot and records that it advanced", async () => {
  const client = new ProjectIntelligenceClient({
    baseUrl: "http://knowledge", token: "secret",
    fetchImpl: async (url) => {
      assert.equal(url.endsWith("retrieve"), true);
      return new Response(JSON.stringify({ requiredSourcesFresh: true, requiredSources: [{ sourceId: "bookstack", snapshotId: "snapshot-2", checksum: "d".repeat(64), fresh: true }] }), { status: 200 });
    },
  });
  const result = await client.verify({
    id: "STW-3", instruction: "update docs", workspace: { repositories: [] },
    knowledge: { status: "current", repositories: [], sources: [{ sourceId: "bookstack", snapshotId: "snapshot-1", checksum: "c".repeat(64), fresh: true }] },
  });
  assert.equal(result.fresh, true);
  assert.equal(result.sources[0].advanced, true);
  assert.equal(result.sources[0].snapshotId, "snapshot-2");
});
