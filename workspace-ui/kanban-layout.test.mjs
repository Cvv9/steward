import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

const page = await readFile(new URL('./public/app/page-tasks.jsx', import.meta.url), 'utf8');
const styles = await readFile(new URL('./public/app/styles.css', import.meta.url), 'utf8');

test('Kanban presents granular Hermes statuses as five focused workflow lanes', () => {
  assert.match(page, /const KANBAN_LANES = \[/);
  assert.match(page, /statuses: \["triage", "todo"\]/);
  assert.match(page, /statuses: \["scheduled", "ready"\]/);
  assert.match(page, /statuses: \["running"\]/);
  assert.match(page, /KANBAN_LANES\.map/);
});

test('completed tasks open in an independent searchable archive', () => {
  assert.match(page, /aria-controls="completed-task-archive"/);
  assert.match(page, /id="completed-task-archive"/);
  assert.match(page, /placeholder="Search completed tasks…"/);
  assert.match(page, /setShowDone\(true\)/);
  assert.match(page, /setShowDone\(false\)/);
});

test('active board uses a responsive grid without horizontal scrolling', () => {
  assert.match(styles, /\.board \{[^}]*grid-template-columns: repeat\(5, minmax\(0, 1fr\)\)/);
  assert.doesNotMatch(styles, /\.board \{[^}]*overflow-x:\s*auto/);
  assert.match(styles, /@media \(max-width: 820px\) \{[\s\S]*?\.board \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); \}/);
  assert.match(styles, /@media \(max-width: 560px\) \{[\s\S]*?\.board \{ grid-template-columns: 1fr; \}/);
});
