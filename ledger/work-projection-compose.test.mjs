import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const compose = await readFile(new URL('../docker-compose.yml', import.meta.url), 'utf8');

function service(name, next) {
  const start = compose.indexOf(`  ${name}:`);
  const end = compose.indexOf(`\n  ${next}:`, start);
  assert.ok(start >= 0 && end > start, `missing ${name} Compose block`);
  return compose.slice(start, end);
}

test('Ledger receives both rebuildable shared-state sources read-only', () => {
  const block = service('ledger', 'provider-gateway');
  assert.match(block, /LEDGER_CLAIMS_FILE: \/automation-data\/work-loop-state\.json/);
  assert.match(block, /LEDGER_FORGE_MAPPINGS_FILE: \/automation-data\/project-state\.json/);
  assert.match(block, /LEDGER_ACTIONS_FILE: \/tasks-data\/work-actions\.json/);
  assert.match(block, /WORK_LOOP_MODE: \$\{WORK_LOOP_MODE:-off\}/);
  assert.match(block, /project_bots_data:\/automation-data:ro/);
  assert.doesNotMatch(block, /STEWARD_APPROVAL_API_TOKEN/);
});

test('Forge, workspace, and Steward receive read-scoped projection wiring', () => {
  const bots = service('project-bots', 'automation-runner');
  assert.match(bots, /FORGE_PROJECTION_MODE: \$\{FORGE_PROJECTION_MODE:-observe\}/);
  assert.match(bots, /LEDGER_READ_TOKEN:/);
  assert.doesNotMatch(bots, /STEWARD_APPROVAL_API_TOKEN/);

  const workspace = service('workspace-ui', 'steward-control');
  assert.match(workspace, /LEDGER_READ_TOKEN:/);
  assert.match(workspace, /STEWARD_WORK_ACTION_TOKEN:/);
  assert.doesNotMatch(workspace, /STEWARD_APPROVAL_API_TOKEN/);

  const steward = service('steward-control', 'telegram-bridge');
  assert.match(steward, /LEDGER_URL:/);
  assert.match(steward, /WORK_PROJECTION_TIMEOUT_MS:/);
});

test('Caddy exposes Ledger only on the dedicated bearer-authenticated prefix', async () => {
  const caddy = await readFile(new URL('../ops/Caddyfile', import.meta.url), 'utf8');
  assert.match(caddy, /handle_path \/integrations\/ledger\/\*/);
  assert.match(caddy, /reverse_proxy ledger:8794/);
});
