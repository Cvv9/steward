import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

const server = await readFile(new URL('./server.mjs', import.meta.url), 'utf8');

test('publishes the complete Claude and Codex subscription catalogs', () => {
  assert.match(server, /\['fable', 'opus', 'sonnet', 'haiku'\]/);
  assert.match(server, /gpt-5\.6-sol,gpt-5\.6-terra,gpt-5\.6-luna/);
  assert.match(server, /CLAUDE_CHAT_ALIASES\.map/);
  assert.match(server, /CODEX_ALIASES\.map/);
});

test('CLI prompt transport and admission are bounded and disconnect-aware', () => {
  assert.match(server, /PROVIDER_MAX_BODY_BYTES/);
  assert.match(server, /PROVIDER_CLI_MAX_QUEUE/);
  assert.match(server, /request aborted while queued/);
  assert.match(server, /runCommand\('codex', args, \{ stdin: prompt/);
  assert.match(server, /runCommand\('gemini', \['-p', ''\], \{ stdin: prompt/);
  assert.doesNotMatch(server, /runCommand\('gemini', \['-p', prompt\]/);
  assert.doesNotMatch(server, /'sh', \['-lc'/);
});

test('readiness probes are cached to avoid upstream work on every request', () => {
  assert.match(server, /READINESS_CACHE_MS/);
  assert.match(server, /server\.readinessCache/);
});
