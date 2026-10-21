import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'steward-setup-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  for (const dir of ['scripts', 'config', 'bin']) mkdirSync(path.join(root, dir));
  const repo = new URL('../', import.meta.url);
  for (const file of ['scripts/setup.sh', '.env.example', 'config/project-registry.example.json']) {
    cpSync(new URL(file, repo), path.join(root, file));
  }
  // Never start containers or make network calls; record only the effective model.
  writeFileSync(path.join(root, 'bin/docker'), `#!/usr/bin/env bash
if [ "$1 $2" = 'compose version' ]; then echo 2.30.0
elif [ "$1 $2" = 'compose config' ]; then printf '%s' "$STEWARD_MODEL" > effective-model
else exit 97
fi
`, {mode:0o755});
  const template=readFileSync(path.join(root, '.env.example'), 'utf8');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !template.includes(`\n${key}=`)));
  Object.assign(env, {PATH:`${root}/bin:${env.PATH}`, OPENAI_COMPATIBLE_BASE_URL:'http://host.docker.internal:9/v1',
    OPENAI_COMPATIBLE_API_KEY:'test-secret-key', GITHUB_TOKEN:'test-secret-github',
    STEWARD_MODEL:'dummy-model', STEWARD_REPOS:'octocat/Hello-World', STEWARD_UI_PORT:'18881'});
  return {root, env, run: () => spawnSync('bash', ['scripts/setup.sh', '--non-interactive', '--no-start'], {cwd:root,env,encoding:'utf8'})};
}

test('setup generates distinct secrets/registry, qualifies the model, and is idempotent', t => {
  const f=fixture(t); const r=f.run();
  assert.equal(r.status,0,r.stderr);
  assert.doesNotMatch(r.stdout+r.stderr,/test-secret-key|test-secret-github/);
  const before=readFileSync(path.join(f.root,'.env'),'utf8');
  for (const key of ['HERMES_PASSWORD','API_SERVER_KEY','PROVIDER_GATEWAY_API_KEY','STEWARD_CONTROL_API_TOKEN','STEWARD_APPROVAL_API_TOKEN','LEDGER_READ_TOKEN','PROJECT_INTELLIGENCE_READ_TOKEN','PROJECT_INTELLIGENCE_INGEST_TOKEN']) {
    assert.match(before,new RegExp(`^${key}='[a-f0-9]{64}'$`,'m'));
  }
  const secretLines=before.split('\n').filter(l=>/='[a-f0-9]{64}'$/.test(l));
  assert.equal(new Set(secretLines.map(l=>l.split('=')[1])).size,secretLines.length);
  assert.equal(readFileSync(path.join(f.root,'effective-model'),'utf8'),'openai-compatible/dummy-model');
  const registry=readFileSync(path.join(f.root,'config/project-registry.json'),'utf8');
  assert.deepEqual(JSON.parse(registry).projects['octocat-hello-world'].repos,['octocat/Hello-World']);
  assert.match(before, /^STEWARD_UI_PORT='18881'$/m);
  f.env.STEWARD_UI_PORT='19999';
  f.env.GITHUB_TOKEN='replacement-never-used';
  assert.equal(f.run().status,0);
  assert.equal(readFileSync(path.join(f.root,'.env'),'utf8'),before);
  assert.equal(readFileSync(path.join(f.root,'config/project-registry.json'),'utf8'),registry);
});

test('noninteractive setup fails clearly on required inputs without leaking others', t => {
  const f=fixture(t); delete f.env.GITHUB_TOKEN;
  const r=f.run(); assert.notEqual(r.status,0);
  assert.match(r.stderr,/GITHUB_TOKEN is required/);
  assert.doesNotMatch(r.stdout+r.stderr,/test-secret-key/);
});

test('setup treats dotenv as data and rejects malformed repositories', t => {
  const f=fixture(t); f.env.STEWARD_REPOS='owner/repo,invalid';
  const r=f.run(); assert.notEqual(r.status,0);
  assert.match(r.stderr,/owner\/name identifiers/);
  // Start fresh after the deliberate invalid input was safely persisted.
  rmSync(path.join(f.root,'.env'));
  f.env.STEWARD_REPOS='owner/repo'; f.env.GITHUB_TOKEN='$(touch INJECTION)';
  assert.equal(f.run().status,0);
  assert.match(readFileSync(path.join(f.root,'.env'),'utf8'),/GITHUB_TOKEN='\$\(touch INJECTION\)'/);
  assert.equal(existsSync(path.join(f.root,'INJECTION')),false);
});
