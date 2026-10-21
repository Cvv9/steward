// Telegram bridge core logic. Every side effect (Telegram, Buzz, steward-control
// reads, the clock) is injected, so this module is a set of near-pure functions
// that the server composes and the tests drive directly.
//
// Trust model: this bridge is another keyboard for Buzz, NOT a second approval
// path. Inbound approve/deny/steer/cancel become `/steward ...` commands posted as
// signed Buzz replies from the bridge's OWN allowlisted key; the existing
// Buzz->Steward verification then decides. The bridge never holds an approval API
// token and this file never references one.

import crypto from "node:crypto";

import { isEventId } from "./buzz-publisher.mjs";

const DEFAULT_NONCE_TTL_MS = 86_400_000; // 24h
const DEFAULT_CONFIRM_TTL_MS = 600_000; // 10 min
const DEFAULT_DIGEST_MIN_INTERVAL_MS = 86_400_000; // 24h
const DEFAULT_ACTION_ACK_TIMEOUT_MS = 120_000; // 2 min
const COMPLETED_ACTION_CAP = 100;
const INSTRUCTION_EXCERPT_CAP = 200;
const TERMINAL_TASK_STATUSES = new Set([
  "completed",
  "failed",
  "denied",
  "cancelled",
  "interrupted",
]);

export const HELP_TEXT = [
  "Acme Telegram bridge — this is a keyboard for Buzz, not a second approval path.",
  "- Tap Approve/Deny on a task card.",
  "- After Approve, tap Confirm within 10 minutes to post the signed Buzz approval.",
  "- CONFIRM <taskId> remains available as a private-chat fallback.",
  "- /steward steer <taskId> <instruction>",
  "- /steward cancel <taskId>",
].join("\n");

// Per-action, single-use, expiring nonces embedded in inline-keyboard callback
// data. A replayed button press consumes nothing the second time.
export function createNonceStore({ ttlMs = DEFAULT_NONCE_TTL_MS, now = Date.now } = {}) {
  const entries = new Map(); // key -> expiresAt
  const keyOf = (taskId, action, nonce) => `${taskId}|${action}|${nonce}`;
  return {
    issue(taskId, action, approvalId = "") {
      const nonce = crypto.randomBytes(8).toString("hex");
      entries.set(keyOf(taskId, action, nonce), { expiresAt: now() + ttlMs, approvalId });
      return nonce;
    },
    consume(taskId, action, nonce, approvalId = "") {
      const key = keyOf(taskId, action, nonce);
      const entry = entries.get(key);
      if (!entry) return false;
      entries.delete(key); // single-use, even when expired
      return entry.expiresAt > now() && entry.approvalId === approvalId;
    },
  };
}

function firstLineExcerpt(instruction) {
  if (typeof instruction !== "string" || !instruction.trim()) return "";
  const firstLine = instruction.split(/\r?\n/).find((line) => line.trim()) || "";
  const trimmed = firstLine.trim();
  if (/^[\[{]|STEWARD_CONTROL_JSON|"[^"\n]+"\s*:|^Warning:|^diff --git/.test(trimmed)) return "";
  return trimmed.length > INSTRUCTION_EXCERPT_CAP
    ? `${trimmed.slice(0, INSTRUCTION_EXCERPT_CAP)}…`
    : trimmed;
}

function repositoryNames(repositories) {
  if (!Array.isArray(repositories)) return [];
  return repositories
    .map((repo) => (typeof repo === "string" ? repo : (repo && (repo.repo || repo.name)) || ""))
    .filter(Boolean);
}

// Deliberately narrow: id, status, source, repository NAMES, created time, and a
// short first-line instruction excerpt. Never full content, audit, evidence, diff,
// or tokens — those stay only in the durable task record.
export function sanitizeCard(task) {
  const repos = repositoryNames(task && task.repositories);
  const lines = [
    `Task ${task && task.id}`,
    `Status: ${(task && task.status) || "unknown"}`,
    `Source: ${(task && task.source) || "unknown"}`,
    `Repositories: ${repos.length ? repos.join(", ") : "none"}`,
    `Created: ${(task && task.createdAt) || "unknown"}`,
  ];
  const excerpt = firstLineExcerpt(task && task.instruction);
  if (excerpt) lines.push(`Instruction: ${excerpt}`);
  const permission = firstLineExcerpt(task?.approval?.action);
  lines.push(`Permission requested: ${permission || "Review the task in Buzz before approving."}`);
  const boundary = firstLineExcerpt(task?.approval?.risk);
  if (boundary) lines.push(`Boundary: ${boundary}`);
  if (task?.approval?.id) lines.push(`Decision: ${task.approval.id}`);
  lines.push("Approve or Deny below. Approval posts to the Buzz thread as a signed event.");
  return lines.join("\n");
}

export function sanitizePolicyNotification(task) {
  const repos = repositoryNames(task && task.repositories);
  return [
    `Tier-1 policy action ${task && task.id}`,
    `Status: ${(task && task.status) || "unknown"}`,
    `Action: ${(task && task.autonomy && task.autonomy.action) || "unknown"}`,
    `Service: ${(task && task.autonomy && task.autonomy.service) || "unknown"}`,
    `Repositories: ${repos.length ? repos.join(", ") : "none"}`,
  ].join("\n");
}

export function formatDigest(lines) {
  const items = new Map();
  for (const value of lines) {
    const line = String(value).trim();
    if (!line) continue;
    const ticket = /^([\w.-]+\/[\w.-]+#[1-9]\d*)\b/.exec(line)?.[1];
    items.set(ticket || line, line);
  }
  const visible = [...items.values()].slice(0, 10);
  const body = visible.map((line) => `- ${line.slice(0, 300)}`);
  if (items.size > visible.length) body.push(`- ${items.size - visible.length} more items remain in the tracker.`);
  return ["Ticket review — changes that need attention", `${items.size} distinct item${items.size === 1 ? '' : 's'}; repeated checks are grouped.`, ...body,
    "These are recorded review results. They do not prove a current CI failure or a production outage."].join("\n");
}

// Pure: decides which approval cards and (throttled) gatekeeper digest to emit,
// and the state to persist. The server attaches fresh approve+deny nonces from
// the nonce store when it actually sends each card.
export function planOutbound({
  pendingTasks = [],
  allTasks = [],
  digestLines = [],
  state = {},
  now = Date.now(),
  minDigestIntervalMs = DEFAULT_DIGEST_MIN_INTERVAL_MS,
} = {}) {
  const notified = new Set(state.notifiedTasks || []);
  const cards = [];
  const policyNotifications = [];
  const newlyNotified = [];
  for (const task of pendingTasks) {
    if (!task || task.status !== "awaiting_approval") continue;
    const notificationKey = task.approval?.id ? `${task.id}:${task.approval.id}` : task.id;
    if (notified.has(notificationKey)) continue;
    cards.push({ taskId: task.id, text: sanitizeCard(task), ...(task.approval?.id ? { approvalId: task.approval.id, notificationKey } : {}) });
    newlyNotified.push(notificationKey);
  }
  const notifiedPolicy = new Set(state.notifiedPolicyTasks || []);
  for (const task of Array.isArray(allTasks) ? allTasks : []) {
    if (!task || notifiedPolicy.has(task.id)) continue;
    if (!(task.audit || []).some((entry) => entry?.type === "policy_approved")) continue;
    policyNotifications.push({ taskId: task.id, text: sanitizePolicyNotification(task) });
  }

  const cursor = Number(state.digestCursor || 0);
  const lastDigestAt = Number(state.lastDigestAt || 0);
  const newLines = digestLines.slice(cursor);
  const sendDigest = newLines.length > 0 && now - lastDigestAt >= minDigestIntervalMs;
  const digest = sendDigest ? { lines: newLines, text: formatDigest(newLines) } : null;

  const nextState = {
    ...state,
    notifiedTasks: [...notified, ...newlyNotified],
    notifiedPolicyTasks: [...notifiedPolicy, ...policyNotifications.map((item) => item.taskId)],
    digestCursor: sendDigest ? digestLines.length : cursor,
    lastDigestAt: sendDigest ? now : lastDigestAt,
  };

  return { cards, policyNotifications, digest, nextState };
}

function parseCallbackData(data) {
  const parts = String(data || "").split("|");
  if (!((parts.length === 4 && parts[0] === 'v1') || (parts.length === 5 && parts[0] === 'v2'))) return null;
  const [, action, taskId, nonce, approvalId] = parts;
  if (approvalId && !/^D-[a-f0-9]{10}$/.test(approvalId)) return null;
  if (action !== "approve" && action !== "deny" && action !== "confirm") return null;
  if (!taskId || !nonce) return null;
  return { action, taskId, nonce, ...(approvalId ? { approvalId } : {}) };
}

function isAllowed(allowlist, id) {
  if (typeof id !== "number") return false;
  if (allowlist instanceof Set) return allowlist.has(id);
  return Array.isArray(allowlist) && allowlist.includes(id);
}

function shortReason(error) {
  const message = error && error.message ? String(error.message) : String(error);
  return message.slice(0, 120);
}

async function safe(fn, log) {
  try {
    return await fn();
  } catch (error) {
    log("telegram delivery failed", error && error.message ? error.message : String(error));
    return null;
  }
}

function buzzEventId(result) {
  const eventId = result && result.event_id;
  return isEventId(eventId) ? eventId.toLowerCase() : null;
}

function actionNoun(action) {
  return {
    approve: "approval",
    deny: "denial",
    steer: "instruction",
    cancel: "cancellation",
  }[action] || "command";
}

function completedAction(state, action, stage, completedAt, code) {
  state.pendingActions = state.pendingActions.filter(
    (candidate) => candidate.id !== action.id,
  );
  state.completedActions ||= [];
  state.completedActions.push({
    ...action,
    stage,
    completedAt,
    ...(code ? { code } : {}),
  });
  state.completedActions = state.completedActions.slice(-COMPLETED_ACTION_CAP);
}

export function createActionJournal({
  state,
  persistState,
  now = Date.now,
  ackTimeoutMs = DEFAULT_ACTION_ACK_TIMEOUT_MS,
} = {}) {
  state.pendingActions ||= [];
  state.completedActions ||= [];
  const persist = typeof persistState === "function" ? persistState : async () => {};

  return {
    async reserve({ taskId, action, chatId }) {
      const submittedAtMs = now();
      const record = {
        id: crypto.randomUUID(),
        taskId: String(taskId),
        action: String(action),
        buzzEventId: null,
        chatId: String(chatId),
        submittedAt: new Date(submittedAtMs).toISOString(),
        deadlineAt: new Date(submittedAtMs + ackTimeoutMs).toISOString(),
        stage: "sending",
      };
      state.pendingActions.push(record);
      await persist();
      return record;
    },

    async markBuzzSent(id, eventId) {
      if (!isEventId(eventId)) throw new Error("invalid Buzz event id");
      const record = state.pendingActions.find((candidate) => candidate.id === id);
      if (!record) throw new Error("pending action reservation was not found");
      record.buzzEventId = eventId.toLowerCase();
      record.stage = "buzz_sent";
      await persist();
      return record;
    },

    async markNotSent(id, code = "buzz_send_failed") {
      const record = state.pendingActions.find((candidate) => candidate.id === id);
      if (!record) return;
      completedAction(
        state,
        record,
        "terminal",
        new Date(now()).toISOString(),
        code,
      );
      await persist();
    },
  };
}

function rejectionMessage(action) {
  const noun = actionNoun(action.action);
  const prefix = `❌ Steward rejected the ${noun} for ${action.taskId}`;
  return {
    stale_base: `${prefix} because the repository changed. Review it in Buzz.`,
    stale_project_intelligence: `${prefix} because the project evidence changed. Review it in Buzz.`,
    documentation_drift: `${prefix} because project documentation would become stale. Review it in Buzz.`,
    invalid_state: `${prefix} because the task state no longer allows it. Check Buzz.`,
    unauthorized: `${prefix} because the bridge identity is not authorized. Check Buzz.`,
    internal_error: `${prefix} because Steward hit an internal error. Check Buzz.`,
  }[action.code] || `${prefix}. Check Buzz.`;
}

function timeoutMessage(action, ambiguous = false) {
  const noun = actionNoun(action.action);
  if (ambiguous) {
    return `⚠️ Could not verify whether the ${noun} for ${action.taskId} reached Buzz. Check Buzz before retrying.`;
  }
  return `⚠️ ${noun[0].toUpperCase()}${noun.slice(1)} was sent for ${action.taskId}, but Steward has not acknowledged it yet. Check Buzz.`;
}

function queuedMessage(action) {
  const noun = actionNoun(action.action);
  return `✅ Steward accepted the ${noun} for ${action.taskId}. Task queued.`;
}

function startedMessage(action, alreadyAcknowledged) {
  if (alreadyAcknowledged) return `▶️ Work started on ${action.taskId}.`;
  if (action.action === "steer") {
    return `▶️ Steward accepted the instruction for ${action.taskId} and work is running.`;
  }
  return `▶️ Steward accepted the ${actionNoun(action.action)} for ${action.taskId} and started work.`;
}

function terminalMessage(action, status) {
  const noun = actionNoun(action.action);
  if (action.action === "deny" && status === "denied") {
    return `✅ Steward accepted the denial for ${action.taskId}. Task denied.`;
  }
  if (action.action === "cancel" && status === "cancelled") {
    return `✅ Steward accepted the cancellation for ${action.taskId}. Task cancelled.`;
  }
  if (status === "completed") {
    return `✅ Steward accepted the ${noun} for ${action.taskId}. Task completed.`;
  }
  if (status === "failed" || status === "interrupted") {
    return `❌ Steward accepted the ${noun} for ${action.taskId}, but the task ${status}. Check Buzz.`;
  }
  return `✅ Steward accepted the ${noun} for ${action.taskId}. Task ${status}.`;
}

async function persistThenSend({ persistState, telegram, action, text, log }) {
  await persistState();
  try {
    await telegram.sendMessage(action.chatId, text);
    return true;
  } catch (error) {
    log("action acknowledgment delivery failed", error?.message || String(error));
    return false;
  }
}

export async function reconcilePendingActions({
  state,
  fetchTask,
  telegram,
  persistState = async () => {},
  now = Date.now,
  log = () => {},
} = {}) {
  state.pendingActions ||= [];
  state.completedActions ||= [];
  let errors = 0;

  for (const action of [...state.pendingActions]) {
    let task;
    try {
      task = await fetchTask(action.taskId);
    } catch (error) {
      errors += 1;
      log("pending action task lookup failed", action.taskId, error?.message || String(error));
      continue;
    }

    const nowMs = now();
    const deadlineMs = Date.parse(action.deadlineAt);
    if (action.stage === "sending") {
      if (Number.isFinite(deadlineMs) && nowMs >= deadlineMs) {
        completedAction(
          state,
          action,
          "timed_out",
          new Date(nowMs).toISOString(),
          "ambiguous_send",
        );
        const delivered = await persistThenSend({
          persistState,
          telegram,
          action,
          text: timeoutMessage(action, true),
          log,
        });
        if (!delivered) errors += 1;
      }
      continue;
    }

    const receipt = (Array.isArray(task?.commandReceipts)
      ? task.commandReceipts
      : []
    ).find(
      (candidate) =>
        candidate?.eventId === action.buzzEventId &&
        candidate?.action === action.action,
    );

    if (!receipt) {
      if (Number.isFinite(deadlineMs) && nowMs >= deadlineMs) {
        completedAction(
          state,
          action,
          "timed_out",
          new Date(nowMs).toISOString(),
          "ack_timeout",
        );
        const delivered = await persistThenSend({
          persistState,
          telegram,
          action,
          text: timeoutMessage(action),
          log,
        });
        if (!delivered) errors += 1;
      }
      continue;
    }

    if (receipt.result === "rejected") {
      completedAction(
        state,
        action,
        "terminal",
        new Date(nowMs).toISOString(),
        receipt.code || "internal_error",
      );
      const delivered = await persistThenSend({
        persistState,
        telegram,
        action: { ...action, code: receipt.code || "internal_error" },
        text: rejectionMessage({
          ...action,
          code: receipt.code || "internal_error",
        }),
        log,
      });
      if (!delivered) errors += 1;
      continue;
    }
    if (receipt.result !== "accepted") continue;

    const status = String(task?.status || receipt.taskStatus || "");
    if (TERMINAL_TASK_STATUSES.has(status)) {
      completedAction(
        state,
        action,
        "terminal",
        new Date(nowMs).toISOString(),
        "accepted",
      );
      const delivered = await persistThenSend({
        persistState,
        telegram,
        action,
        text: terminalMessage(action, status),
        log,
      });
      if (!delivered) errors += 1;
      continue;
    }

    if (["preparing", "running", "publishing"].includes(status)) {
      if (action.stage === "started") continue;
      const alreadyAcknowledged = action.stage === "steward_accepted";
      action.stage = "started";
      const delivered = await persistThenSend({
        persistState,
        telegram,
        action,
        text: startedMessage(action, alreadyAcknowledged),
        log,
      });
      if (!delivered) errors += 1;
      continue;
    }

    if (status === "queued" && action.stage === "buzz_sent") {
      action.stage = "steward_accepted";
      const delivered = await persistThenSend({
        persistState,
        telegram,
        action,
        text: queuedMessage(action),
        log,
      });
      if (!delivered) errors += 1;
    }
  }

  return {
    pending: state.pendingActions.length,
    completed: state.completedActions.length,
    errors,
  };
}

async function postCommand(taskId, content, { fetchTask, buzz }) {
  const task = await fetchTask(taskId);
  if (/^\/steward (approve|deny)\b/.test(content) && task?.approval?.id) {
    const decision = /(?:^|\s)decision=(D-[a-f0-9]{10})(?=\s|$)/.exec(content)?.[1];
    if (task.status !== 'awaiting_approval' || decision !== task.approval.id) throw new Error('This decision changed; refresh the current task card in Buzz before approving');
  }
  const root = task && task.buzz && task.buzz.rootEventId;
  if (!isEventId(root)) throw new Error("task has no valid Buzz thread");
  const result = await buzz.sendReply(root, content);
  const eventId = buzzEventId(result);
  if (!eventId) throw new Error("Buzz did not return a valid event id");
  return { eventId, root };
}

function sentToBuzzMessage(action, taskId) {
  const label = {
    approve: "Approval",
    deny: "Denial",
    steer: "Instruction",
    cancel: "Cancellation",
  }[action] || "Command";
  return `✅ ${label} sent for ${taskId}. Waiting for Steward to acknowledge.`;
}

function noopActionJournal() {
  return {
    async reserve() {
      return { id: null };
    },
    async markBuzzSent() {},
    async markNotSent() {},
  };
}

// Inbound state machine. Returns a small result descriptor for the caller/tests;
// all user-visible effects happen through the injected telegram/buzz clients.
export async function handleUpdate(update, deps = {}) {
  const {
    allowlist = new Set(),
    nonces,
    confirmations,
    telegram,
    buzz,
    fetchTask,
    now = Date.now,
    confirmTtlMs = DEFAULT_CONFIRM_TTL_MS,
    actionJournal = noopActionJournal(),
    log = () => {},
  } = deps;

  const callback = update && update.callback_query;
  if (callback) {
    const fromId = callback.from && typeof callback.from.id === "number" ? callback.from.id : null;
    if (!isAllowed(allowlist, fromId)) {
      await safe(() => telegram.answerCallbackQuery(callback.id, "Not authorized."), log);
      return { kind: "callback", result: "unauthorized" };
    }
    const parsed = parseCallbackData(callback.data);
    if (!parsed) {
      await safe(() => telegram.answerCallbackQuery(callback.id, "Unrecognized action."), log);
      return { kind: "callback", result: "unrecognized" };
    }

    const chatId = callback.message && callback.message.chat && callback.message.chat.id;
    if (parsed.action === "confirm") {
      const pending = confirmations.get(parsed.taskId);
      if (!pending || pending.expiresAt <= now()) {
        confirmations.delete(parsed.taskId);
        await safe(() => telegram.answerCallbackQuery(callback.id, "Nothing awaiting confirmation for that task."), log);
        return { kind: "callback", result: "no-confirmation" };
      }
      if (pending.fromId !== fromId || pending.chatId !== chatId) {
        await safe(() => telegram.answerCallbackQuery(callback.id, "This confirmation belongs to its original approver."), log);
        return { kind: "callback", result: "confirmation-owner-mismatch" };
      }
      if (!nonces.consume(parsed.taskId, parsed.action, parsed.nonce, parsed.approvalId || "")) {
        await safe(() => telegram.answerCallbackQuery(callback.id, "This confirmation has expired — use Buzz."), log);
        return { kind: "callback", result: "expired" };
      }

      // Consume the confirmation before the external post. This gives the
      // signed Buzz approval at-most-once semantics even for repeated taps.
      confirmations.delete(parsed.taskId);
      await safe(
        () => telegram.answerCallbackQuery(callback.id, "Sending approval…"),
        log,
      );
      if (
        typeof telegram.editMessageReplyMarkup === "function" &&
        chatId !== undefined &&
        callback.message?.message_id !== undefined
      ) {
        await safe(
          () =>
            telegram.editMessageReplyMarkup(
              chatId,
              callback.message.message_id,
              [],
            ),
          log,
        );
      }
      let reservation = null;
      let publishedEventId = null;
      try {
        reservation = await actionJournal.reserve({
          taskId: parsed.taskId,
          action: "approve",
          chatId,
        });
        const { eventId } = await postCommand(
          parsed.taskId,
          `/steward approve ${parsed.taskId}${pending.approvalId ? ` decision=${pending.approvalId}` : ""}`,
          {
            fetchTask,
            buzz,
          },
        );
        publishedEventId = eventId;
        await actionJournal.markBuzzSent(reservation.id, eventId);
        await telegram.sendMessage(
          chatId,
          sentToBuzzMessage("approve", parsed.taskId),
        );
        return {
          kind: "callback",
          result: "buzz-sent",
          taskId: parsed.taskId,
          eventId,
        };
      } catch (error) {
        log("approve relay failed", error && error.message);
        if (reservation && !publishedEventId) {
          await safe(
            () => actionJournal.markNotSent(reservation.id),
            log,
          );
        }
        await safe(
          () =>
            telegram.sendMessage(
              chatId,
              publishedEventId
                ? "Approval may have reached Buzz, but its receipt could not be saved. Check Buzz before retrying."
                : "Approval was not sent. Open Buzz and try again.",
            ),
          log,
        );
        return {
          kind: "callback",
          result: publishedEventId ? "send-uncertain" : "not-sent",
        };
      }
    }

    if (!nonces.consume(parsed.taskId, parsed.action, parsed.nonce, parsed.approvalId || "")) {
      await safe(() => telegram.answerCallbackQuery(callback.id, "This card has expired — use Buzz."), log);
      return { kind: "callback", result: "expired" };
    }
    if (parsed.action === "deny") {
      let reservation = null;
      let publishedEventId = null;
      await safe(
        () => telegram.answerCallbackQuery(callback.id, "Sending denial…"),
        log,
      );
      try {
        reservation = await actionJournal.reserve({
          taskId: parsed.taskId,
          action: "deny",
          chatId,
        });
        const { eventId } = await postCommand(
          parsed.taskId,
          `/steward deny ${parsed.taskId}${parsed.approvalId ? ` decision=${parsed.approvalId}` : ""}`,
          { fetchTask, buzz },
        );
        publishedEventId = eventId;
        await actionJournal.markBuzzSent(reservation.id, eventId);
        await telegram.sendMessage(
          chatId,
          sentToBuzzMessage("deny", parsed.taskId),
        );
        return {
          kind: "callback",
          result: "denied",
          taskId: parsed.taskId,
          eventId,
        };
      } catch (error) {
        log("deny relay failed", error && error.message);
        if (reservation && !publishedEventId) {
          await safe(() => actionJournal.markNotSent(reservation.id), log);
        }
        await safe(
          () =>
            telegram.sendMessage(
              chatId,
              publishedEventId
                ? "Denial may have reached Buzz, but its receipt could not be saved. Check Buzz before retrying."
                : "Denial was not sent. Open Buzz and try again.",
            ),
          log,
        );
        return {
          kind: "callback",
          result: publishedEventId ? "send-uncertain" : "failed",
        };
      }
    }
    // Approve itself does not post; the separately single-use Confirm button is
    // bound to the original private chat and Telegram user.
    const confirmNonce = nonces.issue(parsed.taskId, "confirm", parsed.approvalId || "");
    confirmations.set(parsed.taskId, { expiresAt: now() + confirmTtlMs, fromId, chatId, approvalId: parsed.approvalId });
    await safe(() => telegram.answerCallbackQuery(callback.id, "Confirmation required."), log);
    if (chatId !== undefined) {
      await safe(() => telegram.sendMessage(
        chatId,
        `Tap Confirm within 10 minutes to approve ${parsed.taskId}.`,
        { inlineKeyboard: [[{ text: "Confirm", callback_data: `${parsed.approvalId ? "v2" : "v1"}|confirm|${parsed.taskId}|${confirmNonce}${parsed.approvalId ? `|${parsed.approvalId}` : ""}` }]] },
      ), log);
    }
    return { kind: "callback", result: "approve-pending", taskId: parsed.taskId };
  }

  const message = update && update.message;
  if (!message) return { kind: "ignored", result: "no-message" };
  const chat = message.chat || {};
  const fromId = message.from && typeof message.from.id === "number" ? message.from.id : null;
  if (chat.type !== "private" || !isAllowed(allowlist, fromId)) {
    log("debug: ignoring non-private or non-allowlisted message");
    return { kind: "ignored", result: "not-allowed" };
  }
  const chatId = chat.id;
  const text = String(message.text || "").trim();

  const confirmMatch = /^CONFIRM\s+(\S+)$/.exec(text);
  if (confirmMatch) {
    const taskId = confirmMatch[1];
    const pending = confirmations.get(taskId);
    if (!pending || pending.expiresAt <= now() || pending.fromId !== fromId || pending.chatId !== chatId) {
      confirmations.delete(taskId);
      await safe(() => telegram.sendMessage(chatId, "Nothing awaiting confirmation for that id."), log);
      return { kind: "message", result: "no-confirmation" };
    }
    // Claim before any network operation so typed confirmations are also
    // at-most-once under concurrent delivery.
    confirmations.delete(taskId);
    await safe(() => telegram.sendMessage(chatId, "Sending approval…"), log);
    let reservation = null;
    let publishedEventId = null;
    try {
      reservation = await actionJournal.reserve({
        taskId,
        action: "approve",
        chatId,
      });
      const { eventId } = await postCommand(
        taskId,
        `/steward approve ${taskId}${pending.approvalId ? ` decision=${pending.approvalId}` : ""}`,
        { fetchTask, buzz },
      );
      publishedEventId = eventId;
      await actionJournal.markBuzzSent(reservation.id, eventId);
      await telegram.sendMessage(chatId, sentToBuzzMessage("approve", taskId));
      return { kind: "message", result: "buzz-sent", taskId, eventId };
    } catch (error) {
      log("approve relay failed", error && error.message);
      if (reservation && !publishedEventId) {
        await safe(() => actionJournal.markNotSent(reservation.id), log);
      }
      await safe(
        () =>
          telegram.sendMessage(
            chatId,
            publishedEventId
              ? "Approval may have reached Buzz, but its receipt could not be saved. Check Buzz before retrying."
              : "Approval was not sent. Open Buzz and try again.",
          ),
        log,
      );
      return {
        kind: "message",
        result: publishedEventId ? "send-uncertain" : "not-sent",
      };
    }
  }

  const relayMatch = /^\/steward\s+(steer|cancel)\s+(\S+)(?:\s+([\s\S]+))?$/i.exec(text);
  if (relayMatch) {
    const verb = relayMatch[1].toLowerCase();
    const taskId = relayMatch[2];
    const detail = (relayMatch[3] || "").trim();
    if (verb === "steer" && !detail) {
      await safe(() => telegram.sendMessage(chatId, "Steer requires an instruction."), log);
      return { kind: "message", result: "invalid" };
    }
    let reservation = null;
    let publishedEventId = null;
    try {
      reservation = await actionJournal.reserve({
        taskId,
        action: verb,
        chatId,
      });
      const task = await fetchTask(taskId);
      const root = task && task.buzz && task.buzz.rootEventId;
      if (!isEventId(root)) {
        await actionJournal.markNotSent(reservation.id, "missing_buzz_thread");
        await telegram.sendMessage(chatId, "No Buzz thread for this task — use Buzz directly.");
        return { kind: "message", result: "no-thread" };
      }
      const result = await buzz.sendReply(root, text);
      const eventId = buzzEventId(result);
      if (!eventId) throw new Error("Buzz did not return a valid event id");
      publishedEventId = eventId;
      await actionJournal.markBuzzSent(reservation.id, eventId);
      await telegram.sendMessage(chatId, sentToBuzzMessage(verb, taskId));
      return {
        kind: "message",
        result: "relayed",
        taskId,
        verb,
        eventId,
      };
    } catch (error) {
      log("relay failed", error && error.message);
      if (reservation && !publishedEventId) {
        await safe(() => actionJournal.markNotSent(reservation.id), log);
      }
      await safe(
        () =>
          telegram.sendMessage(
            chatId,
            publishedEventId
              ? "Command may have reached Buzz, but its receipt could not be saved. Check Buzz before retrying."
              : `Failed: ${shortReason(error)}`,
          ),
        log,
      );
      return {
        kind: "message",
        result: publishedEventId ? "send-uncertain" : "failed",
      };
    }
  }

  await safe(() => telegram.sendMessage(chatId, HELP_TEXT), log);
  return { kind: "message", result: "help" };
}
