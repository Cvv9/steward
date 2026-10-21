import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const operations = await readFile(
  new URL("./public/app/page-operations.jsx", import.meta.url),
  "utf8",
);

for (const specialist of ["Security", "Data", "Knowledge", "MarketIntelligence"]) {
  test(`${specialist} is available as an Operations specialist`, () => {
    assert.match(operations, new RegExp(`name: "${specialist}"`));
  });
}

test("the delivery protocol routes sensitive and documentation-changing work through the new gates", () => {
  assert.match(operations, /Security & privacy gate when the work touches/);
  assert.match(operations, /Knowledge sync when behavior, architecture, APIs, or operations changed/);
  assert.match(operations, /Use MarketIntelligence for competitors, market sizing, customer signals/);
});

test("the Main Agent receives the specialist routing charter", () => {
  assert.match(operations, /const OPS_ORCHESTRATOR_PROMPT/);
  assert.match(operations, /useOpsChat\("main", model, effort, OPS_ORCHESTRATOR_PROMPT\)/);
  assert.match(operations, /Inspect the actual roster before delegating/);
});
