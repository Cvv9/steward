import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const script = fileURLToPath(new URL('./verify-project-registry.mjs', import.meta.url));
const example = readFileSync(new URL('../config/project-registry.example.json', import.meta.url));
function run(env = {}) {
  const clean = { ...process.env };
  delete clean.PROJECT_REGISTRY_PATH;
  delete clean.PROJECT_REGISTRY_SHA256;
  return spawnSync(process.execPath, [script], { env: { ...clean, ...env }, encoding: 'utf8' });
}
test('public example validates without a private hash file', () => {
  assert.equal(run().status, 0);
  assert.deepEqual(Object.values(JSON.parse(example).projects).flatMap(p => p.repos), ['octocat/Hello-World', 'octocat/Spoon-Knife']);
});
test('optional hash pin accepts exact bytes and rejects drift or malformed pins', () => {
  assert.equal(run({ PROJECT_REGISTRY_SHA256: createHash('sha256').update(example).digest('hex') }).status, 0);
  for (const value of ['0'.repeat(64), 'invalid']) assert.equal(run({ PROJECT_REGISTRY_SHA256: value }).status, 1);
});
test('custom registry validates schema and reports missing inputs', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'steward-registry-'));
  const file = path.join(dir, 'registry.json');
  try {
    assert.equal(run({ PROJECT_REGISTRY_PATH: file }).status, 2);
    for (const value of ['not json', '{}', '{"schemaVersion":1,"projects":[]}']) {
      writeFileSync(file, value);
      assert.equal(run({ PROJECT_REGISTRY_PATH: file }).status, 1);
    }
    const registry = JSON.parse(example);
    registry.projects['hello-world'].repos = ['bad/repo/extra'];
    writeFileSync(file, JSON.stringify(registry));
    assert.equal(run({ PROJECT_REGISTRY_PATH: file }).status, 1);
    writeFileSync(file, example);
    assert.equal(run({ PROJECT_REGISTRY_PATH: file }).status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
