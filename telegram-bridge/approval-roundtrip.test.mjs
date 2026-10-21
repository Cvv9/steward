import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";

import { TaskStore } from "../steward-control/store.mjs";
import { TaskManager } from "../steward-control/task-manager.mjs";
import {
  createActionJournal,
  createNonceStore,
  handleUpdate,
  planOutbound,
  reconcilePendingActions,
} from "./bridge.mjs";

const OWNER = "1".repeat(64);
const ROOT = "a".repeat(64);
const EVENT = "e".repeat(64);

class EventBus {
  constructor() {
    this.events = new Map();
    this.publications = [];
  }

  publisher() {
    return {
      sendReply: async (rootEventId, content) => {
        this.publications.push({ rootEventId, content, eventId: EVENT });
        this.events.set(EVENT, {
          id: EVENT,
          pubkey: OWNER,
          content,
          rootEventId,
        });
        return { event_id: EVENT };
      },
    };
  }
}

class BlockingHermes {
  constructor() {
    this.runs = [];
    this.pending = null;
  }

  run(input) {
    this.runs.push(input);
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      input.signal?.addEventListener(
        "abort",
        () => reject(new DOMException("Aborted", "AbortError")),
        { once: true },
      );
    });
  }

  async steer() {
    return { ok: true };
  }

  async cancel() {
    return { ok: true };
  }

  complete(output) {
    this.pending.resolve(output);
  }
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function fixture({ repositoryPreflight, maxConcurrent = 0 } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "telegram-roundtrip-"));
  const store = new TaskStore(path.join(directory, "tasks.json"));
  const bus = new EventBus();
  const hermes = new BlockingHermes();
  const managerBuzz = {
    channelId: "control-channel",
    replies: [],
    async verifiedCommand(eventId) {
      const command = bus.events.get(eventId);
      if (!command) throw new Error("event not found");
      return {
        event: {
          id: command.id,
          pubkey: command.pubkey,
          content: command.content,
          tags: [["e", command.rootEventId, "", "root"]],
        },
        rootEventId: command.rootEventId,
      };
    },
    async sendReply(root, content) {
      this.replies.push({ root, content });
      return { id: "f".repeat(64) };
    },
    async sendMessage() {
      return { id: ROOT };
    },
  };
  const manager = new TaskManager({
    store,
    buzz: managerBuzz,
    hermes,
    allowedPubkeys: [OWNER],
    maxConcurrent,
    logger: { error() {} },
    ...(repositoryPreflight ? { repositoryPreflight } : {}),
  });
  await manager.initialize();
  const task = await manager.submit({
    source: "automation",
    actor: "canary",
    instruction: "Run a no-side-effect approval canary.",
  });
  await store.transaction((state) => {
    state.tasks[task.id].buzz = {
      channelId: "control-channel",
      rootEventId: ROOT,
      sourceEventId: "c".repeat(64),
    };
    state.rootIndex[ROOT] = task.id;
  });
  return { bus, hermes, manager, store, task: store.get(task.id) };
}

test("Telegram approval round trip is immediate, exact, restart-safe, and deduplicated", async () => {
  const { bus, hermes, manager, store, task } = await fixture();
  const cards = planOutbound({ pendingTasks: [task], state: {} }).cards;
  assert.equal(cards.length, 1);

  const bridgeState = { pendingActions: [], completedActions: [] };
  const journal = createActionJournal({
    state: bridgeState,
    persistState: async () => {},
    now: () => Date.parse("2026-08-30T10:00:00.000Z"),
  });
  const nonces = createNonceStore();
  const confirmations = new Map();
  const messages = [];
  const callbacks = [];
  const telegram = {
    async answerCallbackQuery(_id, text) {
      callbacks.push({ text, at: performance.now() });
    },
    async sendMessage(_chatId, text, options) {
      messages.push({ text, options });
    },
    async editMessageReplyMarkup() {},
  };
  let releaseLookup;
  let lookupStarted = false;
  const lookupGate = new Promise((resolve) => {
    releaseLookup = resolve;
  });
  const deps = {
    allowlist: new Set([111]),
    nonces,
    confirmations,
    telegram,
    buzz: bus.publisher(),
    fetchTask: async () => {
      lookupStarted = true;
      await lookupGate;
      return store.get(task.id);
    },
    actionJournal: journal,
    now: () => Date.parse("2026-08-30T10:00:00.000Z"),
    log: () => {},
  };

  const approveNonce = nonces.issue(task.id, "approve", task.approval.id);
  await handleUpdate(
    {
      callback_query: {
        id: "approve",
        from: { id: 111 },
        data: `v2|approve|${task.id}|${approveNonce}|${task.approval.id}`,
        message: { chat: { id: 111 } },
      },
    },
    deps,
  );
  const confirmData = messages[0].options.inlineKeyboard[0][0].callback_data;
  const confirmStartedAt = performance.now();
  const confirmation = handleUpdate(
    {
      callback_query: {
        id: "confirm",
        from: { id: 111 },
        data: confirmData,
        message: { chat: { id: 111 }, message_id: 10 },
      },
    },
    deps,
  );
  await waitFor(() => lookupStarted);
  assert.equal(callbacks.at(-1).text, "Sending approval…");
  assert.ok(callbacks.at(-1).at - confirmStartedAt < 1_000);
  assert.equal(bus.publications.length, 0);
  releaseLookup();
  const confirmed = await confirmation;
  assert.equal(confirmed.eventId, EVENT);
  assert.equal(bridgeState.pendingActions[0].stage, "buzz_sent");
  assert.equal(bus.publications.length, 1);

  const restartedState = structuredClone(bridgeState);
  await manager.handleBuzzEvent(EVENT);
  assert.equal(store.get(task.id).commandReceipts[0].eventId, EVENT);
  assert.equal(store.get(task.id).commandReceipts[0].result, "accepted");
  await reconcilePendingActions({
    state: restartedState,
    fetchTask: async () => store.get(task.id),
    telegram,
    persistState: async () => {},
    now: () => Date.parse("2026-08-30T10:00:01.000Z"),
  });
  assert.equal(restartedState.pendingActions[0].stage, "steward_accepted");

  manager.maxConcurrent = 1;
  manager.drain();
  await waitFor(() => store.get(task.id).status === "running");
  await reconcilePendingActions({
    state: restartedState,
    fetchTask: async () => store.get(task.id),
    telegram,
    persistState: async () => {},
    now: () => Date.parse("2026-08-30T10:00:02.000Z"),
  });
  assert.equal(restartedState.pendingActions[0].stage, "started");

  // Running is persisted before the asynchronous start reply and Hermes call.
  await waitFor(() => hermes.runs.length === 1 && hermes.pending !== null);
  hermes.complete(
    'STEWARD_CONTROL_JSON: {"status":"completed","summary":"canary complete","verification":"no side effects"}',
  );
  await waitFor(() => store.get(task.id).status === "completed");
  await reconcilePendingActions({
    state: restartedState,
    fetchTask: async () => store.get(task.id),
    telegram,
    persistState: async () => {},
    now: () => Date.parse("2026-08-30T10:00:03.000Z"),
  });
  assert.equal(restartedState.pendingActions.length, 0);
  assert.equal(restartedState.completedActions[0].stage, "terminal");

  const replay = await handleUpdate(
    {
      callback_query: {
        id: "confirm-replay",
        from: { id: 111 },
        data: confirmData,
        message: { chat: { id: 111 }, message_id: 10 },
      },
    },
    deps,
  );
  assert.equal(replay.result, "no-confirmation");
  assert.equal(bus.publications.length, 1);
  await reconcilePendingActions({
    state: restartedState,
    fetchTask: async () => store.get(task.id),
    telegram,
    persistState: async () => {},
  });

  const durable = messages.map((message) => message.text).filter((text) =>
    /^(?:✅|▶️|❌|⚠️)/u.test(text),
  );
  assert.deepEqual(durable, [
    `✅ Approval sent for ${task.id}. Waiting for Steward to acknowledge.`,
    `✅ Steward accepted the approval for ${task.id}. Task queued.`,
    `▶️ Work started on ${task.id}.`,
    `✅ Steward accepted the approval for ${task.id}. Task completed.`,
  ]);
});

test("an exact Steward rejection never emits queued or started", async () => {
  const repositoryPreflight = {
    prepare: async () => ({ status: "not_selected", repositories: [] }),
    verify: async () => ({
      fresh: false,
      repositories: [
        { repo: "Canary/Repo", fresh: false, baseSha: "old", currentSha: "new" },
      ],
    }),
    dirtyWorktrees: async () => [],
    worktreeDiff: async () => "",
    worktreeChangedFiles: async () => [],
    publish: async () => [],
  };
  const { bus, manager, store, task } = await fixture({ repositoryPreflight });
  await store.transaction((state) => {
    delete state.tasks[task.id].approval.phase;
  });
  await bus.publisher().sendReply(ROOT, `/steward approve ${task.id} decision=${store.get(task.id).approval.id}`);
  await assert.rejects(() => manager.handleBuzzEvent(EVENT), /base changed/);

  const state = {
    pendingActions: [
      {
        id: "rejected-1",
        taskId: task.id,
        action: "approve",
        buzzEventId: EVENT,
        chatId: "111",
        submittedAt: "2026-08-30T10:00:00.000Z",
        deadlineAt: "2026-08-30T10:02:00.000Z",
        stage: "buzz_sent",
      },
    ],
    completedActions: [],
  };
  const messages = [];
  await reconcilePendingActions({
    state,
    fetchTask: async () => store.get(task.id),
    telegram: { async sendMessage(_chatId, text) { messages.push(text); } },
    persistState: async () => {},
    now: () => Date.parse("2026-08-30T10:00:01.000Z"),
  });
  assert.equal(state.completedActions[0].code, "stale_base");
  assert.deepEqual(messages, [
    `❌ Steward rejected the approval for ${task.id} because the repository changed. Review it in Buzz.`,
  ]);
  assert.doesNotMatch(messages[0], /queued|started/i);
});

test("Buzz publication failure leaves no pending action and no false sent receipt", async () => {
  const { store, task } = await fixture();
  const state = { pendingActions: [], completedActions: [] };
  const nonces = createNonceStore();
  const confirmations = new Map([
    [task.id, { expiresAt: 10_000, fromId: 111, chatId: 111 }],
  ]);
  const confirmNonce = nonces.issue(task.id, "confirm");
  const messages = [];
  const result = await handleUpdate(
    {
      callback_query: {
        id: "confirm-fail",
        from: { id: 111 },
        data: `v1|confirm|${task.id}|${confirmNonce}`,
        message: { chat: { id: 111 } },
      },
    },
    {
      allowlist: new Set([111]),
      nonces,
      confirmations,
      telegram: {
        async answerCallbackQuery() {},
        async sendMessage(_chatId, text) { messages.push(text); },
      },
      buzz: { async sendReply() { throw new Error("Buzz unavailable"); } },
      fetchTask: async () => store.get(task.id),
      actionJournal: createActionJournal({
        state,
        persistState: async () => {},
        now: () => 1_000,
      }),
      now: () => 1_000,
      log: () => {},
    },
  );
  assert.equal(result.result, "not-sent");
  assert.equal(state.pendingActions.length, 0);
  assert.equal(state.completedActions[0].code, "buzz_send_failed");
  assert.ok(messages.includes("Approval was not sent. Open Buzz and try again."));
  assert.ok(!messages.some((message) => message.startsWith("✅ Approval sent")));
});
