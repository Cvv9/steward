import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('Incident Hub dashboard actions wrap instead of overflowing narrow screens', async () => {
  const [page, styles] = await Promise.all([
    readFile(new URL('./public/app/page-dashboard.jsx', import.meta.url), 'utf8'),
    readFile(new URL('./public/app/styles.css', import.meta.url), 'utf8'),
  ]);
  assert.match(page, /className="card incident-hub-overview"/);
  assert.match(page, /className="flex incident-hub-actions"/);
  assert.match(styles, /\.incident-hub-overview \.card-head \{[^}]*flex-direction: column/);
  assert.match(styles, /\.incident-hub-actions \{[^}]*flex-wrap: wrap/);
});
