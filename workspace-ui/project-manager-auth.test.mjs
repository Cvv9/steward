import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const server = await readFile(new URL("./server.mjs", import.meta.url), "utf8");

test("project-manager proxy routes require the workspace BFF session gate", () => {
  assert.match(
    server,
    /isProjectManagerPath\(p\) && !\(await bffAuthCheck\(req\)\)/,
  );
  assert.match(server, /'cache-control': 'private, no-store'/);
});
