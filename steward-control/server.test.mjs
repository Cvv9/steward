import assert from "node:assert/strict";
import test from "node:test";

process.env.BUZZ_STEWARD_WORKFLOW_TOKEN = "workflow-test-token";
process.env.STEWARD_CONTROL_API_TOKEN = "api-test-token";
process.env.STEWARD_CONTROL_READ_TOKEN = "read-test-token";
process.env.STEWARD_APPROVAL_API_TOKEN = "approval-test-token";

const { createControlServer, verifyBuzzWorkAction, validateReadCredential } = await import("./server.mjs");

const TASK_ID = "STW-20260723-01020304";

test("Buzz work-action provenance binds signer, command, thread task, and detail", async () => {
  const rootEventId = "b".repeat(64);
  const eventId = "c".repeat(64);
  const signer = "d".repeat(64);
  const manager = {
    allowedPubkeys: new Set([signer]),
    store: {
      byRoot: () => ({ id: TASK_ID }),
      byEvent: () => null,
    },
  };
  const buzz = {
    async verifiedCommand() {
      return { event: { id: eventId, pubkey: signer, content: `/steward approve ${TASK_ID} release it` }, rootEventId };
    },
  };

  assert.deepEqual(await verifyBuzzWorkAction({ buzz, manager, eventId, expected: { action: "approve", taskId: TASK_ID, detail: "release it" } }), { actor: signer, rootEventId });
  await assert.rejects(verifyBuzzWorkAction({ buzz, manager: { ...manager, allowedPubkeys: new Set() }, eventId, expected: { action: "approve", taskId: TASK_ID, detail: "release it" } }), (error) => error.code === "buzz_author_unauthorized");
  await assert.rejects(verifyBuzzWorkAction({ buzz, manager, eventId, expected: { action: "cancel", taskId: TASK_ID, detail: "release it" } }), (error) => error.code === "buzz_command_mismatch");
  const wrongTaskBuzz = { async verifiedCommand() { return { event: { id: eventId, pubkey: signer, content: "/steward approve STW-20260723-FFFFFFFF release it" }, rootEventId }; } };
  await assert.rejects(verifyBuzzWorkAction({ buzz: wrongTaskBuzz, manager, eventId, expected: { action: "approve", taskId: TASK_ID, detail: "release it" } }), (error) => error.code === "buzz_task_mismatch");
  await assert.rejects(verifyBuzzWorkAction({ buzz, manager: { ...manager, store: { ...manager.store, byRoot: () => ({ id: "STW-20260723-EEEEEEEE" }) } }, eventId, expected: { action: "approve", taskId: TASK_ID, detail: "release it" } }), (error) => error.code === "buzz_thread_mismatch");
});

async function fixture(create = createControlServer, registryCleanupManager, workActionService) {
  const tasks = new Map();
  const actions = [];
  let releaseBuzz;
  const manager = {
    active: new Map(),
    queue: [],
    store: {
      get(id) {
        return tasks.get(id) || null;
      },
      list() {
        return [...tasks.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      },
    },
    async initialize() {},
    async handleBuzzEvent() {
      return new Promise((resolve) => {
        releaseBuzz = resolve;
      });
    },
    async submit(input) {
      const task = {
        id: TASK_ID,
        status: "queued",
        source: input.source,
        actor: input.actor,
        instruction: input.instruction,
        mode: input.mode,
        autonomy: input.autonomy ?? null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        audit: [],
      };
      tasks.set(task.id, task);
      return task;
    },
    async applyAction(action, taskId, detail, actor, event = {}) {
      actions.push({ action, taskId, detail, actor, event });
      return { id: taskId, status: "accepted" };
    },
  };
  const { server } = await create({
    manager,
    ...(registryCleanupManager ? { registryCleanupManager } : {}),
    ...(workActionService ? { workActionService } : {}),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    manager,
    tasks,
    actions,
    releaseBuzz: () => releaseBuzz?.({ ok: true }),
    close: () => new Promise((resolve) => server.close(resolve)),
    action: (name, token, body = {}) => fetch(`${baseUrl}/integrations/steward/v1/tasks/${TASK_ID}/${name}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  };
}

test("structured work actions expose durable receipts and explicit conflict codes", async () => {
  const calls = [];
  const receipt = { actionId: "action-12345678", status: "applied", taskId: TASK_ID };
  const workActionService = {
    async apply(input, credential) {
      calls.push({ input, credential });
      if (input.expectedProjectionVersion === "f".repeat(64)) {
        throw Object.assign(new Error("Work Projection changed"), { statusCode: 409, code: "stale_projection" });
      }
      return receipt;
    },
    getReceipt(actionId) {
      return actionId === receipt.actionId ? receipt : null;
    },
  };
  const app = await fixture(createControlServer, undefined, workActionService);
  try {
    const url = `${app.baseUrl}/integrations/steward/v1/work-actions`;
    assert.equal((await fetch(url, { method: "POST" })).status, 401);
    const headers = { authorization: "Bearer api-test-token", "content-type": "application/json" };
    const accepted = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ actionId: receipt.actionId, action: "submit", expectedProjectionVersion: "e".repeat(64) }),
    });
    assert.equal(accepted.status, 202);
    assert.deepEqual(await accepted.json(), receipt);
    assert.equal(calls[0].credential.identity, "credential:control-api");

    const loaded = await fetch(`${url}/${receipt.actionId}`, { headers });
    assert.equal(loaded.status, 200);
    assert.deepEqual(await loaded.json(), receipt);
    assert.equal((await fetch(`${url}/missing-action`, { headers })).status, 404);

    const stale = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ actionId: "action-87654321", expectedProjectionVersion: "f".repeat(64) }),
    });
    assert.equal(stale.status, 409);
    assert.deepEqual(await stale.json(), { error: "Work Projection changed", code: "stale_projection" });
  } finally {
    await app.close();
  }
});

test("registry cleanup plans use the control token but exact approval uses the approval token", async () => {
  const operation = {
    id: `rc_${"a".repeat(24)}`,
    status: "awaiting_approval",
    planDigest: "b".repeat(64),
  };
  const calls = [];
  const registryCleanupManager = {
    async initialize() {},
    list: () => [operation],
    get: () => operation,
    async createPlan(input) { calls.push(["plan", input]); return operation; },
    async approve(input) { calls.push(["approve", input]); return { ...operation, status: "completed" }; },
  };
  const app = await fixture(createControlServer, registryCleanupManager);
  try {
    const headers = { authorization: "Bearer api-test-token", "content-type": "application/json" };
    const planned = await fetch(`${app.baseUrl}/integrations/steward/v1/registry-cleanups`, {
      method: "POST",
      headers,
      body: JSON.stringify({ registryId: "/subscriptions/example" }),
    });
    assert.equal(planned.status, 201);
    const denied = await fetch(`${app.baseUrl}/integrations/steward/v1/registry-cleanups/${operation.id}/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ planDigest: operation.planDigest }),
    });
    assert.equal(denied.status, 403);
    const approved = await fetch(`${app.baseUrl}/integrations/steward/v1/registry-cleanups/${operation.id}/approve`, {
      method: "POST",
      headers: { authorization: "Bearer approval-test-token", "content-type": "application/json" },
      body: JSON.stringify({ planDigest: operation.planDigest }),
    });
    assert.equal(approved.status, 200);
    assert.deepEqual(calls.map(([kind]) => kind), ["plan", "approve"]);
    assert.match(calls[1][1].actor, /^credential:approval-api/);
  } finally {
    await app.close();
  }
});

test("health is public while task APIs require a bearer token", async () => {
  const app = await fixture();
  try {
    assert.equal((await fetch(`${app.baseUrl}/health`)).status, 200);
    assert.equal((await fetch(`${app.baseUrl}/integrations/steward/health`)).status, 200);
    assert.equal((await fetch(`${app.baseUrl}/integrations/steward/v1/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ instruction: "test" }),
    })).status, 401);

    const accepted = await fetch(`${app.baseUrl}/integrations/steward/v1/tasks`, {
      method: "POST",
      headers: {
        authorization: "Bearer api-test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ instruction: "run smoke test", actor: "test-agent" }),
    });
    assert.equal(accepted.status, 202);
    assert.equal((await accepted.json()).id, "STW-20260723-01020304");
    assert.equal(app.tasks.get("STW-20260723-01020304").source, "agent-api");
  } finally {
    await app.close();
  }
});

test("the submit endpoint forwards the requested mode and defaults to none", async () => {
  const app = await fixture();
  try {
    const submit = (body) => fetch(`${app.baseUrl}/integrations/steward/v1/tasks`, {
      method: "POST",
      headers: { authorization: "Bearer api-test-token", "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    await submit({ instruction: "estimate the incident", mode: "triage" });
    assert.equal(app.tasks.get(TASK_ID).mode, "triage");

    await submit({ instruction: "run smoke test" });
    assert.equal(app.tasks.get(TASK_ID).mode, undefined);
  } finally {
    await app.close();
  }
});

test("the submit endpoint forwards an autonomy request and defaults it to null", async () => {
  const app = await fixture();
  try {
    const submit = (body) => fetch(`${app.baseUrl}/integrations/steward/v1/tasks`, {
      method: "POST",
      headers: { authorization: "Bearer api-test-token", "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    await submit({ instruction: "Restart the incident hub collector service", autonomy: { action: "restart-service", service: "incidentHub" } });
    assert.deepEqual(app.tasks.get(TASK_ID).autonomy, { action: "restart-service", service: "incidentHub" });

    await submit({ instruction: "run smoke test" });
    assert.equal(app.tasks.get(TASK_ID).autonomy, null);
  } finally {
    await app.close();
  }
});

test("an external approve cannot inject via 'policy'; the entrypoint overwrites it", async () => {
  const app = await fixture();
  try {
    const res = await fetch(`${app.baseUrl}/integrations/steward/v1/tasks/${TASK_ID}/approve`, {
      method: "POST",
      headers: { authorization: "Bearer approval-test-token", "content-type": "application/json" },
      body: JSON.stringify({ via: "policy", internal: true, note: "forged" }),
    });
    assert.equal(res.status, 202);
    // The REST entrypoint hardcodes its own via and never reads it from the
    // body, so a caller-supplied "policy" is overwritten with "rest" and no
    // internal marker is ever set on an external command.
    assert.equal(app.actions.length, 1);
    assert.equal(app.actions[0].event.via, "rest");
    assert.equal(app.actions[0].event.internal, undefined);
  } finally {
    await app.close();
  }
});

test("the submit token cannot approve or steer", async () => {
  const app = await fixture();
  try {
    assert.equal((await app.action("approve", "api-test-token")).status, 403);
    assert.equal((await app.action("steer", "api-test-token", { instruction: "push it" })).status, 403);
    assert.equal((await app.action("approve", "not-a-real-token")).status, 401);
    assert.deepEqual(app.actions, []);
  } finally {
    await app.close();
  }
});

test("the approval token approves and steers", async () => {
  const app = await fixture();
  try {
    assert.equal((await app.action("approve", "approval-test-token", { note: "ship it" })).status, 202);
    assert.equal((await app.action("steer", "approval-test-token", { instruction: "narrow the scope" })).status, 202);

    assert.deepEqual(app.actions.map((entry) => entry.action), ["approve", "steer"]);
    assert.deepEqual(app.actions.map((entry) => entry.detail), ["ship it", "narrow the scope"]);
    assert.ok(app.actions.every((entry) => entry.event.via === "rest"));
  } finally {
    await app.close();
  }
});

test("deny and cancel still accept the submit token", async () => {
  const app = await fixture();
  try {
    assert.equal((await app.action("deny", "api-test-token", { reason: "not now" })).status, 202);
    assert.equal((await app.action("cancel", "api-test-token", { reason: "obsolete" })).status, 202);
    assert.deepEqual(app.actions.map((entry) => entry.action), ["deny", "cancel"]);
  } finally {
    await app.close();
  }
});

test("the audit actor is derived from the authenticated credential", async () => {
  const app = await fixture();
  try {
    await fetch(`${app.baseUrl}/integrations/steward/v1/tasks`, {
      method: "POST",
      headers: { authorization: "Bearer api-test-token", "content-type": "application/json" },
      body: JSON.stringify({ instruction: "run smoke test", actor: "release-bot" }),
    });
    assert.equal(app.tasks.get(TASK_ID).actor, "credential:control-api (release-bot)");

    await app.action("approve", "approval-test-token", { actor: "release-bot" });
    assert.equal(app.actions[0].actor, "credential:approval-api (release-bot)");

    await app.action("deny", "api-test-token", {});
    assert.equal(app.actions[1].actor, "credential:control-api");
  } finally {
    await app.close();
  }
});

test("dangerous actions fail closed when no approval credential is configured", async () => {
  const configured = process.env.STEWARD_APPROVAL_API_TOKEN;
  delete process.env.STEWARD_APPROVAL_API_TOKEN;
  // A distinct specifier gives a fresh module instance that re-reads the environment.
  const { createControlServer: createUnconfigured } = await import("./server.mjs?unconfigured-approval");
  process.env.STEWARD_APPROVAL_API_TOKEN = configured;

  const app = await fixture(createUnconfigured);
  try {
    assert.equal((await app.action("approve", "api-test-token")).status, 403);
    assert.equal((await app.action("approve", "approval-test-token")).status, 401);
    assert.equal((await app.action("deny", "api-test-token", { reason: "still works" })).status, 202);
    assert.deepEqual(app.actions.map((entry) => entry.action), ["deny"]);
  } finally {
    await app.close();
  }
});

test("the task list endpoint requires a bearer token", async () => {
  const app = await fixture();
  try {
    assert.equal((await fetch(`${app.baseUrl}/integrations/steward/v1/tasks`)).status, 401);
    const authorized = await fetch(`${app.baseUrl}/integrations/steward/v1/tasks`, {
      headers: { authorization: "Bearer api-test-token" },
    });
    assert.equal(authorized.status, 200);
    assert.deepEqual(await authorized.json(), { tasks: [] });
  } finally {
    await app.close();
  }
});

test("the task list endpoint filters by status and mirrors the single-task shape", async () => {
  const app = await fixture();
  try {
    app.tasks.set("STW-20260101-AAAAAAAA", {
      id: "STW-20260101-AAAAAAAA",
      status: "awaiting_approval",
      source: "automation",
      instruction: "one",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      buzz: { channelId: "chan", rootEventId: "d".repeat(64), sourceEventId: "e".repeat(64) },
      audit: [{ note: "secret evidence" }],
    });
    app.tasks.set("STW-20260102-BBBBBBBB", {
      id: "STW-20260102-BBBBBBBB",
      status: "completed",
      source: "buzz",
      instruction: "two",
      createdAt: "2026-01-02T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
      audit: [],
    });

    const headers = { authorization: "Bearer api-test-token" };
    const all = await (await fetch(`${app.baseUrl}/integrations/steward/v1/tasks`, { headers })).json();
    // store.list() is newest-first by createdAt.
    assert.deepEqual(all.tasks.map((task) => task.id), ["STW-20260102-BBBBBBBB", "STW-20260101-AAAAAAAA"]);

    const filtered = await (await fetch(`${app.baseUrl}/integrations/steward/v1/tasks?status=awaiting_approval`, { headers })).json();
    assert.deepEqual(filtered.tasks.map((task) => task.id), ["STW-20260101-AAAAAAAA"]);

    const single = await (await fetch(`${app.baseUrl}/integrations/steward/v1/tasks/STW-20260101-AAAAAAAA`, { headers })).json();
    assert.deepEqual(filtered.tasks[0], single);
  } finally {
    await app.close();
  }
});

test("Buzz workflow intake responds before event processing completes", async () => {
  const app = await fixture();
  try {
    const eventId = "a".repeat(64);
    const started = Date.now();
    const response = await fetch(`${app.baseUrl}/integrations/buzz/commands/${eventId}`, {
      method: "POST",
      headers: { authorization: "Bearer workflow-test-token" },
    });
    assert.equal(response.status, 202);
    assert.ok(Date.now() - started < 1_000);
    assert.deepEqual(await response.json(), { accepted: true, eventId });
    app.releaseBuzz();
  } finally {
    await app.close();
  }
});

test("read credential preserves task reads and rejects REST and MCP writes before side effects", async () => {
  const calls=[];
  const app=await fixture(createControlServer, {async initialize(){},list(){calls.push("cleanup");return [];}}, {async apply(){calls.push("work-action");return {};}});
  app.tasks.set(TASK_ID,{id:TASK_ID,status:"queued",instruction:"Read fixture"});
  const headers={authorization:"Bearer read-test-token","content-type":"application/json"};
  try {
    for(const path of ["/v1/tasks",`/v1/tasks/${TASK_ID}`]) assert.equal((await fetch(`${app.baseUrl}/integrations/steward${path}`,{headers})).status,200);
    for(const path of ["/v1/tasks",`/v1/tasks/${TASK_ID}/cancel`,`/v1/tasks/${TASK_ID}/deny`,`/v1/tasks/${TASK_ID}/approve`,`/v1/tasks/${TASK_ID}/steer`,"/v1/work-actions","/v1/registry-cleanups","/v1/future-mutation"]) {
      assert.equal((await fetch(`${app.baseUrl}/integrations/steward${path}`,{method:"POST",headers,body:JSON.stringify({canApprove:true,readOnly:false,instruction:"forged"})})).status,403,path);
    }
    assert.equal((await fetch(`${app.baseUrl}/integrations/steward/v1/registry-cleanups`,{headers})).status,403);
    const rpc=async(method,params)=> (await fetch(`${app.baseUrl}/integrations/steward/mcp`,{method:"POST",headers,body:JSON.stringify({jsonrpc:"2.0",id:1,method,params})})).json();
    const tools=await rpc("tools/list");
    assert.deepEqual(tools.result.tools.map(t=>t.name).sort(),["steward_get_task","steward_list_tasks"]);
    const read=await rpc("tools/call",{name:"steward_get_task",arguments:{task_id:TASK_ID}});
    assert.equal(read.result.isError,undefined);
    for(const name of ["steward_submit_task","steward_apply_work_action","steward_cancel_task","steward_approve_task","steward_steer_task","future_mutation"]) {
      const result=await rpc("tools/call",{name,arguments:{task_id:TASK_ID,readOnly:false,canApprove:true}});
      assert.equal(result.result.isError,true,name);
    }
    assert.deepEqual(calls,[]);assert.deepEqual(app.actions,[]);assert.equal(app.tasks.size,1);
    assert.equal((await fetch(`${app.baseUrl}/integrations/buzz/commands/${"a".repeat(64)}`,{method:"POST",headers})).status,401);
  } finally {await app.close();}
});
test("optional read credential cannot alias any write-capable token",()=>{
  assert.doesNotThrow(()=>validateReadCredential("",["write"]));
  assert.doesNotThrow(()=>validateReadCredential("read",["write","approve","workflow"]));
  for(const token of ["write","approve","workflow"]) assert.throws(()=>validateReadCredential(token,["write","approve","workflow"]),/must differ/);
});

test('triage posts require control credentials and map delivery outcomes', async () => {
  const calls = [];
  const triagePoster = {
    async post(body) {
      calls.push(body);
      if (body.channel === 'handled') throw Object.assign(new Error('triage channel not configured'), { statusCode: 503 });
      return body.deliveryKey === 'duplicate-key' ? { duplicate: true } : { accepted: true, event_id: 'event-id', channel: body.channel };
    },
  };
  const app = await fixture(overrides => createControlServer({ ...overrides, triagePoster }));
  try {
    const post = (token, body = { channel: 'needs-you', content: 'Private report', deliveryKey: 'delivery-key' }) => fetch(`${app.baseUrl}/integrations/steward/v1/triage-posts`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    for (const token of ['read-test-token', 'approval-test-token']) assert.equal((await post(token)).status, 403);
    assert.equal(calls.length, 0);
    const response = await post('api-test-token');
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), { accepted: true, event_id: 'event-id', channel: 'needs-you' });
    assert.equal((await post('api-test-token', { deliveryKey: 'duplicate-key' })).status, 200);
    const unavailable = await post('api-test-token', { channel: 'handled' });
    assert.equal(unavailable.status, 503);
    assert.deepEqual(await unavailable.json(), { error: 'triage channel not configured' });
  } finally { await app.close(); }
});

test('connectivity is authenticated and exposes no provider error details',async()=>{
 const app=await fixture();try{
  const url=app.baseUrl+'/integrations/steward/v1/connectivity';assert.equal((await fetch(url)).status,401);
  const r=await fetch(url,{headers:{authorization:'Bearer read-test-token'}});assert.equal(r.status,200);assert.deepEqual(await r.json(),{registryCleanup:{configured:false},buzz:{configured:false,connected:false,code:'not_configured'}});
 }finally{await app.close();}
});
