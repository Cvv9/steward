import assert from "node:assert/strict";
import test from "node:test";

import {
  createActionJournal,
  createNonceStore,
  handleUpdate,
  planOutbound,
  reconcilePendingActions,
  sanitizeCard,
  sanitizePolicyNotification,
} from "./bridge.mjs";

const ROOT = "a".repeat(64);

function context(overrides = {}) {
  const buzzCalls = [];
  const tgCalls = [];
  const order = [];
  const telegram = {
    async sendMessage(chatId, text, opts) {
      order.push(`message:${text}`);
      tgCalls.push(["sendMessage", chatId, text, opts]);
      return { message_id: 1 };
    },
    async answerCallbackQuery(id, text) {
      order.push(`answer:${text}`);
      tgCalls.push(["answer", id, text]);
    },
    async editMessageReplyMarkup(chatId, messageId, inlineKeyboard) {
      order.push("keyboard-removed");
      tgCalls.push([
        "editMessageReplyMarkup",
        chatId,
        messageId,
        inlineKeyboard,
      ]);
    },
    async getUpdates() {
      return [];
    },
  };
  const buzz = {
    async sendReply(root, content) {
      order.push("buzz-send");
      buzzCalls.push([root, content]);
      return { event_id: "e".repeat(64) };
    },
  };
  const deps = {
    allowlist: new Set([111]),
    nonces: createNonceStore(),
    confirmations: new Map(),
    telegram,
    buzz,
    fetchTask: async () => {
      order.push("fetch-task");
      return { id: "T", buzz: { rootEventId: ROOT } };
    },
    now: () => 1000,
    log: () => {},
    ...overrides,
  };
  return { buzzCalls, tgCalls, order, deps };
}

const privateMessage = (fromId, text) => ({
  message: { chat: { type: "private", id: fromId }, from: { id: fromId }, text },
});

// 1. Nonce lifecycle.
test("nonces are single-use, expire, and reject wrong values", () => {
  let clock = 1000;
  const store = createNonceStore({ ttlMs: 100, now: () => clock });

  const nonce = store.issue("T1", "approve");
  assert.equal(store.consume("T1", "approve", nonce), true);
  assert.equal(store.consume("T1", "approve", nonce), false); // single-use

  const other = store.issue("T2", "deny");
  assert.equal(store.consume("T2", "approve", other), false); // wrong action
  assert.equal(store.consume("T2", "deny", "bogus"), false); // wrong nonce

  const stale = store.issue("T3", "approve");
  clock += 1000; // past the ttl
  assert.equal(store.consume("T3", "approve", stale), false); // expired
});

// 2. Allowlist enforcement.
test("group chats and non-allowlisted users are ignored; unauthorized callbacks are answered", async () => {
  const ctx = context();

  let result = await handleUpdate(
    { message: { chat: { type: "group", id: 5 }, from: { id: 111 }, text: "/steward cancel T" } },
    ctx.deps,
  );
  assert.equal(result.result, "not-allowed");

  result = await handleUpdate(privateMessage(999, "hi"), ctx.deps);
  assert.equal(result.result, "not-allowed");
  assert.deepEqual(ctx.buzzCalls, []);
  assert.deepEqual(ctx.tgCalls, []);

  result = await handleUpdate(
    { callback_query: { id: "cq", from: { id: 999 }, data: "v1|deny|T|x", message: { chat: { id: 9 } } } },
    ctx.deps,
  );
  assert.equal(result.result, "unauthorized");
  assert.deepEqual(ctx.tgCalls, [["answer", "cq", "Not authorized."]]);
  assert.deepEqual(ctx.buzzCalls, []);
});

// 3. Approve flow.
test("Approve issues a bound Confirm button and posts to Buzz only after it is tapped", async () => {
  const ctx = context({ allowlist: new Set([111, 222]) });
  ctx.deps.actionJournal = {
    async reserve(input) {
      ctx.order.push(`journal:reserve:${input.action}`);
      return { id: "reservation-1" };
    },
    async markBuzzSent(_id, eventId) {
      ctx.order.push(`journal:buzz-sent:${eventId}`);
    },
    async markNotSent() {
      ctx.order.push("journal:not-sent");
    },
  };
  const nonce = ctx.deps.nonces.issue("T5", "approve");

  let result = await handleUpdate(
    { callback_query: { id: "cq", from: { id: 111 }, data: `v1|approve|T5|${nonce}`, message: { chat: { id: 111 } } } },
    ctx.deps,
  );
  assert.equal(result.result, "approve-pending");
  assert.deepEqual(ctx.buzzCalls, []); // nothing posted yet
  assert.ok(ctx.deps.confirmations.has("T5"));

  const confirmation = ctx.tgCalls.find(([kind]) => kind === "sendMessage");
  assert.equal(confirmation[1], 111);
  assert.match(confirmation[2], /Tap Confirm within 10 minutes/);
  const confirmData = confirmation[3].inlineKeyboard[0][0].callback_data;
  assert.match(confirmData, /^v1\|confirm\|T5\|[0-9a-f]+$/);

  result = await handleUpdate(
    { callback_query: { id: "wrong-user", from: { id: 222 }, data: confirmData, message: { chat: { id: 222 } } } },
    ctx.deps,
  );
  assert.equal(result.result, "confirmation-owner-mismatch");
  assert.deepEqual(ctx.buzzCalls, []);

  result = await handleUpdate(
    { callback_query: { id: "confirm", from: { id: 111 }, data: confirmData, message: { chat: { id: 111 }, message_id: 44 } } },
    ctx.deps,
  );
  assert.equal(result.result, "buzz-sent");
  assert.equal(result.eventId, "e".repeat(64));
  assert.equal(ctx.buzzCalls.length, 1);
  assert.deepEqual(ctx.buzzCalls[0], [ROOT, "/steward approve T5"]);
  assert.ok(!ctx.deps.confirmations.has("T5"));
  assert.deepEqual(ctx.order.slice(-7), [
    "answer:Sending approval…",
    "keyboard-removed",
    "journal:reserve:approve",
    "fetch-task",
    "buzz-send",
    `journal:buzz-sent:${"e".repeat(64)}`,
    "message:✅ Approval sent for T5. Waiting for Steward to acknowledge.",
  ]);

  result = await handleUpdate(
    { callback_query: { id: "replay", from: { id: 111 }, data: confirmData, message: { chat: { id: 111 } } } },
    ctx.deps,
  );
  assert.equal(result.result, "no-confirmation");
  assert.equal(ctx.buzzCalls.length, 1);
});

test("typed CONFIRM remains a same-user private-chat fallback", async () => {
  const ctx = context();
  const nonce = ctx.deps.nonces.issue("T5", "approve");
  await handleUpdate(
    { callback_query: { id: "cq", from: { id: 111 }, data: `v1|approve|T5|${nonce}`, message: { chat: { id: 111 } } } },
    ctx.deps,
  );

  const result = await handleUpdate(privateMessage(111, "CONFIRM T5"), ctx.deps);
  assert.equal(result.result, "buzz-sent");
  assert.deepEqual(ctx.buzzCalls, [[ROOT, "/steward approve T5"]]);
});

test("Confirm reports not sent when Buzz fails or returns no valid event id", async () => {
  for (const buzz of [
    { sendReply: async () => { throw new Error("relay unavailable"); } },
    { sendReply: async () => ({ event_id: "not-an-event" }) },
  ]) {
    const ctx = context({ buzz });
    const approveNonce = ctx.deps.nonces.issue("T9", "approve");
    await handleUpdate(
      { callback_query: { id: "approve", from: { id: 111 }, data: `v1|approve|T9|${approveNonce}`, message: { chat: { id: 111 } } } },
      ctx.deps,
    );
    const confirmation = ctx.tgCalls.find(([kind]) => kind === "sendMessage");
    const confirmData = confirmation[3].inlineKeyboard[0][0].callback_data;
    ctx.tgCalls.length = 0;
    const result = await handleUpdate(
      { callback_query: { id: "confirm", from: { id: 111 }, data: confirmData, message: { chat: { id: 111 }, message_id: 45 } } },
      ctx.deps,
    );
    assert.equal(result.result, "not-sent");
    assert.equal(ctx.tgCalls[0][0], "answer");
    assert.equal(ctx.tgCalls[0][2], "Sending approval…");
    assert.match(
      ctx.tgCalls.at(-1)[2],
      /^Approval was not sent\. Open Buzz and try again\.$/,
    );
  }
});

test("simultaneous Confirm taps publish at most one Buzz approval", async () => {
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const ctx = context({
    fetchTask: async () => {
      ctx.order.push("fetch-task");
      await blocked;
      return { id: "T10", buzz: { rootEventId: ROOT } };
    },
  });
  const approveNonce = ctx.deps.nonces.issue("T10", "approve");
  await handleUpdate(
    { callback_query: { id: "approve", from: { id: 111 }, data: `v1|approve|T10|${approveNonce}`, message: { chat: { id: 111 } } } },
    ctx.deps,
  );
  const confirmData = ctx.tgCalls.find(([kind]) => kind === "sendMessage")[3]
    .inlineKeyboard[0][0].callback_data;
  const update = (id) => ({
    callback_query: {
      id,
      from: { id: 111 },
      data: confirmData,
      message: { chat: { id: 111 }, message_id: 46 },
    },
  });
  const first = handleUpdate(update("first"), ctx.deps);
  await new Promise((resolve) => setImmediate(resolve));
  const second = await handleUpdate(update("second"), ctx.deps);
  release();
  assert.equal((await first).result, "buzz-sent");
  assert.equal(second.result, "no-confirmation");
  assert.equal(ctx.buzzCalls.length, 1);
});

test("CONFIRM after expiry or with no pending confirmation refuses without Buzz", async () => {
  let clock = 1000;
  const ctx = context({ now: () => clock });
  ctx.deps.confirmations.set("T6", { expiresAt: 1500 });
  clock = 2000; // pending has expired

  let result = await handleUpdate(privateMessage(111, "CONFIRM T6"), ctx.deps);
  assert.equal(result.result, "no-confirmation");

  result = await handleUpdate(privateMessage(111, "CONFIRM T7"), ctx.deps);
  assert.equal(result.result, "no-confirmation");
  assert.deepEqual(ctx.buzzCalls, []);
});

// 4. Deny flow.
test("deny posts a single Buzz reply immediately; an expired nonce refuses", async () => {
  const ctx = context();
  const nonce = ctx.deps.nonces.issue("T8", "deny");

  let result = await handleUpdate(
    { callback_query: { id: "cq", from: { id: 111 }, data: `v1|deny|T8|${nonce}`, message: { chat: { id: 111 } } } },
    ctx.deps,
  );
  assert.equal(result.result, "denied");
  assert.deepEqual(ctx.buzzCalls, [[ROOT, "/steward deny T8"]]);

  result = await handleUpdate(
    { callback_query: { id: "cq2", from: { id: 111 }, data: `v1|deny|T8|${nonce}`, message: { chat: { id: 111 } } } },
    ctx.deps,
  );
  assert.equal(result.result, "expired");
  assert.equal(ctx.buzzCalls.length, 1); // replay posts nothing more
});

// 5. sanitizeCard.
test("sanitizeCard caps the excerpt and never leaks audit, evidence, or diff", () => {
  const task = {
    id: "STW-1",
    status: "awaiting_approval",
    source: "automation",
    repositories: [{ repo: "Org/Repo" }, "Org/Other"],
    createdAt: "2026-08-14T00:00:00Z",
    instruction: `${"X".repeat(500)}\nSENSITIVE-SECOND-LINE`,
    audit: [{ note: "TOPSECRET-EVIDENCE" }],
    approval: { diff: "LEAKED-DIFF" },
  };
  const card = sanitizeCard(task);

  assert.ok(card.includes("Org/Repo") && card.includes("Org/Other"));
  assert.ok(!card.includes("TOPSECRET-EVIDENCE"));
  assert.ok(!card.includes("LEAKED-DIFF"));
  assert.ok(!card.includes("SENSITIVE-SECOND-LINE"));

  const line = card.split("\n").find((entry) => entry.startsWith("Instruction: "));
  const excerpt = line.slice("Instruction: ".length).replace(/…$/, "");
  assert.ok(excerpt.length <= 200, `excerpt length ${excerpt.length} exceeds 200`);
  assert.ok(card.endsWith("Approve or Deny below. Approval posts to the Buzz thread as a signed event."));
});

// 6. planOutbound.
test("planOutbound dedups notified tasks and batches only new digest lines", () => {
  const pending = [
    { id: "A", status: "awaiting_approval" },
    { id: "B", status: "awaiting_approval" },
    { id: "C", status: "completed" }, // not pending, ignored
  ];
  const plan = planOutbound({
    pendingTasks: pending,
    digestLines: ["old", "new1", "new2"],
    state: { notifiedTasks: ["A"], digestCursor: 1, lastDigestAt: 0 },
    now: 1_000_000_000,
    minDigestIntervalMs: 100,
  });
  assert.deepEqual(plan.cards.map((card) => card.taskId), ["B"]);
  assert.deepEqual(plan.digest.lines, ["new1", "new2"]);
  assert.deepEqual(plan.nextState.notifiedTasks, ["A", "B"]);
  assert.equal(plan.nextState.digestCursor, 3);

  const throttled = planOutbound({
    pendingTasks: [],
    digestLines: ["old", "new1"],
    state: { notifiedTasks: [], digestCursor: 1, lastDigestAt: 999_999_999_000 },
    now: 999_999_999_050,
    minDigestIntervalMs: 100,
  });
  assert.equal(throttled.digest, null);
  assert.equal(throttled.nextState.digestCursor, 1);
});

test("policy-approved tasks produce one sanitized post-hoc notification", () => {
  const task = { id: "P1", status: "completed", autonomy: { action: "restart-service", service: "incidentHub" }, repositories: ["Org/Repo"], audit: [{ type: "policy_approved", detail: "secret evidence" }] };
  const plan = planOutbound({ allTasks: [task], state: {} });
  assert.equal(plan.policyNotifications.length, 1);
  assert.equal(plan.policyNotifications[0].text, sanitizePolicyNotification(task));
  assert.doesNotMatch(plan.policyNotifications[0].text, /secret evidence/);
  assert.deepEqual(plan.nextState.notifiedPolicyTasks, ["P1"]);
});

// 8. Steer/cancel relay.
test("steer and cancel are relayed verbatim as Buzz replies without a nonce", async () => {
  const ctx = context();

  let result = await handleUpdate(privateMessage(111, "/steward steer T9 narrow the scope"), ctx.deps);
  assert.equal(result.result, "relayed");
  assert.deepEqual(ctx.buzzCalls[0], [ROOT, "/steward steer T9 narrow the scope"]);

  result = await handleUpdate(privateMessage(111, "/steward cancel T9"), ctx.deps);
  assert.equal(result.result, "relayed");
  assert.deepEqual(ctx.buzzCalls[1], [ROOT, "/steward cancel T9"]);
});

function pendingAction(overrides = {}) {
  return {
    id: "local-1",
    taskId: "STW-1",
    action: "approve",
    buzzEventId: "e".repeat(64),
    chatId: "111",
    submittedAt: "2026-08-30T10:00:00.000Z",
    deadlineAt: "2026-08-30T10:02:00.000Z",
    stage: "buzz_sent",
    ...overrides,
  };
}

function receiptTask(status, receiptOverrides = {}) {
  return {
    id: "STW-1",
    status,
    commandReceipts: [
      {
        eventId: "e".repeat(64),
        action: "approve",
        result: "accepted",
        taskStatus: status,
        at: "2026-08-30T10:00:01.000Z",
        code: "accepted",
        ...receiptOverrides,
      },
    ],
  };
}

test("action journal persists sending before Buzz and the exact event before the sent receipt", async () => {
  const state = { pendingActions: [], completedActions: [] };
  const snapshots = [];
  const journal = createActionJournal({
    state,
    now: () => Date.parse("2026-08-30T10:00:00.000Z"),
    ackTimeoutMs: 120_000,
    persistState: async () => snapshots.push(structuredClone(state)),
  });

  const reservation = await journal.reserve({
    taskId: "STW-1",
    action: "approve",
    chatId: 111,
  });
  assert.equal(snapshots[0].pendingActions[0].stage, "sending");
  assert.equal(snapshots[0].pendingActions[0].buzzEventId, null);
  assert.deepEqual(Object.keys(snapshots[0].pendingActions[0]).sort(), [
    "action",
    "buzzEventId",
    "chatId",
    "deadlineAt",
    "id",
    "stage",
    "submittedAt",
    "taskId",
  ]);

  await journal.markBuzzSent(reservation.id, "e".repeat(64));
  assert.equal(snapshots[1].pendingActions[0].stage, "buzz_sent");
  assert.equal(snapshots[1].pendingActions[0].buzzEventId, "e".repeat(64));
});

test("queued approval then running emits two ordered exact-event acknowledgments once", async () => {
  const state = { pendingActions: [pendingAction()], completedActions: [] };
  const messages = [];
  let task = receiptTask("queued");
  const deps = {
    state,
    fetchTask: async () => task,
    telegram: { async sendMessage(_chatId, text) { messages.push(text); } },
    persistState: async () => {},
    now: () => Date.parse("2026-08-30T10:00:02.000Z"),
  };

  await reconcilePendingActions(deps);
  assert.equal(state.pendingActions[0].stage, "steward_accepted");
  assert.deepEqual(messages, [
    "✅ Steward accepted the approval for STW-1. Task queued.",
  ]);

  task = receiptTask("running");
  await reconcilePendingActions(deps);
  assert.equal(state.pendingActions[0].stage, "started");
  assert.deepEqual(messages, [
    "✅ Steward accepted the approval for STW-1. Task queued.",
    "▶️ Work started on STW-1.",
  ]);

  await reconcilePendingActions(deps);
  assert.equal(messages.length, 2);
});

test("direct running, terminal-before-poll, rejection, and timeout are truthful and deduplicated", async () => {
  const scenarios = [
    {
      name: "direct-running",
      task: receiptTask("running"),
      expected: "▶️ Steward accepted the approval for STW-1 and started work.",
      pendingStage: "started",
    },
    {
      name: "terminal",
      task: receiptTask("completed"),
      expected: "✅ Steward accepted the approval for STW-1. Task completed.",
      completedStage: "terminal",
    },
    {
      name: "rejected",
      task: receiptTask("awaiting_approval", {
        result: "rejected",
        taskStatus: "awaiting_approval",
        code: "stale_base",
      }),
      expected:
        "❌ Steward rejected the approval for STW-1 because the repository changed. Review it in Buzz.",
      completedStage: "terminal",
    },
  ];

  for (const scenario of scenarios) {
    const state = { pendingActions: [pendingAction()], completedActions: [] };
    const messages = [];
    const deps = {
      state,
      fetchTask: async () => scenario.task,
      telegram: { async sendMessage(_chatId, text) { messages.push(text); } },
      persistState: async () => {},
      now: () => Date.parse("2026-08-30T10:00:02.000Z"),
    };
    await reconcilePendingActions(deps);
    await reconcilePendingActions(deps);
    assert.deepEqual(messages, [scenario.expected], scenario.name);
    if (scenario.pendingStage) {
      assert.equal(state.pendingActions[0].stage, scenario.pendingStage);
    } else {
      assert.equal(state.pendingActions.length, 0);
      assert.equal(state.completedActions[0].stage, scenario.completedStage);
    }
  }

  const timeoutState = { pendingActions: [pendingAction()], completedActions: [] };
  const timeoutMessages = [];
  const timeoutDeps = {
    state: timeoutState,
    fetchTask: async () => ({ id: "STW-1", status: "awaiting_approval", commandReceipts: [] }),
    telegram: { async sendMessage(_chatId, text) { timeoutMessages.push(text); } },
    persistState: async () => {},
    now: () => Date.parse("2026-08-30T10:03:00.000Z"),
  };
  await reconcilePendingActions(timeoutDeps);
  await reconcilePendingActions(timeoutDeps);
  assert.deepEqual(timeoutMessages, [
    "⚠️ Approval was sent for STW-1, but Steward has not acknowledged it yet. Check Buzz.",
  ]);
  assert.equal(timeoutState.completedActions[0].stage, "timed_out");
});

test("deny, steer, and cancel use exact-event action receipts", async () => {
  for (const [action, status, expected] of [
    ["deny", "denied", "✅ Steward accepted the denial for STW-1. Task denied."],
    ["steer", "running", "▶️ Steward accepted the instruction for STW-1 and work is running."],
    ["cancel", "cancelled", "✅ Steward accepted the cancellation for STW-1. Task cancelled."],
  ]) {
    const state = {
      pendingActions: [pendingAction({ action })],
      completedActions: [],
    };
    const messages = [];
    await reconcilePendingActions({
      state,
      fetchTask: async () => receiptTask(status, { action, taskStatus: status }),
      telegram: { async sendMessage(_chatId, text) { messages.push(text); } },
      persistState: async () => {},
      now: () => Date.parse("2026-08-30T10:00:02.000Z"),
    });
    assert.deepEqual(messages, [expected]);
  }
});

test("restart resumes from persisted stage without reposting or duplicating acknowledgments", async () => {
  const persisted = {
    pendingActions: [pendingAction({ stage: "steward_accepted" })],
    completedActions: [],
  };
  const restarted = structuredClone(persisted);
  const messages = [];
  await reconcilePendingActions({
    state: restarted,
    fetchTask: async () => receiptTask("running"),
    telegram: { async sendMessage(_chatId, text) { messages.push(text); } },
    persistState: async () => {},
    now: () => Date.parse("2026-08-30T10:00:02.000Z"),
  });
  assert.deepEqual(messages, ["▶️ Work started on STW-1."]);

  const restartedAgain = structuredClone(restarted);
  await reconcilePendingActions({
    state: restartedAgain,
    fetchTask: async () => receiptTask("running"),
    telegram: { async sendMessage(_chatId, text) { messages.push(text); } },
    persistState: async () => {},
    now: () => Date.parse("2026-08-30T10:00:03.000Z"),
  });
  assert.equal(messages.length, 1);

  const ambiguous = {
    pendingActions: [pendingAction({ buzzEventId: null, stage: "sending" })],
    completedActions: [],
  };
  await reconcilePendingActions({
    state: ambiguous,
    fetchTask: async () => ({ id: "STW-1", status: "awaiting_approval", commandReceipts: [] }),
    telegram: { async sendMessage() {} },
    persistState: async () => {},
    now: () => Date.parse("2026-08-30T10:00:30.000Z"),
  });
  assert.equal(ambiguous.pendingActions[0].stage, "sending");
});
