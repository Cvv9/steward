import assert from "node:assert/strict";
import test from "node:test";

import { AzureRegistryCleaner } from "./azure-registry-cleaner.mjs";

const subscriptionId = "00000000-0000-0000-0000-000000000000";
const registryId = `/subscriptions/${subscriptionId}/resourceGroups/example/providers/Microsoft.ContainerRegistry/registries/exampleacr`;
const host = "exampleacr.azurecr.io";
const liveDigest = `sha256:${"a".repeat(64)}`;
const childDigest = `sha256:${"b".repeat(64)}`;
const staleDigest = `sha256:${"c".repeat(64)}`;
const oldBuildCacheDigest = `sha256:${"d".repeat(64)}`;
const currentBuildCacheDigest = `sha256:${"e".repeat(64)}`;
const youngBuildCacheDigest = `sha256:${"f".repeat(64)}`;
const youngImageDigest = `sha256:${"1".repeat(64)}`;

function json(value, init = {}) {
  return Response.json(value, init);
}

test("plans only old unreferenced manifests and recursively protects deployed index children", async () => {
  const deleted = [];
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.hostname === "management.azure.com") {
      if (url.pathname === registryId) return json({ id: registryId, name: "exampleacr", properties: { loginServer: host } });
      if (url.pathname.endsWith("/containerApps")) return json({ value: [{ id: `/subscriptions/${subscriptionId}/resourceGroups/apps/providers/Microsoft.App/containerApps/web`, properties: { template: { containers: [{ image: `${host}/app:live` }] } } }] });
      if (url.pathname.endsWith("/jobs")) return json({ value: [] });
      if (url.pathname.endsWith("/revisions")) return json({ value: [
        { properties: { active: true, template: { containers: [{ image: `${host}/app:live` }] } } },
        { properties: { active: false, template: { containers: [{ image: `${host}/app:removed-history` }] } } },
      ] });
    }
    if (url.pathname === "/oauth2/exchange") return json({ refresh_token: "refresh" });
    if (url.pathname === "/oauth2/token") return json({ access_token: "access" });
    if (url.pathname.endsWith("/_catalog")) return json({ repositories: ["app"] });
    if (url.pathname.endsWith("/_manifests")) {
      return json({ manifests: [
        { digest: liveDigest, tags: ["live"], imageSize: 100, lastUpdateTime: "2026-08-01T00:00:00.000Z" },
        { digest: childDigest, tags: null, imageSize: 90, lastUpdateTime: "2026-01-01T00:00:00.000Z" },
        { digest: staleDigest, tags: ["old"], imageSize: 80, lastUpdateTime: "2026-01-01T00:00:00.000Z" },
        { digest: oldBuildCacheDigest, tags: null, imageSize: 70, lastUpdateTime: "2026-07-20T00:00:00.000Z", configMediaType: "application/vnd.buildkit.cacheconfig.v0" },
        { digest: currentBuildCacheDigest, tags: ["buildcache"], imageSize: 60, lastUpdateTime: "2026-06-01T00:00:00.000Z", configMediaType: "application/vnd.buildkit.cacheconfig.v0" },
        { digest: youngBuildCacheDigest, tags: null, imageSize: 50, lastUpdateTime: "2026-07-30T00:00:00.000Z", configMediaType: "application/vnd.buildkit.cacheconfig.v0" },
        { digest: youngImageDigest, tags: null, imageSize: 40, lastUpdateTime: "2026-07-20T00:00:00.000Z" },
      ] });
    }
    if (url.pathname.endsWith(`/manifests/${encodeURIComponent(liveDigest)}`)) return json({ manifests: [{ digest: childDigest }] });
    if (url.pathname.endsWith(`/manifests/${encodeURIComponent(childDigest)}`)) return json({});
    if (init.method === "DELETE") { deleted.push(url.pathname); return new Response(null, { status: 202 }); }
    throw new Error(`unexpected ${init.method || "GET"} ${url}`);
  };
  const cleaner = new AzureRegistryCleaner({
    subscriptionId,
    tenantId: "9e4a8112-3d6e-4dad-9b9e-ca245515c92f",
    tokenProvider: { get: async () => "aad" },
    fetchImpl,
  });
  const plan = await cleaner.plan({
    registryId,
    staleBefore: "2026-07-01T00:00:00.000Z",
    buildCacheStaleBefore: "2026-07-28T00:00:00.000Z",
  });
  assert.equal(plan.targetCount, 2);
  assert.equal(plan.targetBytes, 150);
  assert.equal(plan.protectedCount, 2);
  assert.deepEqual(
    plan.targets.map(({ digest, retentionClass }) => ({ digest, retentionClass })),
    [
      { digest: staleDigest, retentionClass: "standard-image" },
      { digest: oldBuildCacheDigest, retentionClass: "buildkit-cache" },
    ],
  );
  await cleaner.apply(plan);
  assert.deepEqual(deleted, [
    `/v2/app/manifests/${encodeURIComponent(staleDigest)}`,
    `/v2/app/manifests/${encodeURIComponent(oldBuildCacheDigest)}`,
  ]);
});

test("an unresolved deployed tag fails closed", async () => {
  const fetchImpl = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "management.azure.com") {
      if (url.pathname === registryId) return json({ id: registryId, name: "exampleacr", properties: { loginServer: host } });
      if (url.pathname.endsWith("/containerApps")) return json({ value: [{ id: "/apps/web", properties: { template: { containers: [{ image: `${host}/app:missing` }] } } }] });
      if (url.pathname.endsWith("/jobs") || url.pathname.endsWith("/revisions")) return json({ value: [] });
    }
    if (url.pathname === "/oauth2/exchange") return json({ refresh_token: "refresh" });
    if (url.pathname === "/oauth2/token") return json({ access_token: "access" });
    if (url.pathname.endsWith("/_catalog")) return json({ repositories: ["app"] });
    if (url.pathname.endsWith("/_manifests")) return json({ manifests: [] });
    throw new Error(`unexpected ${url}`);
  };
  const cleaner = new AzureRegistryCleaner({
    subscriptionId,
    tokenProvider: { get: async () => "aad" },
    fetchImpl,
  });
  await assert.rejects(
    () => cleaner.plan({ registryId, staleBefore: "2026-07-01T00:00:00.000Z" }),
    /DEPLOYED_REFERENCE_UNRESOLVED/,
  );
});
