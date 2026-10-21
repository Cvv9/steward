import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('the runtime image copies every local module imported by server.mjs', async () => {
  const [server, dockerfile] = await Promise.all([
    readFile(new URL('./server.mjs', import.meta.url), 'utf8'),
    readFile(new URL('./Dockerfile', import.meta.url), 'utf8'),
  ]);
  const modules = [...server.matchAll(/from\s+['"]\.\/([^'"]+)['"]/g)].map((match) => match[1]);
  for (const modulePath of modules) {
    assert.ok(dockerfile.includes(`COPY ${modulePath} ./`), `Dockerfile must copy ${modulePath}`);
  }
});
