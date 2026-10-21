import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createBridgeServer } from "./server.mjs";

async function setup(extra = {}) {
  const calls = [];
  let clock = 100_000_000;
  const lines = ["Org/Repo#7 — invalid"];
  const env = { TELEGRAM_BRIDGE_MODE: "dispatch", BRIDGE_DATA_DIR: await mkdtemp(path.join(os.tmpdir(), "digest-dedup-")), TELEGRAM_CHAT_ID: "fake", ...extra };
  const options = {
    env,
    startLoops: false,
    telegram: { async sendMessage(_chat, text) { calls.push(text); } },
    buzz: { async sendMessage() { throw new Error("synthetic mirror unavailable"); } },
    fetchImpl: async () => ({ ok: true, json: async () => ({ tasks: [] }) }),
    readDigestLines: async () => [...lines],
    now: () => clock,
    log() {},
  };
  const bridge = await createBridgeServer(options);
  return { bridge, options, env, calls, lines, advance(ms) { clock += ms; } };
}

test("Telegram daily throttle holds when Buzz fails and another entry arrives", async () => {
  const x = await setup();
  await x.bridge.runOutboundOnce();
  x.lines.push("Org/Repo#8 — new actionable entry");
  x.advance(60_000);
  await x.bridge.runOutboundOnce();
  assert.equal(x.calls.length, 1);
  x.advance(86_400_000);
  await x.bridge.runOutboundOnce();
  assert.equal(x.calls.length, 2);
  assert.match(x.calls[1], /#8/);
});

test("persisted semantic hashes survive restart and different content remains deliverable", async () => {
  const x = await setup({ DIGEST_MIN_INTERVAL_MS: "0" });
  await x.bridge.runOutboundOnce();
  const restarted = await createBridgeServer(x.options);
  x.lines.push(x.lines[0]);
  await restarted.runOutboundOnce();
  assert.equal(x.calls.length, 1);
  x.lines.push("Org/Repo#7 — fixed and ready");
  await restarted.runOutboundOnce();
  assert.equal(x.calls.length, 2);
  assert.match(x.calls[1], /fixed and ready/);
});

test("old partial-delivery state seeds consumed content and applies a conservative cooldown", async () => {
  const x = await setup();
  await writeFile(path.join(x.env.BRIDGE_DATA_DIR, "bridge-state.json"), JSON.stringify({ digestCursor: 0, telegramDigestCursor: 1, buzzDigestCursor: 0, lastDigestAt: 1 }));
  const upgraded = await createBridgeServer(x.options);
  x.lines.push(x.lines[0], "Org/Repo#8 — actionable");
  await upgraded.runOutboundOnce();
  assert.equal(x.calls.length, 0);
  x.advance(86_400_000);
  await upgraded.runOutboundOnce();
  assert.equal(x.calls.length, 1);
  assert.match(x.calls[0], /actionable/);
  assert.doesNotMatch(x.calls[0], /invalid/);
});

test("failed Telegram delivery does not consume lines or record success", async () => {
  const x = await setup({ DIGEST_MIN_INTERVAL_MS: "0" });
  let fail = true;
  x.options.telegram.sendMessage = async (_chat, text) => { if (fail) throw new Error("synthetic failure"); x.calls.push(text); };
  await x.bridge.runOutboundOnce();
  assert.equal(x.bridge.state.telegramDigestCursor, 0);
  assert.equal(x.bridge.state.lastTelegramDigestAt, 0);
  assert.deepEqual(x.bridge.state.telegramDigestHashes, []);
  fail = false;
  await x.bridge.runOutboundOnce();
  assert.equal(x.calls.length, 1);
});

test("persisted digest history is bounded and contains hashes only", async () => {
  const x = await setup({ DIGEST_MIN_INTERVAL_MS: "0" });
  x.lines.splice(0, 1, ...Array.from({ length: 2050 }, (_, i) => `synthetic issue ${i}`));
  await x.bridge.runOutboundOnce();
  const persisted = JSON.parse(await readFile(path.join(x.env.BRIDGE_DATA_DIR, "bridge-state.json"), "utf8"));
  assert.equal(persisted.telegramDigestHashes.length, 2048);
  assert.ok(persisted.telegramDigestHashes.every((hash) => /^[a-f0-9]{64}$/.test(hash)));
});

test("overlapping outbound polls share a delivery rather than send duplicate digests", async () => {
  const x = await setup({ DIGEST_MIN_INTERVAL_MS: "0" });
  let release;
  const wait = new Promise((resolve) => { release = resolve; });
  x.options.telegram.sendMessage = async (_chat, text) => { x.calls.push(text); await wait; };
  const first = x.bridge.runOutboundOnce();
  const second = x.bridge.runOutboundOnce();
  assert.equal(first, second);
  release();
  await Promise.all([first, second]);
  assert.equal(x.calls.length, 1);
});

test("duplicate digest content is quiet within a batch and after later appends", async () => {
  const x = await setup({ DIGEST_MIN_INTERVAL_MS: "0" });
  x.lines.push(x.lines[0]);
  await x.bridge.runOutboundOnce();
  assert.equal(x.calls.length, 1);
  assert.equal(x.calls[0].split("invalid").length - 1, 1);
  x.lines.push(x.lines[0]);
  await x.bridge.runOutboundOnce();
  assert.equal(x.calls.length, 1);
  assert.equal(x.bridge.state.telegramDigestCursor, 3);
});

test("digest-only pause keeps ordinary approval cards active", async () => {
  const x = await setup({ TELEGRAM_DIGEST_ENABLED: "false" });
  await x.bridge.runOutboundOnce();
  assert.equal(x.calls.length, 0);
  const approval = await createBridgeServer({
    env: { TELEGRAM_BRIDGE_MODE: "dispatch", TELEGRAM_DIGEST_ENABLED: "false", BRIDGE_DATA_DIR: await mkdtemp(path.join(os.tmpdir(), "digest-approval-")) }, startLoops: false,
    telegram: { async sendMessage(_chat, text) { x.calls.push(text); } },
    fetchImpl: async () => ({ ok: true, json: async () => ({ tasks: [{ id: "synthetic", status: "awaiting_approval" }] }) }),
    readDigestLines: async () => ["ignored digest"], now: () => 100_000_000, log() {},
  });
  await approval.runOutboundOnce();
  assert.equal(x.calls.length, 1);
  assert.match(x.calls[0], /Task synthetic/);
  assert.doesNotMatch(x.calls[0], /daily digest/);
});

test("Buzz collapses repeated checks and remembers them across restart without consuming a failed send", async () => {
  const x = await setup({ DIGEST_MIN_INTERVAL_MS: "0" });
  const posts = [];
  let fail = true;
  x.options.buzz.sendMessage = async (text) => {
    if (fail) throw new Error("synthetic offline");
    posts.push(text);
  };
  const bridge = await createBridgeServer(x.options);
  x.lines.push(x.lines[0]);
  await bridge.runOutboundOnce();
  assert.equal(bridge.state.buzzDigestCursor, 0);
  assert.deepEqual(bridge.state.buzzDigestHashes, []);
  fail = false;
  await bridge.runOutboundOnce();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].split("Org/Repo#7").length - 1, 1);
  const restarted = await createBridgeServer(x.options);
  x.lines.push(x.lines[0]);
  await restarted.runOutboundOnce();
  assert.equal(posts.length, 1);
  x.lines.push("Org/Repo#7 — fixed and ready");
  await restarted.runOutboundOnce();
  assert.equal(posts.length, 2);
  assert.match(posts[1], /fixed and ready/);
});
