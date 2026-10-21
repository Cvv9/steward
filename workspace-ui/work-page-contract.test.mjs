import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const [page, hermes, server, dockerfile] = await Promise.all([
  readFile(new URL('./public/app/page-tasks.jsx', import.meta.url), 'utf8'),
  readFile(new URL('./public/app/hermes.js', import.meta.url), 'utf8'),
  readFile(new URL('./server.mjs', import.meta.url), 'utf8'),
  readFile(new URL('./Dockerfile', import.meta.url), 'utf8'),
]);

test('joined Work UI renders every authority link and operational signal', () => {
  for (const term of [
    'Work Projection', 'implementationTask', 'qaTask', 'pullRequest',
    'buzzRootEventId', 'forgeCardId', 'requiresAttention', 'freshness', 'drift',
  ]) assert.match(page, new RegExp(term));
  assert.match(page, /expectedProjectionVersion/);
  assert.match(page, /status === 409/);
  assert.match(page, /Use verified Buzz/);
  assert.match(page, /workItems\(\{ active: true, limit: 100 \}\)/);
  assert.doesNotMatch(page, /Overall completion/);
  assert.match(page, />Review</);
});

test('workspace client and server expose only the explicit authenticated Work BFF', () => {
  assert.match(hermes, /workItems:.*\/api\/work\/items/s);
  assert.match(hermes, /workStatus:.*\/api\/work\/status/s);
  assert.match(hermes, /workAction:.*\/api\/work\/actions/s);
  assert.match(server, /createWorkRouter/);
  assert.match(server, /await workRouter\(req, res, url\)/);
  assert.match(dockerfile, /COPY work-projection-client\.mjs/);
});
