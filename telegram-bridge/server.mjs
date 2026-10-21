// Telegram bridge composition + loops.
//
// Modes (TELEGRAM_BRIDGE_MODE): off | observe | dispatch (default observe).
//   off      — idle: only /healthz, no polling, no Telegram, no Buzz.
//   observe  — poll steward-control + the gatekeeper digest and LOG the outbound
//              cards that WOULD be sent; process no inbound updates.
//   dispatch — full behavior: send approval cards + digest to Telegram and relay
//              allowlisted inbound approve/deny/steer/cancel into Buzz.
//
// The bridge holds its OWN Buzz key (allowlisted in the steward-control channel)
// and posts `/steward ...` commands as signed replies; the existing Buzz->Steward
// verification is the approval authority. The bridge never holds an approval API
// token and this service never reads one.

import http from "node:http";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";

import {
  createActionJournal,
  createNonceStore,
  formatDigest,
  handleUpdate,
  planOutbound,
  reconcilePendingActions,
} from "./bridge.mjs";
import { createBuzzPublisher, isEventId } from "./buzz-publisher.mjs";
import { createTelegramClient } from "./telegram-client.mjs";

const STATE_FILE = "bridge-state.json";
const DIGEST_HASH_LIMIT = 2048;
const digestHash = (line) => createHash("sha256").update(String(line).trim()).digest("hex");
const VALID_MODES = new Set(["off", "observe", "dispatch"]);
const VALID_ACTIONS = new Set(["approve", "deny", "steer", "cancel"]);
const VALID_ACTION_STAGES = new Set([
  "sending",
  "buzz_sent",
  "steward_accepted",
  "started",
]);

function json(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
    "cache-control": "no-store",
  });
  res.end(body);
}

function parseAllowlist(csv) {
  return String(csv || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value) => Number(value))
    .filter((value) => Number.isInteger(value));
}

function boundedInteger(value, fallback, minimum, maximum) {
  const parsed = Number(value ?? fallback);
  return Number.isInteger(parsed) && parsed >= minimum && parsed <= maximum
    ? parsed
    : fallback;
}

function safePendingAction(value) {
  if (!value || typeof value !== "object") return null;
  if (typeof value.id !== "string" || value.id.length > 100) return null;
  if (typeof value.taskId !== "string" || value.taskId.length > 200) return null;
  if (!VALID_ACTIONS.has(value.action)) return null;
  if (value.buzzEventId !== null && !isEventId(value.buzzEventId)) return null;
  if (typeof value.chatId !== "string" || value.chatId.length > 100) return null;
  if (!Number.isFinite(Date.parse(value.submittedAt))) return null;
  if (!Number.isFinite(Date.parse(value.deadlineAt))) return null;
  if (!VALID_ACTION_STAGES.has(value.stage)) return null;
  return {
    id: value.id,
    taskId: value.taskId,
    action: value.action,
    buzzEventId: value.buzzEventId?.toLowerCase() || null,
    chatId: value.chatId,
    submittedAt: value.submittedAt,
    deadlineAt: value.deadlineAt,
    stage: value.stage,
  };
}

function safeCompletedAction(value) {
  const pending = safePendingAction({
    ...value,
    stage: VALID_ACTION_STAGES.has(value?.stage) ? value.stage : "started",
  });
  if (!pending) return null;
  if (!new Set(["terminal", "timed_out"]).has(value.stage)) return null;
  if (!Number.isFinite(Date.parse(value.completedAt))) return null;
  return {
    ...pending,
    stage: value.stage,
    completedAt: value.completedAt,
    ...(typeof value.code === "string" && value.code.length <= 100
      ? { code: value.code }
      : {}),
  };
}

export function digestDisplayLine(raw) {
  try {
    const entry = JSON.parse(raw);
    const issueRef = entry.repo && Number.isInteger(Number(entry.number))
      ? `${entry.repo}#${Number(entry.number)} — https://github.com/${entry.repo}/issues/${Number(entry.number)}`
      : "";
    const id = issueRef || entry.ticket || entry.taskId || entry.issue || entry.fingerprint || "";
    const reasons = {
      invalid: "Review says this item is no longer applicable; confirm relevance before investigating.",
      stale: "The evidence is out of date; check the current source before acting.",
      duplicate: "Another ticket already covers this work; use the existing ticket.",
      "needs-human": "The review could not reach a reliable conclusion; a human decision is needed.",
    };
    const summary = [entry.summary || entry.title || "", reasons[entry.reason] || entry.reason || entry.event || entry.action || ""].filter(Boolean).join(". ");
    return [id, summary].filter(Boolean).join(" — ") || String(raw).slice(0, 200);
  } catch {
    return String(raw).slice(0, 200);
  }
}

export async function createBridgeServer(overrides = {}) {
  const env = overrides.env || process.env;
  const log = overrides.log || ((...args) => console.log("[telegram-bridge]", ...args));
  const nowFn = overrides.now || (() => Date.now());

  const configured = Boolean(overrides.telegram || (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_ALLOWED_USER_IDS && env.TELEGRAM_CHAT_ID));
  const mode = configured ? (VALID_MODES.has(env.TELEGRAM_BRIDGE_MODE) ? env.TELEGRAM_BRIDGE_MODE : "observe") : "off";
  if (!configured) log("Telegram: not configured (disabled)");
  const port = Number(env.PORT || 8795);
  const dataDir = env.BRIDGE_DATA_DIR || "/data";
  const pollIntervalMs = Math.max(5_000, Number(env.BRIDGE_POLL_INTERVAL_MS || 60_000));
  const longPollTimeoutSeconds = boundedInteger(
    env.TELEGRAM_LONG_POLL_TIMEOUT_SECONDS,
    25,
    1,
    50,
  );
  const longPollRetryMs = boundedInteger(
    env.TELEGRAM_LONG_POLL_RETRY_MS,
    1_000,
    100,
    60_000,
  );
  const receiptPollIntervalMs = boundedInteger(
    env.TELEGRAM_RECEIPT_POLL_INTERVAL_MS,
    2_000,
    500,
    60_000,
  );
  const actionAckTimeoutMs = boundedInteger(
    env.TELEGRAM_ACTION_ACK_TIMEOUT_MS,
    120_000,
    10_000,
    1_800_000,
  );
  const minDigestIntervalMs = Number(env.DIGEST_MIN_INTERVAL_MS || 86_400_000);
  const telegramDigestEnabled = String(env.TELEGRAM_DIGEST_ENABLED ?? "true").toLowerCase() !== "false";
  const stewardUrl = String(env.STEWARD_CONTROL_URL || "http://steward-control:8792").replace(/\/+$/, "");
  const stewardToken = env.STEWARD_CONTROL_API_TOKEN || "";
  const digestPath = env.GATEKEEPER_DIGEST_PATH || "/automation-data/gatekeeper-digest.jsonl";
  const chatId = env.TELEGRAM_CHAT_ID || "";
  const allowlist = new Set(parseAllowlist(env.TELEGRAM_ALLOWED_USER_IDS));

  const fetchImpl = overrides.fetchImpl || globalThis.fetch;
  const telegram = overrides.telegram || (env.TELEGRAM_BOT_TOKEN
    ? createTelegramClient({
        botToken: env.TELEGRAM_BOT_TOKEN,
        fetchImpl,
        longPollTimeoutSeconds,
      })
    : null);
  const buzz = overrides.buzz || createBuzzPublisher({
    binary: env.BUZZ_BINARY || "/usr/local/bin/buzz",
    relayUrl: env.BUZZ_RELAY_URL || "",
    privateKey: env.TELEGRAM_BRIDGE_BUZZ_PRIVATE_KEY || "",
    channelId: env.BUZZ_CHANNEL_ID || "",
    log,
  });
  const readDigestLines = overrides.readDigestLines || (async () => {
    try {
      const raw = await readFile(digestPath, "utf8");
      return raw.split(/\r?\n/).filter((line) => line.trim()).map(digestDisplayLine);
    } catch (error) {
      if (error && error.code === "ENOENT") return [];
      log("could not read gatekeeper digest", error && error.message);
      return [];
    }
  });

  const nonces = overrides.nonces || createNonceStore({ now: nowFn });
  const confirmations = overrides.confirmations || new Map();

  // Runtime + persisted state. Digest cursors are per delivery target so a
  // failed Buzz mirror cannot cause a successful Telegram delivery to repeat.
  // Confirmations and lastPollAt are runtime only.
  const state = {
    notifiedTasks: [],
    notifiedPolicyTasks: [],
    digestCursor: 0,
    telegramDigestCursor: 0,
    buzzDigestCursor: 0,
    lastDigestAt: 0,
    lastTelegramDigestAt: 0,
    telegramDigestHashes: [],
    buzzDigestHashes: [],
    lastBuzzDigestAt: 0,
    updateOffset: 0,
    pendingActions: [],
    completedActions: [],
  };
  const stateFilePath = path.join(dataDir, STATE_FILE);
  let lastPollAt = null;
  let lastReceiptPollAt = null;
  let lastErrorCode = null;
  let buzzDeliveryError = null;
  const loggedCards = new Set();
  let loggedDigestCount = 0;
  let seedTelegramHistory = false;
  let seedBuzzHistory = false;

  try {
    const parsed = JSON.parse(await readFile(stateFilePath, "utf8"));
    if (parsed && typeof parsed === "object") {
      state.notifiedTasks = Array.isArray(parsed.notifiedTasks) ? parsed.notifiedTasks : [];
      state.notifiedPolicyTasks = Array.isArray(parsed.notifiedPolicyTasks) ? parsed.notifiedPolicyTasks : [];
      state.digestCursor = Number(parsed.digestCursor || 0);
      state.telegramDigestCursor = Number(parsed.telegramDigestCursor ?? state.digestCursor);
      state.buzzDigestCursor = Number(parsed.buzzDigestCursor ?? state.digestCursor);
      state.lastDigestAt = Number(parsed.lastDigestAt || 0);
      state.lastTelegramDigestAt = Number(parsed.lastTelegramDigestAt ?? parsed.lastDigestAt ?? 0);
      state.telegramDigestHashes = Array.isArray(parsed.telegramDigestHashes)
        ? parsed.telegramDigestHashes.filter((hash) => /^[a-f0-9]{64}$/.test(hash)).slice(-DIGEST_HASH_LIMIT)
        : [];
      seedTelegramHistory = !Array.isArray(parsed.telegramDigestHashes) && state.telegramDigestCursor > 0;
      state.buzzDigestHashes = Array.isArray(parsed.buzzDigestHashes)
        ? parsed.buzzDigestHashes.filter((hash) => /^[a-f0-9]{64}$/.test(hash)).slice(-DIGEST_HASH_LIMIT) : [];
      seedBuzzHistory = !Array.isArray(parsed.buzzDigestHashes) && state.buzzDigestCursor > 0;
      state.lastBuzzDigestAt = Number(parsed.lastBuzzDigestAt ?? parsed.lastDigestAt ?? 0);
      // The old aggregate clock could stay stale after successful Telegram
      // delivery. Start a conservative cooldown when upgrading that state.
      if (parsed.lastTelegramDigestAt === undefined && state.telegramDigestCursor > state.digestCursor) {
        state.lastTelegramDigestAt = nowFn();
      }
      state.updateOffset = Number(parsed.updateOffset || 0);
      state.pendingActions = (Array.isArray(parsed.pendingActions)
        ? parsed.pendingActions
        : []
      ).map(safePendingAction).filter(Boolean);
      state.completedActions = (Array.isArray(parsed.completedActions)
        ? parsed.completedActions
        : []
      ).map(safeCompletedAction).filter(Boolean).slice(-100);
    }
  } catch (error) {
    if (error && error.code !== "ENOENT") log("ignoring unreadable bridge-state.json", error.message);
  }

  async function persistState() {
    await mkdir(dataDir, { recursive: true });
    const temporary = `${stateFilePath}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, stateFilePath);
  }

  async function stewardGet(pathWithQuery) {
    const response = await fetchImpl(`${stewardUrl}${pathWithQuery}`, {
      headers: { authorization: `Bearer ${stewardToken}` },
    });
    if (!response.ok) throw new Error(`steward-control ${pathWithQuery} returned ${response.status}`);
    return response.json();
  }

  async function fetchAllTasks() {
    const payload = await stewardGet("/integrations/steward/v1/tasks");
    return Array.isArray(payload && payload.tasks) ? payload.tasks : [];
  }

  async function fetchTask(taskId) {
    return stewardGet(`/integrations/steward/v1/tasks/${encodeURIComponent(taskId)}`);
  }

  const actionJournal = createActionJournal({
    state,
    persistState,
    now: nowFn,
    ackTimeoutMs: actionAckTimeoutMs,
  });

  async function runReceiptOnce() {
    if (mode !== "dispatch" || !telegram) {
      return { pending: 0, completed: 0, errors: 0, ok: true };
    }
    lastReceiptPollAt = new Date(nowFn()).toISOString();
    try {
      const result = await reconcilePendingActions({
        state,
        fetchTask,
        telegram,
        persistState,
        now: nowFn,
        log,
      });
      if (result.errors > 0) {
        lastErrorCode = "steward_receipt_poll_failed";
        return { ...result, ok: false };
      }
      if (lastErrorCode === "steward_receipt_poll_failed") {
        lastErrorCode = null;
      }
      return { ...result, ok: true };
    } catch (error) {
      lastErrorCode = "steward_receipt_poll_failed";
      log("receipt reconciliation failed", error?.message || String(error));
      return {
        pending: state.pendingActions.length,
        completed: state.completedActions.length,
        errors: 1,
        ok: false,
      };
    }
  }

  function cardKeyboard(taskId, approvalId = "") {
    const approveNonce = nonces.issue(taskId, "approve", approvalId);
    const denyNonce = nonces.issue(taskId, "deny", approvalId);
    return [[
      { text: "Approve", callback_data: `${approvalId ? "v2" : "v1"}|approve|${taskId}|${approveNonce}${approvalId ? `|${approvalId}` : ""}` },
      { text: "Deny", callback_data: `${approvalId ? "v2" : "v1"}|deny|${taskId}|${denyNonce}${approvalId ? `|${approvalId}` : ""}` },
    ]];
  }

  let outboundInFlight = null;
  function runOutboundOnce() {
    if (outboundInFlight) return outboundInFlight;
    outboundInFlight = runOutboundBody().finally(() => { outboundInFlight = null; });
    return outboundInFlight;
  }

  async function runOutboundBody() {
    if (mode === "off") return;
    let allTasks = [];
    let digestLines = [];
    try {
      allTasks = await fetchAllTasks();
    } catch (error) {
      log("pending-task poll failed", error && error.message);
    }
    try {
      digestLines = await readDigestLines();
    } catch (error) {
      log("digest read failed", error && error.message);
    }
    const pendingTasks = allTasks.filter((task) => task?.status === "awaiting_approval");
    const plan = planOutbound({ pendingTasks, allTasks, digestLines, state, now: nowFn(), minDigestIntervalMs });
    lastPollAt = new Date(nowFn()).toISOString();
    if (mode === "dispatch" && buzz.available !== false && buzz.checkAccess) {
      try { await buzz.checkAccess(); buzzDeliveryError = null; }
      catch { buzzDeliveryError = "buzz_channel_unavailable"; }
    }

    if (mode === "observe") {
      for (const card of plan.cards) {
        if (loggedCards.has(card.taskId)) continue;
        loggedCards.add(card.taskId);
        log("observe: would send approval card\n" + card.text);
      }
      for (const notification of plan.policyNotifications) log("observe: would send Tier-1 post-hoc notification\n" + notification.text);
      if (plan.digest && plan.digest.lines.length > loggedDigestCount) {
        loggedDigestCount = plan.digest.lines.length;
        log("observe: would send gatekeeper digest\n" + plan.digest.text);
      }
      return; // never persists plan state, so promotion to dispatch re-sends
    }

    // dispatch
    const sent = [];
    for (const card of plan.cards) {
      try {
        await telegram.sendMessage(chatId, card.text, { inlineKeyboard: cardKeyboard(card.taskId, card.approvalId) });
        sent.push(card.notificationKey || card.taskId);
      } catch (error) {
        log("approval card send failed", card.taskId, error && error.message);
      }
    }
    const policySent = [];
    for (const notification of plan.policyNotifications) {
      try {
        await telegram.sendMessage(chatId, notification.text);
        policySent.push(notification.taskId);
      } catch (error) {
        log("Tier-1 post-hoc notification failed", notification.taskId, error && error.message);
      }
    }
    let digestProgressed = false;
    if (seedTelegramHistory && mode === "dispatch") {
      state.telegramDigestHashes = [...new Set(digestLines.slice(0, state.telegramDigestCursor).map(digestHash))].slice(-DIGEST_HASH_LIMIT);
      seedTelegramHistory = false;
      digestProgressed = true;
    }
    if (seedBuzzHistory) {
      state.buzzDigestHashes = [...new Set(digestLines.slice(0, state.buzzDigestCursor).map(digestHash))].slice(-DIGEST_HASH_LIMIT);
      seedBuzzHistory = false;
      digestProgressed = true;
    }
    if (plan.digest) {
      const seen = new Set(state.telegramDigestHashes);
      const telegramLines = digestLines.slice(state.telegramDigestCursor).filter((line) => {
        const hash = digestHash(line);
        if (!String(line).trim() || seen.has(hash)) return false;
        seen.add(hash);
        return true;
      });
      if (!telegramDigestEnabled || (!telegramLines.length && state.telegramDigestCursor < digestLines.length)) {
        // Consume duplicate-only appends quietly; never send an empty header.
        state.telegramDigestCursor = digestLines.length;
        digestProgressed = true;
      } else if (telegramLines.length && nowFn() - state.lastTelegramDigestAt >= minDigestIntervalMs) {

        try {
          await telegram.sendMessage(chatId, formatDigest(telegramLines));
          state.telegramDigestCursor = digestLines.length;
          state.lastTelegramDigestAt = nowFn();
          state.telegramDigestHashes = [...seen].slice(-DIGEST_HASH_LIMIT);
          digestProgressed = true;
        } catch (error) {
          log("Telegram digest send failed", error && error.message);
        }
      }
      const buzzSeen = new Set(state.buzzDigestHashes);
      const buzzLines = digestLines.slice(state.buzzDigestCursor).filter((line) => {
        const hash = digestHash(line);
        if (!String(line).trim() || buzzSeen.has(hash)) return false;
        buzzSeen.add(hash);
        return true;
      });
      if (!buzzLines.length && state.buzzDigestCursor < digestLines.length) {
        state.buzzDigestCursor = digestLines.length;
        digestProgressed = true;
      } else if (buzz.available !== false && buzzLines.length && nowFn() - state.lastBuzzDigestAt >= minDigestIntervalMs) {
        try {
          await buzz.sendMessage(formatDigest(buzzLines));
          buzzDeliveryError = null;
          state.buzzDigestCursor = digestLines.length;
          state.lastBuzzDigestAt = nowFn();
          state.buzzDigestHashes = [...buzzSeen].slice(-DIGEST_HASH_LIMIT);
          digestProgressed = true;
        } catch (error) {
          buzzDeliveryError = "buzz_delivery_failed";
          log("Buzz digest mirror failed");
        }
      }
      if (state.telegramDigestCursor >= digestLines.length && state.buzzDigestCursor >= digestLines.length) {
        state.digestCursor = digestLines.length;
        state.lastDigestAt = nowFn();
      }
    }
    if (sent.length || policySent.length || digestProgressed) {
      state.notifiedTasks = [...new Set([...state.notifiedTasks, ...sent])];
      state.notifiedPolicyTasks = [...new Set([...state.notifiedPolicyTasks, ...policySent])];
      try {
        await persistState();
      } catch (error) {
        log("state persist failed", error && error.message);
      }
    }
  }

  async function runInboundOnce(signal) {
    if (mode !== "dispatch") return true;
    if (allowlist.size === 0) return true; // empty allowlist disables inbound entirely
    if (!telegram) return true;
    let updates = [];
    try {
      updates = await telegram.getUpdates(state.updateOffset || undefined, {
        signal,
      });
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError") return true;
      lastErrorCode = "telegram_long_poll_failed";
      log("getUpdates failed", error && error.message);
      return false;
    }
    if (lastErrorCode === "telegram_long_poll_failed") {
      lastErrorCode = null;
    }
    let advanced = false;
    for (const update of Array.isArray(updates) ? updates : []) {
      if (Number.isFinite(update.update_id)) {
        state.updateOffset = update.update_id + 1;
        advanced = true;
      }
      try {
        await handleUpdate(update, {
          allowlist,
          nonces,
          confirmations,
          telegram,
          buzz,
          fetchTask,
          actionJournal,
          now: nowFn,
          log,
        });
      } catch (error) {
        log("handleUpdate failed", error && error.message);
      }
    }
    if (advanced) {
      try {
        await persistState();
      } catch (error) {
        log("state persist failed", error && error.message);
      }
    }
    return true;
  }

  function longPollState() {
    if (mode !== "dispatch" || allowlist.size === 0 || !telegram) {
      return "disabled";
    }
    if (inboundInFlight) return "polling";
    if (!inboundStarted) return "stopped";
    return lastErrorCode === "telegram_long_poll_failed" ? "retrying" : "waiting";
  }

  function healthState() {
    const submittedTimes = state.pendingActions
      .map((action) => Date.parse(action.submittedAt))
      .filter(Number.isFinite);
    const oldestPendingActionAgeMs = submittedTimes.length
      ? Math.max(0, nowFn() - Math.min(...submittedTimes))
      : null;
    return {
      ok: (buzz.available === false || !buzzDeliveryError) && !lastErrorCode,
      buzzAvailable: buzz.available !== false,
      configured,
      mode,
      lastPollAt,
      pendingConfirmations: confirmations.size,
      longPollState: longPollState(),
      pendingActions: state.pendingActions.length,
      oldestPendingActionAgeMs,
      lastReceiptPollAt,
      lastErrorCode: buzzDeliveryError || lastErrorCode,
      buzzDeliveryError,
    };
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://telegram-bridge.internal");
    if (req.method === "GET" && url.pathname === "/healthz") {
      json(res, 200, healthState());
      return;
    }
    json(res, 404, { error: "not found" });
  });

  const setTimeoutImpl = overrides.setTimeoutImpl || setTimeout;
  const clearTimeoutImpl = overrides.clearTimeoutImpl || clearTimeout;
  const setIntervalImpl = overrides.setIntervalImpl || setInterval;
  const clearIntervalImpl = overrides.clearIntervalImpl || clearInterval;
  let outboundTimer = null;
  let inboundTimer = null;
  let inboundController = null;
  let inboundInFlight = null;
  let inboundStarted = false;
  let receiptTimer = null;
  let receiptInFlight = null;
  let receiptStarted = false;
  let receiptFailures = 0;
  let stopping = false;

  function scheduleInbound(delayMs) {
    if (stopping || !inboundStarted || inboundTimer) return;
    inboundTimer = setTimeoutImpl(() => {
      inboundTimer = null;
      return pollInbound();
    }, delayMs);
    inboundTimer.unref?.();
  }

  async function pollInbound() {
    if (stopping || inboundInFlight) return;
    inboundController = new AbortController();
    const request = runInboundOnce(inboundController.signal);
    inboundInFlight = request;
    let succeeded = true;
    try {
      succeeded = await request;
    } finally {
      inboundInFlight = null;
      inboundController = null;
    }
    scheduleInbound(succeeded ? 0 : longPollRetryMs);
  }

  function startInboundLoop() {
    if (inboundStarted || stopping || mode !== "dispatch") return;
    if (allowlist.size === 0 || !telegram) return;
    inboundStarted = true;
    scheduleInbound(0);
  }

  function scheduleReceipt(delayMs) {
    if (stopping || !receiptStarted || receiptTimer) return;
    receiptTimer = setTimeoutImpl(() => {
      receiptTimer = null;
      return pollReceipt();
    }, delayMs);
    receiptTimer.unref?.();
  }

  async function pollReceipt() {
    if (stopping || receiptInFlight) return;
    const request = runReceiptOnce();
    receiptInFlight = request;
    let result;
    try {
      result = await request;
    } finally {
      receiptInFlight = null;
    }
    if (result.ok) {
      receiptFailures = 0;
    } else {
      receiptFailures += 1;
    }
    const multiplier = result.ok
      ? 1
      : 2 ** Math.min(Math.max(receiptFailures - 1, 0), 4);
    scheduleReceipt(Math.min(30_000, receiptPollIntervalMs * multiplier));
  }

  function startReceiptLoop() {
    if (receiptStarted || stopping || mode !== "dispatch" || !telegram) return;
    receiptStarted = true;
    scheduleReceipt(0);
  }

  async function stopLoops() {
    stopping = true;
    inboundStarted = false;
    if (outboundTimer) clearIntervalImpl(outboundTimer);
    outboundTimer = null;
    if (inboundTimer) clearTimeoutImpl(inboundTimer);
    inboundTimer = null;
    receiptStarted = false;
    if (receiptTimer) clearTimeoutImpl(receiptTimer);
    receiptTimer = null;
    inboundController?.abort();
    try {
      await inboundInFlight;
    } catch {
      // The external abort is the expected shutdown path.
    }
    try {
      await receiptInFlight;
    } catch {
      // Receipt reconciliation drains during shutdown; failures are reported in health.
    }
  }

  const startLoops = overrides.startLoops ?? (mode !== "off");
  if (startLoops && mode !== "off") {
    outboundTimer = setIntervalImpl(
      () => void runOutboundOnce(),
      pollIntervalMs,
    );
    outboundTimer.unref?.();
    void runOutboundOnce();
    startInboundLoop();
    startReceiptLoop();
  }
  server.on("close", () => {
    void stopLoops();
  });

  return {
    server,
    mode,
    state,
    allowlist,
    nonces,
    confirmations,
    runOutboundOnce,
    runInboundOnce,
    runReceiptOnce,
    startInboundLoop,
    startReceiptLoop,
    stopLoops,
    fetchTask,
    get health() {
      return healthState();
    },
    get lastPollAt() {
      return lastPollAt;
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const bridge = await createBridgeServer();
  const { server, mode } = bridge;
  if (mode !== "off" && !process.env.STEWARD_CONTROL_API_TOKEN) {
    throw new Error("STEWARD_CONTROL_API_TOKEN is required outside off mode");
  }
  const port = Number(process.env.PORT || 8795);
  server.listen(port, "0.0.0.0", () => console.log(`[telegram-bridge] listening on :${port} (mode ${mode})`));
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[telegram-bridge] received ${signal}; closing`);
    await bridge.stopLoops();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}
