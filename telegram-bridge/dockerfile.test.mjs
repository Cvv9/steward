import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("the runtime image copies every local module imported by server.mjs", async () => {
  const [server, dockerfile] = await Promise.all([
    readFile(new URL("./server.mjs", import.meta.url), "utf8"),
    readFile(new URL("./Dockerfile", import.meta.url), "utf8"),
  ]);
  const localModules = [...server.matchAll(/from\s+['"]\.\/([^'"]+)['"]/g)].map((match) => match[1]);

  assert.ok(localModules.length > 0, "expected server.mjs to import at least one local module");
  for (const modulePath of localModules) {
    assert.ok(
      dockerfile.includes(`COPY ${modulePath} ./`),
      `Dockerfile must copy local runtime module ${modulePath}`,
    );
  }
});

test("the runtime image provisions the buzz CLI binary", async () => {
  const dockerfile = await readFile(new URL("./Dockerfile", import.meta.url), "utf8");
  assert.match(dockerfile, /ARG TARGETARCH/);
  assert.ok(dockerfile.includes('if [ "$TARGETARCH" = "amd64" ]; then'));
  assert.ok(dockerfile.includes('COPY --from=buzz-cli /opt/buzz/usr/bin/ /tmp/buzz-bin/'));
  assert.ok(dockerfile.includes('if [ -f /tmp/buzz-bin/buzz ]; then'));
});
