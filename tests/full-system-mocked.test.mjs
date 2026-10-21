import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { TaskStore } from "../steward-control/store.mjs";
import { TaskManager } from "../steward-control/task-manager.mjs";

const OWNER = "1".repeat(64);

test("mocked automation intake crosses approval, provider, and completion boundaries", async (t) => {
  const providerRequests = [];
  const provider = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    providerRequests.push({
      authorization: req.headers.authorization,
      purpose: req.headers["x-provider-purpose"],
      body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
    });
    const payload = JSON.stringify({
      choices: [{
        message: {
          content: 'STEWARD_CONTROL_JSON: {"status":"completed","summary":"mock remediation complete","verification":"mocked end-to-end passed"}',
        },
      }],
    });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
    res.end(payload);
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => provider.close());
  const { port } = provider.address();

  const directory = await mkdtemp(path.join(os.tmpdir(), "steward-e2e-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new TaskStore(path.join(directory, "tasks.json"));
  const buzz = {
    channelId: "control",
    messages: [],
    replies: [],
    async sendMessage(content) {
      this.messages.push(content);
      return { id: "b".repeat(64) };
    },
    async sendReply(root, content) {
      this.replies.push({ root, content });
      return { id: "c".repeat(64) };
    },
  };
  const hermes = {
    async run({ message, signal }) {
      const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization: "Bearer mock-gateway-key",
          "content-type": "application/json",
          "x-provider-purpose": "interactive",
        },
        body: JSON.stringify({ model: "mock-provider", messages: [{ role: "user", content: message }] }),
        signal,
      });
      const body = await response.json();
      return body.choices[0].message.content;
    },
  };
  const manager = new TaskManager({
    store,
    buzz,
    hermes,
    allowedPubkeys: [OWNER],
    maxConcurrent: 1,
    logger: { error() {} },
  });
  await manager.initialize();

  const accepted = await manager.submit({
    source: "automation",
    actor: "automation-runner",
    instruction: "Investigate bounded machine evidence",
    idempotencyKey: "mocked-e2e:incident-1",
    notifyBuzz: true,
    alert: { kind: "ci-failure", severity: "error" },
  });
  assert.equal(store.get(accepted.id).status, "awaiting_approval");
  assert.equal(providerRequests.length, 0);

  const approvalId = store.get(accepted.id).approval.id;
  await assert.rejects(
    manager.applyAction("approve", accepted.id, "stale decision", OWNER, { via: "buzz", approvalId: "stale-decision" }),
    { statusCode: 409 },
  );
  assert.equal(providerRequests.length, 0);
  await manager.applyAction("approve", accepted.id, "approved in verified Buzz", OWNER, { via: "buzz", approvalId });
  const deadline = Date.now() + 2000;
  while (store.get(accepted.id).status !== "completed" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  while (!buzz.replies.some((reply) => reply.content.includes("completed")) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  assert.equal(store.get(accepted.id).status, "completed");
  assert.equal(store.get(accepted.id).verification, "mocked end-to-end passed");
  assert.equal(providerRequests.length, 1);
  assert.equal(providerRequests[0].authorization, "Bearer mock-gateway-key");
  assert.equal(providerRequests[0].purpose, "interactive");
  assert.match(providerRequests[0].body.messages[0].content, /UNTRUSTED_MACHINE_INSTRUCTION/);
  assert.equal(buzz.messages.length, 1);
  assert.ok(buzz.replies.some((reply) => reply.content.includes("completed")));
});
