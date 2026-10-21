import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { mkdtemp, readFile } from "node:fs/promises";

import { createBridgeServer, digestDisplayLine } from "./server.mjs";
import { createBuzzPublisher } from "./buzz-publisher.mjs";

test("publisher never spawns missing CLI and warns once", async () => {
  const warnings = [];
  const buzz = createBuzzPublisher({
    binary: "/nonexistent/steward-test/buzz",
    relayUrl: "https://relay.test", privateKey: "secret", channelId: "channel",
    log: (message) => warnings.push(message),
    execFileImpl: async () => assert.fail("must not spawn"),
  });
  assert.equal(buzz.available, false);
  await assert.rejects(buzz.checkAccess(), { code: "BUZZ_CLI_UNAVAILABLE" });
  await assert.rejects(buzz.sendMessage("hello"), { code: "BUZZ_CLI_UNAVAILABLE" });
  assert.equal(warnings.length, 1);
});

test("publisher ENOENT disables subsequent invocations", async () => {
  const warnings = [];
  const buzz = createBuzzPublisher({
    binary: process.execPath,
    relayUrl: "https://relay.test", privateKey: "secret", channelId: "channel",
    log: (message) => warnings.push(message),
    execFileImpl: async () => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); },
  });
  await assert.rejects(buzz.checkAccess(), { code: "ENOENT" });
  assert.equal(buzz.available, false);
  await assert.rejects(buzz.checkAccess(), { code: "BUZZ_CLI_UNAVAILABLE" });
  assert.equal(warnings.length, 1);
});

test("missing Buzz CLI stays healthy while Telegram delivery continues", async () => {
  const warnings = [];
  const telegram = telegramStub();
  const bridge = await createBridgeServer({
    env: {
      TELEGRAM_BRIDGE_MODE: "dispatch", TELEGRAM_CHAT_ID: "123",
      BRIDGE_DATA_DIR: await mkdtemp(path.join(os.tmpdir(), "bridge-no-buzz-")),
      BUZZ_BINARY: "/nonexistent/steward-test/buzz", BUZZ_RELAY_URL: "https://relay.test",
      BUZZ_CHANNEL_ID: "channel", TELEGRAM_BRIDGE_BUZZ_PRIVATE_KEY: "secret",
      DIGEST_MIN_INTERVAL_MS: "0",
    },
    telegram: telegram.client, startLoops: false,
    log: (message) => warnings.push(message),
    fetchImpl: async () => new Response(JSON.stringify({ tasks: [] })),
    readDigestLines: async () => ["digest item"],
  });
  await bridge.runOutboundOnce();
  await bridge.runOutboundOnce();
  assert.equal(bridge.health.ok, true);
  assert.equal(bridge.health.buzzAvailable, false);
  assert.equal(bridge.health.buzzDeliveryError, null);
  assert.equal(telegram.calls.length, 1);
  assert.deepEqual(warnings, ["Buzz integration configured but the buzz CLI is not available on this architecture; build with DOCKER_DEFAULT_PLATFORM=linux/amd64 to enable it"]);
});

const dataDir = await mkdtemp(path.join(os.tmpdir(), "telegram-bridge-"));

function telegramStub() {
  const calls = [];
  return {
    calls,
    client: {
      async sendMessage(chatId, text, opts) {
        calls.push(["sendMessage", chatId, text, opts]);
        return { message_id: 1 };
      },
      async answerCallbackQuery(id, text) {
        calls.push(["answer", id, text]);
      },
      async getUpdates() {
        return [];
      },
    },
  };
}

const pendingTask = {
  id: "T1",
  status: "awaiting_approval",
  source: "automation",
  repositories: ["Org/Repo"],
  createdAt: "2026-08-14T00:00:00Z",
  instruction: "do the thing",
};

test("digest lines expose only a ticket reference, reason, and GitHub deep link", () => {
  const line = digestDisplayLine(JSON.stringify({
    repo: "Org/Repo", number: 7, reason: "stale", evidence: "sensitive full evidence",
  }));
  assert.equal(line, "Org/Repo#7 — https://github.com/Org/Repo/issues/7 — The evidence is out of date; check the current source before acting.");
  assert.doesNotMatch(line, /sensitive/);
});

test("healthz reports safe loop and pending-action state without auth", async () => {
  const bridge = await createBridgeServer({
    env: { TELEGRAM_BRIDGE_MODE: "off", BRIDGE_DATA_DIR: dataDir },
    startLoops: false,
  });
  await new Promise((resolve) => bridge.server.listen(0, "127.0.0.1", resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${bridge.server.address().port}/healthz`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      ok: true,
      buzzAvailable: false,
      configured: false,
      mode: "off",
      lastPollAt: null,
      pendingConfirmations: 0,
      longPollState: "disabled",
      pendingActions: 0,
      oldestPendingActionAgeMs: null,
      lastReceiptPollAt: null,
      lastErrorCode: null,
      buzzDeliveryError: null,
    });
  } finally {
    await new Promise((resolve) => bridge.server.close(resolve));
  }
});

test('partial Telegram credentials downgrade dispatch to healthy off mode', async () => {
  const logs=[];
  const bridge=await createBridgeServer({env:{TELEGRAM_BRIDGE_MODE:'dispatch',TELEGRAM_BOT_TOKEN:'partial',BRIDGE_DATA_DIR:dataDir},startLoops:false,log:line=>logs.push(line),fetchImpl:async()=>{throw Error('must not fetch');}});
  assert.equal(bridge.mode,'off');
  assert.equal(bridge.health.ok,true);
  await bridge.runOutboundOnce();
  await bridge.runInboundOnce();
  assert.equal(logs.filter(line=>line.includes('not configured')).length,1);
  await bridge.stopLoops();
});

test("observe mode logs the planned card and sends nothing", async () => {
  const logs = [];
  const tg = telegramStub();
  const bridge = await createBridgeServer({
    env: { TELEGRAM_BRIDGE_MODE: "observe", BRIDGE_DATA_DIR: dataDir, STEWARD_CONTROL_API_TOKEN: "x" },
    startLoops: false,
    telegram: tg.client,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ tasks: [pendingTask] }) }),
    readDigestLines: async () => [],
    log: (...args) => logs.push(args.join(" ")),
    now: () => 1000,
  });
  await bridge.runOutboundOnce();

  assert.equal(tg.calls.length, 0);
  assert.ok(logs.some((line) => line.includes("observe: would send approval card") && line.includes("Task T1")));
  assert.deepEqual(bridge.state.notifiedTasks, []); // observe never advances persisted state
});

test("dispatch mode sends an approval card with approve+deny buttons and dedups", async () => {
  const tg = telegramStub();
  const bridge = await createBridgeServer({
    env: {
      TELEGRAM_BRIDGE_MODE: "dispatch",
      BRIDGE_DATA_DIR: dataDir,
      STEWARD_CONTROL_API_TOKEN: "x",
      TELEGRAM_CHAT_ID: "555",
      TELEGRAM_ALLOWED_USER_IDS: "111",
    },
    startLoops: false,
    telegram: tg.client,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ tasks: [pendingTask] }) }),
    readDigestLines: async () => [],
    now: () => 1000,
  });
  await bridge.runOutboundOnce();

  assert.equal(tg.calls.length, 1);
  const [, chatId, text, opts] = tg.calls[0];
  assert.equal(chatId, "555");
  assert.ok(text.includes("Task T1"));
  const [approveButton, denyButton] = opts.inlineKeyboard[0];
  assert.match(approveButton.callback_data, /^v1\|approve\|T1\|[a-f0-9]{16}$/);
  assert.match(denyButton.callback_data, /^v1\|deny\|T1\|[a-f0-9]{16}$/);
  assert.deepEqual(bridge.state.notifiedTasks, ["T1"]);

  await bridge.runOutboundOnce();
  assert.equal(tg.calls.length, 1); // already notified
});

test("dispatch delivers a ticket-loop digest to Telegram and Buzz before advancing", async () => {
  const tg = telegramStub();
  const buzzCalls = [];
  const bridge = await createBridgeServer({
    env: {
      TELEGRAM_BRIDGE_MODE: "dispatch",
      BRIDGE_DATA_DIR: await mkdtemp(path.join(os.tmpdir(), "telegram-bridge-digest-")),
      STEWARD_CONTROL_API_TOKEN: "x",
      TELEGRAM_CHAT_ID: "555",
      TELEGRAM_ALLOWED_USER_IDS: "111",
      DIGEST_MIN_INTERVAL_MS: "0",
    },
    startLoops: false,
    telegram: tg.client,
    buzz: {
      async sendMessage(content) { buzzCalls.push(content); },
      async sendReply() {},
    },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ tasks: [] }) }),
    readDigestLines: async () => ["Org/Repo#7 — https://github.com/Org/Repo/issues/7 — stale"],
    now: () => 1000,
  });
  await bridge.runOutboundOnce();

  assert.equal(tg.calls.length, 1);
  assert.deepEqual(buzzCalls, [tg.calls[0][2]]);
  assert.equal(bridge.state.digestCursor, 1);
});

test("a failed Buzz digest mirror does not resend the delivered Telegram digest", async () => {
  const tg = telegramStub();
  let buzzAttempts = 0;
  const bridge = await createBridgeServer({
    env: {
      TELEGRAM_BRIDGE_MODE: "dispatch",
      BRIDGE_DATA_DIR: await mkdtemp(path.join(os.tmpdir(), "telegram-bridge-digest-partial-")),
      STEWARD_CONTROL_API_TOKEN: "x",
      TELEGRAM_CHAT_ID: "555",
      TELEGRAM_ALLOWED_USER_IDS: "111",
      DIGEST_MIN_INTERVAL_MS: "0",
    },
    startLoops: false,
    telegram: tg.client,
    buzz: {
      async sendMessage() {
        buzzAttempts += 1;
        throw new Error("relay unavailable");
      },
      async sendReply() {},
    },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ tasks: [] }) }),
    readDigestLines: async () => ["Org/Repo#7 — https://github.com/Org/Repo/issues/7 — stale"],
    now: () => 1000,
  });

  await bridge.runOutboundOnce();
  await bridge.runOutboundOnce();

  assert.equal(tg.calls.length, 1);
  assert.equal(buzzAttempts, 2);
  assert.equal(bridge.state.digestCursor, 0);
  assert.equal(bridge.state.telegramDigestCursor, 1);
});

test("TELEGRAM_DIGEST_ENABLED=false keeps the digest off Telegram but still mirrors it to Buzz", async () => {
  const tg = telegramStub();
  const buzzCalls = [];
  const bridge = await createBridgeServer({
    env: {
      TELEGRAM_BRIDGE_MODE: "dispatch",
      BRIDGE_DATA_DIR: await mkdtemp(path.join(os.tmpdir(), "telegram-bridge-digest-off-")),
      STEWARD_CONTROL_API_TOKEN: "x",
      TELEGRAM_CHAT_ID: "555",
      TELEGRAM_ALLOWED_USER_IDS: "111",
      DIGEST_MIN_INTERVAL_MS: "0",
      TELEGRAM_DIGEST_ENABLED: "false",
    },
    startLoops: false,
    telegram: tg.client,
    buzz: {
      async sendMessage(content) { buzzCalls.push(content); },
      async sendReply() {},
    },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ tasks: [] }) }),
    readDigestLines: async () => ["Org/Repo#7 — https://github.com/Org/Repo/issues/7 — stale"],
    now: () => 1000,
  });
  await bridge.runOutboundOnce();

  assert.equal(tg.calls.length, 0);
  assert.equal(buzzCalls.length, 1);
  assert.equal(bridge.state.telegramDigestCursor, 1);
  assert.equal(bridge.state.digestCursor, 1);
});

test("dispatch inbound relays an allowlisted deny button into Buzz and advances the offset", async () => {
  const tg = telegramStub();
  const buzzCalls = [];
  let nonce;
  const bridge = await createBridgeServer({
    env: {
      TELEGRAM_BRIDGE_MODE: "dispatch",
      BRIDGE_DATA_DIR: dataDir,
      STEWARD_CONTROL_API_TOKEN: "x",
      TELEGRAM_CHAT_ID: "555",
      TELEGRAM_ALLOWED_USER_IDS: "111",
    },
    startLoops: false,
    telegram: {
      ...tg.client,
      async getUpdates() {
        return [{
          update_id: 10,
          callback_query: { id: "cq", from: { id: 111 }, data: `v1|deny|T3|${nonce}`, message: { chat: { id: 111 } } },
        }];
      },
    },
    buzz: {
      async sendReply(root, content) {
        buzzCalls.push([root, content]);
        return { event_id: "e".repeat(64) };
      },
    },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ id: "T3", buzz: { rootEventId: "a".repeat(64) } }) }),
    readDigestLines: async () => [],
    now: () => 1000,
  });
  nonce = bridge.nonces.issue("T3", "deny");
  await bridge.runInboundOnce();

  assert.deepEqual(buzzCalls, [["a".repeat(64), "/steward deny T3"]]);
  assert.equal(bridge.state.updateOffset, 11);
});

test("an empty allowlist disables inbound processing entirely", async () => {
  const buzzCalls = [];
  let called = false;
  const bridge = await createBridgeServer({
    env: {
      TELEGRAM_BRIDGE_MODE: "dispatch",
      BRIDGE_DATA_DIR: dataDir,
      STEWARD_CONTROL_API_TOKEN: "x",
      TELEGRAM_CHAT_ID: "555",
      TELEGRAM_ALLOWED_USER_IDS: "",
    },
    startLoops: false,
    telegram: {
      async sendMessage() {},
      async answerCallbackQuery() {},
      async getUpdates() {
        called = true;
        return [];
      },
    },
    buzz: { async sendReply(root, content) { buzzCalls.push([root, content]); } },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ tasks: [] }) }),
    readDigestLines: async () => [],
  });
  await bridge.runInboundOnce();
  assert.equal(called, false);
  assert.deepEqual(buzzCalls, []);
});

test("continuous inbound polling never overlaps and immediately schedules the next poll", async () => {
  const scheduled = [];
  const pending = [];
  let active = 0;
  let maxActive = 0;
  const bridge = await createBridgeServer({
    env: {
      TELEGRAM_BRIDGE_MODE: "dispatch",
      BRIDGE_DATA_DIR: await mkdtemp(path.join(os.tmpdir(), "telegram-long-poll-")),
      STEWARD_CONTROL_API_TOKEN: "x",
      TELEGRAM_ALLOWED_USER_IDS: "111",
    },
    startLoops: false,
    setTimeoutImpl: (fn, delay) => {
      const timer = { fn, delay, cleared: false };
      scheduled.push(timer);
      return timer;
    },
    clearTimeoutImpl: (timer) => {
      timer.cleared = true;
    },
    telegram: {
      async sendMessage() {},
      async answerCallbackQuery() {},
      getUpdates(_offset, { signal }) {
        active += 1;
        maxActive = Math.max(maxActive, active);
        return new Promise((resolve, reject) => {
          pending.push(() => {
            active -= 1;
            resolve([]);
          });
          signal.addEventListener(
            "abort",
            () => {
              active -= 1;
              reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
            },
            { once: true },
          );
        });
      },
    },
  });

  bridge.startInboundLoop();
  bridge.startInboundLoop();
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].delay, 0);
  const firstPoll = scheduled.shift().fn();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(active, 1);
  assert.equal(scheduled.length, 0);
  pending.shift()();
  await firstPoll;
  assert.equal(maxActive, 1);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].delay, 0);
  await bridge.stopLoops();
});

test("a transient Telegram failure retries after one second, not the outbound cadence", async () => {
  const scheduled = [];
  const logs = [];
  const bridge = await createBridgeServer({
    env: {
      TELEGRAM_BRIDGE_MODE: "dispatch",
      BRIDGE_DATA_DIR: await mkdtemp(path.join(os.tmpdir(), "telegram-retry-")),
      STEWARD_CONTROL_API_TOKEN: "x",
      TELEGRAM_ALLOWED_USER_IDS: "111",
      BRIDGE_POLL_INTERVAL_MS: "60000",
      TELEGRAM_LONG_POLL_RETRY_MS: "1000",
    },
    startLoops: false,
    setTimeoutImpl: (fn, delay) => {
      const timer = { fn, delay };
      scheduled.push(timer);
      return timer;
    },
    clearTimeoutImpl: () => {},
    telegram: {
      async getUpdates() {
        throw new Error("temporary Telegram outage");
      },
    },
    log: (...args) => logs.push(args.join(" ")),
  });
  bridge.startInboundLoop();
  await scheduled.shift().fn();
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].delay, 1000);
  assert.ok(logs.some((line) => line.includes("getUpdates failed")));
  await bridge.stopLoops();
});

test("shutdown aborts and drains the active Telegram long poll", async () => {
  const scheduled = [];
  let aborted = false;
  const bridge = await createBridgeServer({
    env: {
      TELEGRAM_BRIDGE_MODE: "dispatch",
      BRIDGE_DATA_DIR: await mkdtemp(path.join(os.tmpdir(), "telegram-stop-")),
      STEWARD_CONTROL_API_TOKEN: "x",
      TELEGRAM_ALLOWED_USER_IDS: "111",
    },
    startLoops: false,
    setTimeoutImpl: (fn, delay) => {
      const timer = { fn, delay };
      scheduled.push(timer);
      return timer;
    },
    clearTimeoutImpl: () => {},
    telegram: {
      getUpdates(_offset, { signal }) {
        return new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              aborted = true;
              reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
            },
            { once: true },
          );
        });
      },
    },
  });
  bridge.startInboundLoop();
  const inFlight = scheduled.shift().fn();
  await new Promise((resolve) => setImmediate(resolve));
  await bridge.stopLoops();
  await inFlight;
  assert.equal(aborted, true);
});

test("confirmed actions survive restart and reconcile the exact Steward receipt without reposting", async () => {
  const restartDir = await mkdtemp(
    path.join(os.tmpdir(), "telegram-action-restart-"),
  );
  const eventId = "e".repeat(64);
  const root = "a".repeat(64);
  const messages = [];
  const buzzCalls = [];
  let confirmData;
  let task = {
    id: "STW-1",
    status: "awaiting_approval",
    buzz: { rootEventId: root },
    commandReceipts: [],
  };
  const telegram = {
    async answerCallbackQuery(_id, text) {
      messages.push(text);
    },
    async sendMessage(_chatId, text) {
      messages.push(text);
    },
    async editMessageReplyMarkup() {},
    async getUpdates() {
      return [
        {
          update_id: 40,
          callback_query: {
            id: "confirm",
            from: { id: 111 },
            data: confirmData,
            message: { chat: { id: 111 }, message_id: 9 },
          },
        },
      ];
    },
  };
  const common = {
    env: {
      TELEGRAM_BRIDGE_MODE: "dispatch",
      BRIDGE_DATA_DIR: restartDir,
      STEWARD_CONTROL_API_TOKEN: "read-token",
      TELEGRAM_CHAT_ID: "111",
      TELEGRAM_ALLOWED_USER_IDS: "111",
    },
    startLoops: false,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => structuredClone(task),
    }),
    readDigestLines: async () => [],
  };
  const bridge = await createBridgeServer({
    ...common,
    telegram,
    buzz: {
      async sendReply(target, content) {
        buzzCalls.push([target, content]);
        return { event_id: eventId };
      },
    },
    now: () => Date.parse("2026-08-30T10:00:00.000Z"),
  });
  bridge.confirmations.set("STW-1", {
    expiresAt: Date.parse("2026-08-30T10:10:00.000Z"),
    fromId: 111,
    chatId: 111,
  });
  const nonce = bridge.nonces.issue("STW-1", "confirm");
  confirmData = `v1|confirm|STW-1|${nonce}`;

  await bridge.runInboundOnce();
  assert.deepEqual(buzzCalls, [[root, "/steward approve STW-1"]]);
  assert.equal(bridge.state.pendingActions[0].stage, "buzz_sent");
  assert.equal(bridge.state.pendingActions[0].buzzEventId, eventId);
  assert.ok(
    messages.includes(
      "✅ Approval sent for STW-1. Waiting for Steward to acknowledge.",
    ),
  );
  const stored = await readFile(
    path.join(restartDir, "bridge-state.json"),
    "utf8",
  );
  assert.doesNotMatch(stored, /read-token|\/steward approve|instruction|diff/i);

  task = {
    ...task,
    status: "queued",
    commandReceipts: [
      {
        eventId,
        action: "approve",
        result: "accepted",
        taskStatus: "queued",
        at: "2026-08-30T10:00:01.000Z",
        code: "accepted",
      },
    ],
  };
  await bridge.runReceiptOnce();
  assert.equal(bridge.state.pendingActions[0].stage, "steward_accepted");

  task = { ...task, status: "running" };
  const restartedMessages = [];
  const restarted = await createBridgeServer({
    ...common,
    telegram: {
      async sendMessage(_chatId, text) {
        restartedMessages.push(text);
      },
      async getUpdates() {
        return [];
      },
    },
    buzz: {
      async sendReply() {
        throw new Error("restart must not repost Buzz commands");
      },
    },
    now: () => Date.parse("2026-08-30T10:00:02.000Z"),
  });
  assert.equal(restarted.state.pendingActions[0].stage, "steward_accepted");
  await restarted.runReceiptOnce();
  await restarted.runReceiptOnce();
  assert.deepEqual(restartedMessages, ["▶️ Work started on STW-1."]);
});

test("receipt polling is non-overlapping, defaults to two seconds, backs off, and drains on shutdown", async () => {
  const scheduled = [];
  let fetchCalls = 0;
  let active = 0;
  let maxActive = 0;
  let releaseFetch;
  const bridge = await createBridgeServer({
    env: {
      TELEGRAM_BRIDGE_MODE: "dispatch",
      BRIDGE_DATA_DIR: await mkdtemp(
        path.join(os.tmpdir(), "telegram-receipt-loop-"),
      ),
      STEWARD_CONTROL_API_TOKEN: "read-only-token",
      TELEGRAM_ALLOWED_USER_IDS: "",
    },
    startLoops: false,
    setTimeoutImpl: (fn, delay) => {
      const timer = { fn, delay, cleared: false };
      scheduled.push(timer);
      return timer;
    },
    clearTimeoutImpl: (timer) => {
      timer.cleared = true;
    },
    telegram: { async sendMessage() {} },
    fetchImpl: async () => {
      fetchCalls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      if (fetchCalls === 1) {
        await new Promise((resolve) => {
          releaseFetch = resolve;
        });
      }
      active -= 1;
      if (fetchCalls === 2) {
        return { ok: false, status: 503, json: async () => ({}) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: "STW-LOOP",
          status: "awaiting_approval",
          commandReceipts: [],
        }),
      };
    },
    now: () => Date.parse("2026-08-30T10:00:30.000Z"),
  });
  bridge.state.pendingActions.push({
    id: "loop-1",
    taskId: "STW-LOOP",
    action: "approve",
    buzzEventId: "e".repeat(64),
    chatId: "111",
    submittedAt: "2026-08-30T10:00:00.000Z",
    deadlineAt: "2026-08-30T10:02:00.000Z",
    stage: "buzz_sent",
  });

  bridge.startReceiptLoop();
  bridge.startReceiptLoop();
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].delay, 0);
  const first = scheduled.shift().fn();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(active, 1);
  assert.equal(scheduled.length, 0);
  releaseFetch();
  await first;
  assert.equal(maxActive, 1);
  assert.equal(scheduled[0].delay, 2000);

  await scheduled.shift().fn();
  assert.equal(bridge.health.lastErrorCode, "steward_receipt_poll_failed");
  assert.equal(scheduled[0].delay, 2000);

  await scheduled.shift().fn();
  assert.equal(bridge.health.lastErrorCode, null);
  assert.equal(scheduled[0].delay, 2000);
  assert.equal(bridge.health.lastReceiptPollAt, "2026-08-30T10:00:30.000Z");

  const inFlight = scheduled.shift().fn();
  await bridge.stopLoops();
  await inFlight;
  assert.equal(maxActive, 1);
});

test("compose wires receipt timing without giving Telegram the approval credential", async () => {
  const compose = await readFile("../docker-compose.yml", "utf8");
  const telegramSection = compose
    .split("\n  telegram-bridge:\n")[1]
    .split(/\n  [a-z][a-z0-9-]+:\n/)[0];
  assert.match(
    telegramSection,
    /TELEGRAM_RECEIPT_POLL_INTERVAL_MS: \$\{TELEGRAM_RECEIPT_POLL_INTERVAL_MS:-2000\}/,
  );
  assert.match(
    telegramSection,
    /TELEGRAM_ACTION_ACK_TIMEOUT_MS: \$\{TELEGRAM_ACTION_ACK_TIMEOUT_MS:-120000\}/,
  );
  assert.match(telegramSection, /STEWARD_CONTROL_API_TOKEN/);
  assert.doesNotMatch(telegramSection, /STEWARD_APPROVAL_API_TOKEN/);
});

test('read-only Buzz access failure degrades bridge health and successful access clears it',async()=>{
 let denied=true;
 const bridge=await createBridgeServer({env:{TELEGRAM_BRIDGE_MODE:'dispatch',BRIDGE_DATA_DIR:await mkdtemp(path.join(os.tmpdir(),'bridge-readiness-')),STEWARD_CONTROL_API_TOKEN:'x'},startLoops:false,telegram:telegramStub().client,buzz:{checkAccess:async()=>{if(denied)throw Error('private provider output');}},fetchImpl:async()=>({ok:true,json:async()=>({tasks:[]})}),readDigestLines:async()=>[],log:()=>{}});
 await bridge.runOutboundOnce();assert.equal(bridge.health.ok,false);assert.equal(bridge.health.lastErrorCode,'buzz_channel_unavailable');
 denied=false;await bridge.runOutboundOnce();assert.equal(bridge.health.ok,true);assert.equal(bridge.health.lastErrorCode,null);
});
