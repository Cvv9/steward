import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import { listWorkProjection } from './work-projection-client.mjs';

const fresh = { derived: { freshness: { github: { available: true, stale: false }, steward: { available: true, stale: false } } } };

test('lists every Work Projection page with a server-held bearer', async (t) => {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, authorization: req.headers.authorization });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/work/status') {
      res.end(JSON.stringify({ sources: { github: { available: true, stale: false }, steward: { available: true, stale: false } } }));
    } else if (req.url.includes('cursor=')) {
      res.end(JSON.stringify({ items: [{ key: 'ticket:acme/app#2', projectionVersion: 'b'.repeat(64), ...fresh }], nextCursor: null }));
    } else {
      res.end(JSON.stringify({ items: [{ key: 'ticket:acme/app#1', projectionVersion: 'a'.repeat(64), ...fresh }], nextCursor: 'next-page' }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const items = await listWorkProjection({
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    token: 'read-secret',
  });
  assert.deepEqual(items.map((item) => item.key), ['ticket:acme/app#1', 'ticket:acme/app#2']);
  assert.equal(requests[2].url, '/api/work/items?limit=100&cursor=next-page');
  assert.ok(requests.every((request) => request.authorization === 'Bearer read-secret'));
});

test('fails closed on missing credentials and invalid upstream shapes', async () => {
  await assert.rejects(listWorkProjection({ baseUrl: '', token: '' }), /not configured/i);
  await assert.rejects(listWorkProjection({
    baseUrl: 'http://ledger',
    token: 'x',
    fetchImpl: async (url) => new Response(JSON.stringify(url.endsWith('/api/work/status') ? { sources: { github: { available: true }, steward: { available: true } } } : { items: {} }), { status: 200 }),
  }), /invalid/i);
  await assert.rejects(listWorkProjection({
    baseUrl: 'http://ledger', token: 'x',
    fetchImpl: async () => new Response(JSON.stringify({ sources: { github: { available: true, stale: false }, steward: { available: true, stale: false }, claims: { available: false, stale: true } } }), { status: 200 }),
  }), /stale or unavailable/i);
});
