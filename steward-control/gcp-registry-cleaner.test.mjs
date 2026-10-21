import assert from "node:assert/strict";
import test from "node:test";

import { GcpRegistryCleaner } from "./gcp-registry-cleaner.mjs";

const registryId = "projects/example-project/locations/asia-south1/repositories/exampleapp";
const host = "asia-south1-docker.pkg.dev/example-project/exampleapp";
const liveDigest = `sha256:${"a".repeat(64)}`;
const childDigest = `sha256:${"b".repeat(64)}`;
const staleDigest = `sha256:${"c".repeat(64)}`;
const youngDigest = `sha256:${"d".repeat(64)}`;

function dockerImage(packageName, digest, overrides = {}) {
  return {
    name: `${registryId}/dockerImages/${encodeURIComponent(packageName)}@${digest}`,
    uri: `${host}/${packageName}@${digest}`,
    tags: [],
    imageSizeBytes: "10",
    updateTime: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

test("plans old GCP versions while recursively protecting deployed Cloud Run images", async () => {
  const deletes = [];
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.hostname === "run.googleapis.com") {
      if (url.pathname.endsWith("/services")) {
        return Response.json({ services: [{ template: { containers: [{ image: `${host}/backend:live` }] } }] });
      }
      if (url.pathname.endsWith("/jobs")) return Response.json({ jobs: [] });
      if (url.pathname.endsWith("/revisions")) return Response.json({ revisions: [] });
    }
    if (url.hostname === "artifactregistry.googleapis.com") {
      if (url.pathname === `/v1/${registryId}`) {
        return Response.json({ name: registryId, format: "DOCKER" });
      }
      if (url.pathname.endsWith("/dockerImages")) {
        return Response.json({ dockerImages: [
          dockerImage("backend", liveDigest, {
            tags: [`${host}/backend:live`],
            imageManifests: [{ digest: childDigest }],
          }),
          dockerImage("backend", childDigest),
          dockerImage("backend", staleDigest, { tags: [`${host}/backend:old`], imageSizeBytes: "80" }),
          dockerImage("backend", youngDigest, { updateTime: "2026-08-01T00:00:00.000Z" }),
        ] });
      }
      if (init.method === "DELETE") {
        deletes.push(url.pathname);
        return Response.json({ name: "projects/example-project/locations/asia-south1/operations/delete-1", done: true });
      }
    }
    throw new Error(`unexpected ${init.method || "GET"} ${url}`);
  };
  const cleaner = new GcpRegistryCleaner({
    tokenProvider: { get: async () => "gcp-token" },
    fetchImpl,
    sleep: async () => {},
  });
  const plan = await cleaner.plan({
    registryId,
    staleBefore: "2026-07-01T00:00:00.000Z",
    buildCacheStaleBefore: "2026-07-28T00:00:00.000Z",
  });
  assert.equal(plan.provider, "gcp");
  assert.equal(plan.targetCount, 1);
  assert.equal(plan.targetBytes, 80);
  assert.equal(plan.protectedCount, 2);
  assert.equal(plan.manifestCount, 4);
  assert.equal(plan.targets[0].digest, staleDigest);
  await cleaner.apply(plan);
  assert.deepEqual(deletes, [
    `/v1/${registryId}/packages/backend/versions/${encodeURIComponent(staleDigest)}`,
  ]);
});

test("fails closed when a deployed Cloud Run tag cannot be resolved", async () => {
  const fetchImpl = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "run.googleapis.com") {
      if (url.pathname.endsWith("/services")) {
        return Response.json({ services: [{ template: { containers: [{ image: `${host}/backend:missing` }] } }] });
      }
      return Response.json({ jobs: [], revisions: [] });
    }
    if (url.pathname === `/v1/${registryId}`) return Response.json({ name: registryId, format: "DOCKER" });
    if (url.pathname.endsWith("/dockerImages")) return Response.json({ dockerImages: [] });
    throw new Error(`unexpected ${url}`);
  };
  const cleaner = new GcpRegistryCleaner({ tokenProvider: { get: async () => "token" }, fetchImpl });
  await assert.rejects(
    () => cleaner.plan({ registryId, staleBefore: "2026-07-01T00:00:00.000Z" }),
    /GCP_DEPLOYED_REFERENCE_UNRESOLVED/,
  );
});

test("ignores an immutable Cloud Run digest that is already absent from Artifact Registry", async () => {
  const missingDigest = `sha256:${"e".repeat(64)}`;
  const fetchImpl = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "run.googleapis.com") {
      if (url.pathname.endsWith("/services")) return Response.json({ services: [] });
      if (url.pathname.endsWith("/jobs")) return Response.json({ jobs: [] });
      if (url.pathname.endsWith("/revisions")) {
        return Response.json({ revisions: [{ containers: [{ image: `${host}/backend@${missingDigest}` }] }] });
      }
    }
    if (url.pathname === `/v1/${registryId}`) return Response.json({ name: registryId, format: "DOCKER" });
    if (url.pathname.endsWith("/dockerImages")) {
      return Response.json({ dockerImages: [dockerImage("backend", staleDigest, { imageSizeBytes: "80" })] });
    }
    throw new Error(`unexpected ${url}`);
  };
  const cleaner = new GcpRegistryCleaner({ tokenProvider: { get: async () => "token" }, fetchImpl });

  const plan = await cleaner.plan({ registryId, staleBefore: "2026-07-01T00:00:00.000Z" });

  assert.equal(plan.targetCount, 1);
  assert.equal(plan.targets[0].digest, staleDigest);
});

test("ignores an unresolved tag on a Cloud Run revision that never became ready", async () => {
  const fetchImpl = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "run.googleapis.com") {
      if (url.pathname.endsWith("/services")) return Response.json({ services: [] });
      if (url.pathname.endsWith("/jobs")) return Response.json({ jobs: [] });
      if (url.pathname.endsWith("/revisions")) {
        return Response.json({ revisions: [{
          containers: [{ image: `${host}/backend:missing` }],
          conditions: [{ type: "Ready", state: "CONDITION_FAILED" }],
        }] });
      }
    }
    if (url.pathname === `/v1/${registryId}`) return Response.json({ name: registryId, format: "DOCKER" });
    if (url.pathname.endsWith("/dockerImages")) {
      return Response.json({ dockerImages: [dockerImage("backend", staleDigest, { imageSizeBytes: "80" })] });
    }
    throw new Error(`unexpected ${url}`);
  };
  const cleaner = new GcpRegistryCleaner({ tokenProvider: { get: async () => "token" }, fetchImpl });

  const plan = await cleaner.plan({ registryId, staleBefore: "2026-07-01T00:00:00.000Z" });

  assert.equal(plan.targetCount, 1);
  assert.equal(plan.targets[0].digest, staleDigest);
});

test("waits for Artifact Registry deletion operations to finish", async () => {
  let operationReads = 0;
  const cleaner = new GcpRegistryCleaner({
    tokenProvider: { get: async () => "token" },
    sleep: async () => {},
    fetchImpl: async (input, init = {}) => {
      const url = new URL(String(input));
      if (init.method === "DELETE") return Response.json({ name: "projects/p/locations/l/operations/op" });
      operationReads += 1;
      return Response.json({ name: "projects/p/locations/l/operations/op", done: true });
    },
  });
  const receipt = await cleaner.apply({
    provider: "gcp",
    registryId,
    targets: [{
      repository: "backend",
      digest: staleDigest,
      versionName: `${registryId}/packages/backend/versions/${encodeURIComponent(staleDigest)}`,
      imageSizeBytes: 80,
    }],
  });
  assert.equal(operationReads, 1);
  assert.deepEqual(receipt, { deletedCount: 1, deletedBytes: 80 });
});

test("deletes a targeted image index before its targeted child manifest", async () => {
  const parentDigest = `sha256:${"f".repeat(64)}`;
  const child = `sha256:${"1".repeat(64)}`;
  const deletes = [];
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.hostname === "run.googleapis.com") {
      if (url.pathname.endsWith("/services")) return Response.json({ services: [] });
      if (url.pathname.endsWith("/jobs")) return Response.json({ jobs: [] });
      if (url.pathname.endsWith("/revisions")) return Response.json({ revisions: [] });
    }
    if (url.pathname === `/v1/${registryId}`) return Response.json({ name: registryId, format: "DOCKER" });
    if (url.pathname.endsWith("/dockerImages")) {
      return Response.json({ dockerImages: [
        dockerImage("backend", child),
        dockerImage("backend", parentDigest, {
          imageSizeBytes: "0",
          mediaType: "application/vnd.oci.image.index.v1+json",
          imageManifests: [{ digest: child, architecture: "amd64", os: "linux" }],
        }),
      ] });
    }
    if (init.method === "DELETE") {
      deletes.push(decodeURIComponent(url.pathname));
      return Response.json({ name: "projects/example-project/locations/asia-south1/operations/delete", done: true });
    }
    throw new Error(`unexpected ${init.method || "GET"} ${url}`);
  };
  const cleaner = new GcpRegistryCleaner({ tokenProvider: { get: async () => "token" }, fetchImpl });
  const plan = await cleaner.plan({ registryId, staleBefore: "2026-07-01T00:00:00.000Z" });

  await cleaner.apply(plan);

  assert.deepEqual(deletes, [
    `/v1/${registryId}/packages/backend/versions/${parentDigest}`,
    `/v1/${registryId}/packages/backend/versions/${child}`,
  ]);
});
