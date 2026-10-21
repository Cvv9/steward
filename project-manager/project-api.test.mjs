import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

test('API reads consolidate legacy duplicates and edits persist stable identity and health', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'steward-project-test-'));
  const registry = path.join(dir, 'projects.json');
  const legacy = { id: 'example-app', name: 'Example App', repos: { api: 'Org/api' }, enabled: false, plannerModel: 'custom' };
  await writeFile(registry, JSON.stringify([legacy, { ...legacy, id: 'org-example-app', incidentHubProjectId: 'health-1' }]));
  const child = spawn(process.execPath, ['server.mjs'], { cwd: new URL('.', import.meta.url), env: { ...process.env, PORT: '0', HERMES_PASSWORD: 'test-only-password', PROJECT_REGISTRY_PATH: registry, PROJECT_STATE_PATH: path.join(dir, 'state.json'), PROJECT_ROOT: path.join(dir, 'repos') }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => { child.kill(); await once(child, 'exit'); await rm(dir, { recursive: true, force: true }); });
  const output = await new Promise((resolve, reject) => {
    child.stdout.once('data', data => resolve(String(data)));
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`server exited ${code}`)));
  });
  const port = output.match(/:(\d+)/)[1];
  const url = `http://127.0.0.1:${port}/api/projects`;
  const headers = { authorization: `Basic ${Buffer.from('user:test-only-password').toString('base64')}`, 'content-type': 'application/json' };
  assert.equal((await fetch(url)).status, 401);
  const initial = await (await fetch(url, { headers })).json();
  assert.equal(initial.projects.length, 1);
  assert.equal(initial.projects[0].incidentHubProjectId, 'health-1');
  const saved = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ id: legacy.id, name: legacy.name, repos: legacy.repos }) });
  assert.equal(saved.status, 200);
  const result = await saved.json();
  assert.equal(result.projects.length, 1);
  assert.equal(result.project.id, legacy.id);
  assert.equal(result.project.enabled, false);
  assert.equal(result.project.plannerModel, 'custom');
  assert.equal(result.project.incidentHubProjectId, 'health-1');
  assert.deepEqual(JSON.parse(await readFile(registry, 'utf8')), result.projects);
});

test('reconciliation dry-run is read-only and apply backs up then converges', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'steward-reconcile-test-'));
  try {
    const registry = path.join(dir, 'projects.json');
    const original = { id: 'legacy', name: 'Demo', repos: { api: 'org/api' } };
    const source = JSON.stringify([original, { ...original, id: 'org-demo', incidentHubProjectId: 'health-1' }]);
    await writeFile(registry, source);
    const run = async (args = []) => {
      const child = spawn(process.execPath, ['reconcile-projects.mjs', ...args], { cwd: new URL('.', import.meta.url), env: { ...process.env, PROJECT_REGISTRY_PATH: registry }, stdio: 'pipe' });
      let output = '';
      child.stdout.on('data', data => { output += data; });
      const [code] = await once(child, 'exit');
      assert.equal(code, 0);
      return output;
    };
    await run();
    assert.equal(await readFile(registry, 'utf8'), source);
    const output = await run(['--apply']);
    const backup = output.match(/Backup: (.+)/)[1];
    assert.equal(await readFile(backup, 'utf8'), source);
    assert.deepEqual(JSON.parse(await readFile(registry, 'utf8')), [{ ...original, incidentHubProjectId: 'health-1' }]);
    assert.doesNotMatch(await run(['--apply']), /Backup:/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
