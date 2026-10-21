import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hermes-source-lock-'));
  for (const name of ['scripts', 'hermes-agent', 'hermes-workspace', 'upstream']) cpSync(resolve(name), join(root, name), { recursive: true });
  cpSync(resolve('docker-compose.yml'), join(root, 'docker-compose.yml'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function run(root, command = 'verify', options = {}) {
  return spawnSync(process.execPath, [join(root, 'scripts/hermes-upstream.mjs'), command], { encoding: 'utf8', ...options });
}
function mutate(root, fn) {
  const path = join(root, 'upstream/hermes-images.lock.json');
  const lock = JSON.parse(readFileSync(path, 'utf8'));
  fn(lock);
  writeFileSync(path, JSON.stringify(lock));
}

test('exact source pin is materialized and Compose drift fails closed', t => {
  const root = fixture(t);
  assert.equal(run(root).status, 0);
  const path = join(root, 'docker-compose.yml');
  writeFileSync(path, readFileSync(path, 'utf8').replace(/HERMES_AGENT_SOURCE_REVISION: "[a-f0-9]+"/, 'HERMES_AGENT_SOURCE_REVISION: "main"'));
  assert.match(run(root).stderr, /source pin drift/);
  assert.equal(run(root, 'materialize').status, 0);
  assert.equal(run(root).status, 0);
});

test('invalid source archive, revision, repository and base mismatches are rejected', async t => {
  for (const [field, value] of [['archiveDigest', 'sha256:bad'], ['baseArchiveDigest', 'latest'], ['revision', 'main'], ['source', 'https://example.com'], ['baseRevision', 'a'.repeat(40)]]) {
    await t.test(field, t => {
      const root = fixture(t);
      mutate(root, lock => { lock.images.agent.sourceOverride[field] = value; });
      assert.notEqual(run(root).status, 0);
      assert.notEqual(run(root, 'materialize').status, 0);
    });
  }
});

test('source override is optional and materializes empty build arguments', t => {
  const root = fixture(t);
  mutate(root, lock => { delete lock.images.agent.sourceOverride; });
  assert.equal(run(root, 'materialize').status, 0);
  assert.equal(run(root).status, 0);
  assert.match(readFileSync(join(root, 'docker-compose.yml'), 'utf8'), /HERMES_AGENT_SOURCE_REVISION: ""/);
});


test('discovery explicitly holds the exact source override and never inspects a newer Agent base', t => {
  const root = fixture(t);
  const lockPath = join(root, 'upstream/hermes-images.lock.json');
  const before = JSON.parse(readFileSync(lockPath, 'utf8'));
  const workspace = before.images.workspace;
  const registry = {
    manifest: { digest: workspace.indexDigest, manifests: Object.entries(workspace.platformDigests).map(([platform, digest]) => {
      const [os, architecture] = platform.split('/');
      return { digest, platform: { os, architecture } };
    }) },
    image: { 'linux/amd64': { config: { Labels: { 'org.opencontainers.image.revision': workspace.sourceRevision } } } },
  };
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const fakeDocker = join(bin, 'docker');
  writeFileSync(fakeDocker, '#!/usr/bin/env node\n' + `if (!process.argv.includes('ghcr.io/outsourc-e/hermes-workspace:latest')) process.exit(99); console.log(${JSON.stringify(JSON.stringify(registry))});`);
  chmodSync(fakeDocker, 0o755);
  const result = spawnSync(process.execPath, [join(root, 'scripts/hermes-upstream.mjs'), 'discover', '--write'], { encoding: 'utf8', env: { ...process.env, PATH: bin + ':' + process.env.PATH } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Agent source override held at/);
  assert.deepEqual(JSON.parse(readFileSync(lockPath, 'utf8')).images.agent, before.images.agent);
});


test('empty or partially specified source overrides are rejected rather than disabling source verification', async t => {
  for (const sourceOverride of [null, '', {}, { revision: 'a'.repeat(40) }]) {
    await t.test(JSON.stringify(sourceOverride), t => {
      const root = fixture(t);
      mutate(root, lock => { lock.images.agent.sourceOverride = sourceOverride; });
      assert.notEqual(run(root).status, 0);
      assert.notEqual(run(root, 'materialize').status, 0);
    });
  }
});
