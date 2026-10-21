import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import { createWorkRouter } from './work-projection-client.mjs';

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function fixture(t, { auth = true, timeoutMs = 1000, upstreamHandler } = {}) {
  const upstreamRequests = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    upstreamRequests.push({ url: req.url, method: req.method, authorization: req.headers.authorization, body: Buffer.concat(chunks).toString('utf8') });
    if (upstreamHandler) return upstreamHandler(req, res, upstreamRequests.at(-1));
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ items: [], status: 'ok' }));
  });
  const upstreamUrl = await listen(upstream);
  const router = createWorkRouter({
    authCheck: async () => auth,
    ledgerUrl: upstreamUrl,
    ledgerToken: 'ledger-secret',
    stewardUrl: upstreamUrl,
    stewardToken: 'action-secret',
    timeoutMs,
  });
  const app = http.createServer(async (req, res) => {
    const handled = await router(req, res, new URL(req.url, 'http://workspace'));
    if (!handled) { res.statusCode = 404; res.end(); }
  });
  const baseUrl = await listen(app);
  t.after(() => {
    upstream.closeAllConnections(); upstream.close();
    app.closeAllConnections(); app.close();
  });
  return { baseUrl, upstreamRequests };
}

test('Work BFF denies unauthenticated requests before touching an upstream', async (t) => {
  const f = await fixture(t, { auth: false });
  const response = await fetch(`${f.baseUrl}/api/work/items`);
  assert.equal(response.status, 401);
  assert.deepEqual(f.upstreamRequests, []);
});

test('Work BFF exposes only explicit read routes with its server-held Ledger bearer', async (t) => {
  const f = await fixture(t);
  assert.equal((await fetch(`${f.baseUrl}/api/work/items?active=true&phase=triage&limit=20&ignored=secret`)).status, 200);
  assert.equal((await fetch(`${f.baseUrl}/api/work/items/${encodeURIComponent('ticket:acme/app#7')}`)).status, 200);
  assert.equal((await fetch(`${f.baseUrl}/api/work/status`)).status, 200);
  assert.deepEqual(f.upstreamRequests.map((request) => request.url), [
    '/api/work/items?active=true&phase=triage&limit=20',
    `/api/work/items/${encodeURIComponent('ticket:acme/app#7')}`,
    '/api/work/status',
  ]);
  assert.ok(f.upstreamRequests.every((request) => request.authorization === 'Bearer ledger-secret'));
});

test('Work BFF validates mutation versions, blocks privileged UI actions, and preserves conflicts', async (t) => {
  const f = await fixture(t, {
    upstreamHandler(req, res) {
      res.statusCode = 409;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ error: 'refresh first', code: 'stale_projection' }));
    },
  });
  const post = (body) => fetch(`${f.baseUrl}/api/work/actions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal((await post({ action: 'cancel' })).status, 400);
  assert.equal((await post({ action: 'approve', expectedProjectionVersion: 'a'.repeat(64) })).status, 403);
  const input = {
    actionId: 'workspace:cancel:12345678',
    action: 'cancel',
    workItemKey: 'ticket:acme/app#7',
    taskId: 'STW-7',
    expectedProjectionVersion: 'a'.repeat(64),
    reason: 'No longer needed',
    source: { kind: 'forge' },
  };
  const stale = await post(input);
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { error: 'refresh first', code: 'stale_projection' });
  assert.equal(f.upstreamRequests.length, 1);
  assert.equal(f.upstreamRequests[0].url, '/integrations/steward/v1/work-actions');
  assert.equal(f.upstreamRequests[0].authorization, 'Bearer action-secret');
  assert.deepEqual(JSON.parse(f.upstreamRequests[0].body), input);
});

test('Work BFF converts upstream timeouts to a bounded 503', async (t) => {
  const f = await fixture(t, {
    timeoutMs: 20,
    upstreamHandler() {},
  });
  const response = await fetch(`${f.baseUrl}/api/work/status`);
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /timed out/i);
});

test('evidence requires the existing session and never sends a browser credential upstream', async (t) => {
  const f = await fixture(t, { auth: false });
  assert.equal((await fetch(`${f.baseUrl}/work/evidence/STW-20261009-AABBCCDD`)).status, 401);
  assert.equal(f.upstreamRequests.length, 0);
});
test('evidence is a read-only bounded patch preview with the complete content digest', async (t) => {
  const f = await fixture(t, { upstreamHandler(req, res) {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ task: { id: 'STW-20261009-AABBCCDD', status: 'awaiting_approval', approval: { id: 'D-1234567890', diff: '<script>literal</script>', contentDigest: 'abc' } } }));
  } });
  const response = await fetch(`${f.baseUrl}/work/evidence/STW-20261009-AABBCCDD`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/plain/);
  assert.match(response.headers.get('cache-control'), /no-store/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.match(await response.text(), /bounded.*\n[\s\S]*Complete publication tree digest: abc/);
  assert.equal(f.upstreamRequests[0].authorization, 'Bearer action-secret');
  assert.equal(f.upstreamRequests[0].method, 'GET');
  assert.equal((await fetch(`${f.baseUrl}/work/evidence/STW-20261009-AABBCCDD`, { method: 'POST' })).status, 404);
});
