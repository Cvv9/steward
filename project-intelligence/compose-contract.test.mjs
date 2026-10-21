import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("compose passes the required source contract into Project Intelligence", async () => {
  const compose = await readFile(new URL("../docker-compose.yml", import.meta.url), "utf8");
  assert.match(compose, /PROJECT_INTELLIGENCE_REQUIRED_SOURCES: \$\{PROJECT_INTELLIGENCE_REQUIRED_SOURCES:-\}/);
  assert.doesNotMatch(compose, /runtime-aws-web/);
});

test("automation runner receives only read access for documentation drift", async () => {
  const compose = await readFile(new URL("../docker-compose.yml", import.meta.url), "utf8");
  const block = compose.slice(compose.indexOf("  automation-runner:"), compose.indexOf("\n  workspace-ui:", compose.indexOf("  automation-runner:")));
  assert.match(block, /PROJECT_INTELLIGENCE_READ_TOKEN:/);
  assert.doesNotMatch(block, /PROJECT_INTELLIGENCE_ADMIN_TOKEN:/);
  assert.match(block, /AUTOMATION_DOCUMENTATION_DRIFT_MODE:/);
});

test("Hermes compatibility CI supplies every Compose-required variable", async () => {
  const compose = await readFile(new URL("../docker-compose.yml", import.meta.url), "utf8");
  const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const required = [...compose.matchAll(/\$\{([A-Z0-9_]+):\?required\}/g)].map((match) => match[1]);

  for (const variable of new Set(required)) {
    const declarations = workflow.match(new RegExp(`^  ${variable}:`, "gm")) ?? [];
    assert.equal(declarations.length, 1, `${variable} needs exactly one synthetic CI value`);
  }
});
