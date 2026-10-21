// Minimal Telegram Bot API client. Uses global fetch (no runtime dependencies).
//
// The bot token is a secret: it appears only in the request URL, and is never
// placed in a log line or an Error message. Callers that log thrown errors get
// the Telegram `description` field, never the URL that carries the token.

const API_BASE = "https://api.telegram.org";

export function createTelegramClient({
  botToken,
  fetchImpl = fetch,
  timeoutMs = 30_000,
  longPollTimeoutSeconds = 25,
} = {}) {
  if (!botToken) throw new Error("botToken is required");
  if (
    !Number.isInteger(longPollTimeoutSeconds) ||
    longPollTimeoutSeconds < 1 ||
    longPollTimeoutSeconds > 50
  ) {
    throw new Error("longPollTimeoutSeconds must be an integer from 1 to 50");
  }
  const endpoint = (method) => `${API_BASE}/bot${botToken}/${method}`;

  async function call(method, body, { signal, requestTimeoutMs = timeoutMs } = {}) {
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort(signal?.reason);
    if (signal?.aborted) abortFromCaller();
    else signal?.addEventListener("abort", abortFromCaller, { once: true });
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    let response;
    try {
      response = await fetchImpl(endpoint(method), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body || {}),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abortFromCaller);
    }
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok || !payload || payload.ok !== true) {
      // Surface only the Telegram-supplied reason. Never the URL (token) or method args.
      const description = payload && typeof payload.description === "string"
        ? payload.description
        : `Telegram ${method} failed with status ${response.status}`;
      throw new Error(description);
    }
    return payload.result;
  }

  return {
    getUpdates(offset, { signal } = {}) {
      const body = {
        timeout: longPollTimeoutSeconds,
        allowed_updates: ["message", "callback_query"],
      };
      if (Number.isFinite(offset)) body.offset = offset;
      return call("getUpdates", body, {
        signal,
        requestTimeoutMs: Math.max(
          timeoutMs,
          longPollTimeoutSeconds * 1_000 + 5_000,
        ),
      });
    },
    sendMessage(chatId, text, { inlineKeyboard } = {}) {
      const body = { chat_id: chatId, text, disable_web_page_preview: true };
      if (inlineKeyboard) body.reply_markup = { inline_keyboard: inlineKeyboard };
      return call("sendMessage", body);
    },
    answerCallbackQuery(callbackQueryId, text) {
      return call("answerCallbackQuery", { callback_query_id: callbackQueryId, text });
    },
    editMessageReplyMarkup(chatId, messageId, inlineKeyboard = []) {
      return call("editMessageReplyMarkup", {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: { inline_keyboard: inlineKeyboard },
      });
    },
  };
}
