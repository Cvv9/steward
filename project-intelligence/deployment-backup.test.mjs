import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("collectors retry transient API outages inside their freshness window", async () => {
  for (const name of ["runtime", "aws", "azure", "gcp"]) {
    const script = await readFile(new URL(`../scripts/collect-${name}-knowledge.sh`, import.meta.url), "utf8");
    assert.match(script, /--retry 6 --retry-all-errors --retry-delay 10/, `${name} publisher retries transient failures`);
  }
});
