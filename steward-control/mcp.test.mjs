import { OPERATOR_APPROVAL } from "./control.mjs";
import assert from "node:assert/strict";
import test from "node:test";

import { handleMcp } from "./mcp.mjs";

test("MCP advertises the Steward task control tools", async () => {
  const response = await handleMcp({}, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
  });
  assert.equal(response.jsonrpc, "2.0");
  assert.ok(response.result.tools.some((tool) => tool.name === "steward_submit_task"));
  assert.ok(response.result.tools.some((tool) => tool.name === "steward_list_tasks"));
  assert.ok(response.result.tools.some((tool) => tool.name === "steward_approve_task"));
  assert.ok(response.result.tools.some((tool) => tool.name === "steward_cancel_task"));
  assert.ok(response.result.tools.some((tool) => tool.name === "steward_apply_work_action"));
});

test("MCP structured work actions delegate with the authenticated credential", async () => {
  const calls = [];
  const service = {
    async apply(input, credential) {
      calls.push({ input, credential });
      return { actionId: input.actionId, status: "applied" };
    },
  };
  const input = {
    actionId: "action-12345678",
    action: "cancel",
    workItemKey: "ticket:acme/app#7",
    taskId: "STW-7",
    expectedProjectionVersion: "a".repeat(64),
    reason: "no longer needed",
    source: { kind: "api" },
  };
  const response = await handleMcp({}, {
    jsonrpc: "2.0",
    id: 12,
    method: "tools/call",
    params: { name: "steward_apply_work_action", arguments: input },
  }, { identity: "credential:control-api", canApprove: false }, service);
  assert.deepEqual(calls, [{ input, credential: { identity: "credential:control-api", canApprove: false } }]);
  assert.equal(JSON.parse(response.result.content[0].text).status, "applied");
});

test("MCP task discovery returns bounded safe summaries", async () => {
  const manager = {
    store: {
      list: () => [
        { id: "STW-1", status: "running", repositories: ["acme/app"], instruction: "private", audit: [{ detail: "private" }], createdAt: "2026-08-30T08:00:00.000Z" },
        { id: "STW-2", status: "queued", repositories: ["acme/other"], instruction: "private", createdAt: "2026-08-30T09:00:00.000Z" },
      ],
    },
  };
  const response = await handleMcp(manager, {
    jsonrpc: "2.0",
    id: 11,
    method: "tools/call",
    params: { name: "steward_list_tasks", arguments: { status: "running", repository: "acme/app", limit: 10 } },
  }, { identity: "credential:control-api", canApprove: false });
  const page = JSON.parse(response.result.content[0].text);
  assert.deepEqual(page.tasks.map((task) => task.id), ["STW-1"]);
  assert.equal("instruction" in page.tasks[0], false);
  assert.equal("audit" in page.tasks[0], false);
});

test("MCP task submission delegates to the manager", async () => {
  const calls = [];
  const manager = {
    async submit(input) {
      calls.push(input);
      return { id: "STW-20260723-01020304", status: "queued" };
    },
  };
  const response = await handleMcp(manager, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "steward_submit_task",
      arguments: { instruction: "run tests", actor: "codex" },
    },
  }, { identity: "credential:control-api", canApprove: false });
  assert.deepEqual(calls, [{
    source: "agent-api",
    actor: "credential:control-api (codex)",
    instruction: "run tests",
  }]);
  assert.match(response.result.content[0].text, /STW-20260723-01020304/);
});

test("MCP approve and steer are refused without approval authority", async () => {
  const calls = [];
  const manager = {
    async applyAction(...args) {
      calls.push(args);
      return { id: "STW-20260723-01020304", status: "queued" };
    },
  };
  const call = (name, args) => handleMcp(manager, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name, arguments: args },
  }, { identity: "credential:control-api", canApprove: false });

  const approve = await call("steward_approve_task", { task_id: "STW-20260723-01020304" });
  const steer = await call("steward_steer_task", { task_id: "STW-20260723-01020304", instruction: "push it" });

  assert.equal(approve.result.isError, true);
  assert.match(approve.result.content[0].text, /approval credential/i);
  assert.equal(steer.result.isError, true);
  assert.match(steer.result.content[0].text, /approval credential/i);
  assert.deepEqual(calls, []);
});

test("MCP approve delegates with the approval credential and its derived actor", async () => {
  const calls = [];
  const manager = {
    async applyAction(...args) {
      calls.push(args);
      return { id: "STW-20260723-01020304", status: "queued" };
    },
  };
  const response = await handleMcp(manager, {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "steward_approve_task",
      arguments: { task_id: "STW-20260723-01020304", note: "ship it", actor: "codex" },
    },
  }, { identity: "credential:approval-api", canApprove: true });

  assert.equal(response.result.isError, undefined);
  assert.deepEqual(calls, [[
    "approve",
    "STW-20260723-01020304",
    "ship it",
    "credential:approval-api (codex)",
    { via: "mcp", [OPERATOR_APPROVAL]: true },
  ]]);
});
