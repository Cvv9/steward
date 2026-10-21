import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('registers the Project Intelligence route, page, and same-origin clients', async () => {
  const [index, app, client, page] = await Promise.all([
    readFile(new URL('./public/index.html', import.meta.url), 'utf8'),
    readFile(new URL('./public/app/app.jsx', import.meta.url), 'utf8'),
    readFile(new URL('./public/app/hermes.js', import.meta.url), 'utf8'),
    readFile(new URL('./public/app/page-project-intelligence.jsx', import.meta.url), 'utf8'),
  ]);
  assert.match(index, /page-project-intelligence\.jsx/);
  assert.match(app, /id: "intelligence", label: "Project Intelligence"/);
  assert.match(client, /\/api\/project-intelligence\/query/);
  assert.match(page, /role="tablist"/);
  assert.match(page, /Systems portfolio/);
  assert.match(page, /Evidence relationships/);
  assert.match(page, /Layered project topology/);
  assert.doesNotMatch(page, /slice\(0, 16\)/);
  assert.match(page, /HERMES\.createTask/);
  assert.match(page, /const repositorySummary = overview\?\.repositories \|\| \{\}/);
  assert.match(page, /Scoped to \{result\.scope\.inferredProject\.name\}/);
  assert.match(page, /const sourceSummary = overview\?\.sources \|\| \{\}/);
  assert.doesNotMatch(page, /overview\?\.(repositories|sources)\.[a-z]/);
  assert.match(page, /const repositories = overview\.repositories \|\| \{\}/);
  assert.match(page, /const repositoryRows = overview\.repositoryRows \|\| \[\]/);
  assert.doesNotMatch(page, /overview\.(repositories|sources)\.[a-z]/);
  assert.doesNotMatch(page, /overview\.(repositoryRows|sourceRows)\.map/);
  assert.doesNotMatch(page, /PROJECT_INTELLIGENCE_READ_TOKEN|PROVIDER_GATEWAY_API_KEY/);
});

test('advanced route cards remain keyboard-accessible controls', async () => {
  const [page, app] = await Promise.all([
    readFile(new URL('./public/app/page-advanced.jsx', import.meta.url), 'utf8'),
    readFile(new URL('./public/app/app.jsx', import.meta.url), 'utf8'),
  ]);
  assert.match(page, /<button type="button" className="card advanced-card"/);
  assert.doesNotMatch(page, /<div className="card"[^>]+onClick/);
  assert.match(app, /concat\("settings", \[\.\.\.HIDDEN_ROUTES\]\)/);
});

test('freshness tables remain internally scrollable on narrow screens', async () => {
  const [page, styles] = await Promise.all([
    readFile(new URL('./public/app/page-project-intelligence.jsx', import.meta.url), 'utf8'),
    readFile(new URL('./public/app/styles-ext.css', import.meta.url), 'utf8'),
  ]);
  assert.match(page, /className="grid pi-freshness-grid"/);
  assert.match(styles, /\.pi-freshness-grid > \.card \{ min-width: 0; \}/);
});
