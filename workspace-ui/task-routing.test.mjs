import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

const hermes = await readFile(new URL('./public/app/hermes.js', import.meta.url), 'utf8');

test('Kanban probes native Hermes tasks and the legacy Claude task store', () => {
  assert.match(hermes, /taskCount\("\/api\/hermes-tasks"\)/);
  assert.match(hermes, /taskCount\("\/api\/claude-tasks"\)/);
  assert.match(hermes, /listTasks: async .*await taskBase\(\)/);
  assert.match(hermes, /createTask: async .*await taskBase\(\)/);
  assert.match(hermes, /updateTask: async .*await taskBase\(\)/);
});
