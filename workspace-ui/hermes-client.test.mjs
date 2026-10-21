import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

async function loadClient(fetch) {
  const source = await readFile(new URL('./public/app/hermes.js', import.meta.url), 'utf8');
  const window = {};
  vm.runInNewContext(source, { window, fetch, AbortController, TextDecoder, URLSearchParams });
  return window.HERMES;
}

test('API calls reject HTML success pages instead of passing malformed data to React', async () => {
  const client = await loadClient(async () => new Response('<!doctype html><title>Workspace</title>', {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  }));
  await assert.rejects(client.intelligenceOverview(), /Expected JSON from \/api\/project-intelligence\/overview/);
});

test('skills use the authenticated Hermes dashboard API', async () => {
  const calls = [];
  const client = await loadClient(async (url) => {
    calls.push(url);
    return new Response(JSON.stringify({ skills: [] }), { headers: { 'content-type': 'application/json' } });
  });
  await client.listSkills();
  assert.equal(calls[0], '/dash/api/skills?tab=installed&limit=200&summary=search');
});
