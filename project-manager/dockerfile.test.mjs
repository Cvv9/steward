import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("project-manager image packages every local runtime module", async () => {
  const [server, dockerfile] = await Promise.all([
    readFile(new URL("./server.mjs", import.meta.url), "utf8"),
    readFile(new URL("./Dockerfile", import.meta.url), "utf8"),
  ]);
  for (const match of server.matchAll(/from ['"]\.\/([^'"]+)['"]/g)) {
    assert.match(dockerfile, new RegExp(`COPY ${match[1].replaceAll(".", "\\.")}`));
  }
});
