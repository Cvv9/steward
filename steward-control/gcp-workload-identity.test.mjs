import assert from "node:assert/strict";
import test from "node:test";

import { AzureToGcpTokenProvider } from "./gcp-workload-identity.mjs";

test("exchanges an Azure managed-identity token and caches the impersonated GCP token", async () => {
  const calls = [];
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    if (url.hostname === "169.254.169.254") {
      return Response.json({ access_token: `azure.${"a".repeat(120)}.token` });
    }
    if (url.hostname === "sts.googleapis.com") {
      return Response.json({ access_token: "federated-token" });
    }
    if (url.hostname === "iamcredentials.googleapis.com") {
      return Response.json({
        accessToken: "gcp-access-token",
        expireTime: "2026-08-09T13:00:00.000Z",
      });
    }
    throw new Error(`unexpected ${url}`);
  };
  const provider = new AzureToGcpTokenProvider({
    workloadIdentityProvider: "projects/123456789012/locations/global/workloadIdentityPools/azure-steward/providers/azure-vm",
    serviceAccountEmail: "steward-cleaner@example-project.iam.gserviceaccount.com",
    azureTokenResource: "api://steward-gcp-cleanup",
    fetchImpl,
    now: () => Date.parse("2026-08-09T12:00:00.000Z"),
  });

  assert.equal(await provider.get(), "gcp-access-token");
  assert.equal(await provider.get(), "gcp-access-token");
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url.searchParams.get("resource"), "api://steward-gcp-cleanup");
  const stsBody = calls[1].init.body;
  assert.equal(stsBody.get("audience"), "//iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/azure-steward/providers/azure-vm");
  assert.equal(stsBody.get("subject_token_type"), "urn:ietf:params:oauth:token-type:jwt");
  assert.match(calls[2].url.pathname, /steward-cleaner%40example-project\.iam\.gserviceaccount\.com:generateAccessToken$/);
});
