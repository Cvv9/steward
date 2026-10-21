import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

import { WorkProjectionClient } from "./work-projection-client.mjs";

async function serve(handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

test("WorkProjectionClient encodes refs and keeps its bearer in the request", async (t) => {
  let request;
  const f = await serve((req, res) => {
    request = { url: req.url, authorization: req.headers.authorization };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ key: "ticket:acme/app#7", projectionVersion: "a".repeat(64) }));
  });
  t.after(() => f.server.close());
  const client = new WorkProjectionClient({ baseUrl: f.baseUrl, token: "super-secret", timeoutMs: 1000 });

  const item = await client.get("ticket:acme/app#7");
  assert.equal(item.key, "ticket:acme/app#7");
  assert.equal(request.url, `/api/work/items/${encodeURIComponent("ticket:acme/app#7")}`);
  assert.equal(request.authorization, "Bearer super-secret");
});

test("WorkProjectionClient returns bounded errors without leaking its token", async (t) => {
  const f = await serve((_req, res) => {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  t.after(() => f.server.close());
  const client = new WorkProjectionClient({ baseUrl: f.baseUrl, token: "do-not-leak", timeoutMs: 1000 });

  await assert.rejects(client.get("ticket:acme/app#999"), (error) => {
    assert.equal(error.statusCode, 404);
    assert.match(error.message, /not found/i);
    assert.doesNotMatch(error.message, /do-not-leak/);
    return true;
  });
});

test("WorkProjectionClient aborts a stalled request", async (t) => {
  const f = await serve(() => {});
  t.after(() => { f.server.closeAllConnections(); f.server.close(); });
  const client = new WorkProjectionClient({ baseUrl: f.baseUrl, token: "token", timeoutMs: 10 });
  await assert.rejects(client.get("ticket:acme/app#7"), /timed out/i);
});
