import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

import { HermesClient } from "./hermes-client.mjs";

test("a scoped API run resolves each Hermes tool prompt after Steward approval", async () => {
  let approvalBody = null;
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer api-token");
    if (req.method === "POST" && req.url === "/v1/runs") {
      assert.equal(req.headers["x-hermes-session-key"], "agent:main:test");
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ run_id: "run_test" }));
      return;
    }
    if (req.method === "GET" && req.url === "/v1/runs/run_test/events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ event: "approval.request", run_id: "run_test", command: "safe check" })}\n\n`);
      const until = Date.now() + 2_000;
      while (!approvalBody && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 5));
      res.write(`data: ${JSON.stringify({ event: "message.delta", delta: "done" })}\n\n`);
      res.write(`data: ${JSON.stringify({ event: "run.completed", output: "final" })}\n\n`);
      res.end();
      return;
    }
    if (req.method === "POST" && req.url === "/v1/runs/run_test/approval") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      approvalBody = JSON.parse(raw);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ resolved: 1 }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    const client = new HermesClient({ baseUrl: "http://unused", password: "unused", apiBaseUrl: `http://127.0.0.1:${address.port}`, apiToken: "api-token" });
    const output = await client.run({ sessionKey: "agent:main:test", message: "work", approveTools: true });
    assert.equal(output, "final");
    assert.deepEqual(approvalBody, { choice: "once" });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
