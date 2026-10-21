import assert from "node:assert/strict";
import test from "node:test";

import {
  assertPurposeAllowed,
  bearerAuthorized,
  requiredGatewayKey,
} from "./security.mjs";

test("gateway authentication fails closed and compares an exact bearer token", () => {
  assert.throws(() => requiredGatewayKey({}), /required/);
  const key = requiredGatewayKey({ PROVIDER_GATEWAY_API_KEY: "secret" });
  assert.equal(bearerAuthorized("Bearer secret", key), true);
  assert.equal(bearerAuthorized("Bearer secreu", key), false);
  assert.equal(bearerAuthorized("", key), false);
});

test("automation purpose cannot select any local CLI provider", () => {
  for (const model of ["claude-cli", "claude-cli-chat/sonnet", "codex-cli/gpt-5.6-sol", "gemini-cli"]) {
    assert.throws(() => assertPurposeAllowed("automation", model), /cannot invoke/);
  }
  assert.doesNotThrow(() => assertPurposeAllowed("automation", "azure-openai/test-deployment"));
  assert.doesNotThrow(() => assertPurposeAllowed("interactive", "claude-cli-chat"));
});
