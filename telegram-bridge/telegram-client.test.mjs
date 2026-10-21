import assert from "node:assert/strict";
import test from "node:test";

import { createTelegramClient } from "./telegram-client.mjs";

test("a non-ok Telegram response throws the description and never the bot token", async () => {
  const token = "SECRET-BOT-TOKEN-123";
  const fetchImpl = async () => ({
    ok: false,
    status: 403,
    json: async () => ({ ok: false, description: "Forbidden: bot was blocked by the user" }),
  });
  const client = createTelegramClient({ botToken: token, fetchImpl });
  await assert.rejects(
    () => client.sendMessage(1, "hi"),
    (error) => {
      assert.equal(error.message, "Forbidden: bot was blocked by the user");
      assert.ok(!error.message.includes(token), "error message must not contain the token");
      assert.ok(!String(error.stack).includes(token), "error stack must not contain the token");
      return true;
    },
  );
});

test("sendMessage targets the bot method URL with a JSON body and inline keyboard", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 5 } }) };
  };
  const client = createTelegramClient({ botToken: "abc", fetchImpl });
  const keyboard = [[{ text: "Approve", callback_data: "v1|approve|T|nonce" }]];
  const result = await client.sendMessage(42, "hello", { inlineKeyboard: keyboard });

  assert.deepEqual(result, { message_id: 5 });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/botabc\/sendMessage$/);
  assert.equal(calls[0].options.method, "POST");
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.chat_id, 42);
  assert.equal(body.text, "hello");
  assert.deepEqual(body.reply_markup.inline_keyboard, keyboard);
});

test("getUpdates uses bounded Telegram long polling and forwards the offset", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return { ok: true, status: 200, json: async () => ({ ok: true, result: [] }) };
  };
  const client = createTelegramClient({ botToken: "t", fetchImpl });
  await client.getUpdates(99);
  await client.answerCallbackQuery("cq1", "done");

  assert.match(calls[0].url, /\/getUpdates$/);
  assert.equal(calls[0].body.offset, 99);
  assert.equal(calls[0].body.timeout, 25);
  assert.deepEqual(calls[0].body.allowed_updates, [
    "message",
    "callback_query",
  ]);
  assert.match(calls[1].url, /\/answerCallbackQuery$/);
  assert.equal(calls[1].body.callback_query_id, "cq1");
  assert.equal(calls[1].body.text, "done");
});

test("an external abort signal cancels an in-flight getUpdates request", async () => {
  let observedSignal;
  const fetchImpl = async (_url, options) => {
    observedSignal = options.signal;
    return new Promise((_resolve, reject) => {
      options.signal.addEventListener(
        "abort",
        () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        { once: true },
      );
    });
  };
  const client = createTelegramClient({ botToken: "t", fetchImpl });
  const controller = new AbortController();
  const request = client.getUpdates(undefined, { signal: controller.signal });
  controller.abort();
  await assert.rejects(request, { name: "AbortError" });
  assert.equal(observedSignal.aborted, true);
});

test("editMessageReplyMarkup removes a consumed inline keyboard", async () => {
  const calls = [];
  const client = createTelegramClient({
    botToken: "t",
    fetchImpl: async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: true }),
      };
    },
  });
  await client.editMessageReplyMarkup(111, 44, []);
  assert.match(calls[0].url, /\/editMessageReplyMarkup$/);
  assert.deepEqual(calls[0].body, {
    chat_id: 111,
    message_id: 44,
    reply_markup: { inline_keyboard: [] },
  });
});
