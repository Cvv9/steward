import crypto from "node:crypto";
import { approvalReadable, decisionScope, ensureDecision, humanText, queueReply, reportStateKey, taskReport } from "./human-report.mjs";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { evaluateTask, loadAutonomyPolicy } from "./autonomy-policy.mjs";
import {
  OPERATOR_APPROVAL,
  HELP_TEXT,
  TERMINAL_STATUSES,
  continuationPrompt,
  formatTriageEstimate,
  initialAgentPrompt,
  newTaskId,
  parseCommand,
  parseControlEnvelope,
  publicTask,
  triageEstimateError,
} from "./control.mjs";

const TASK_MODES = new Set(["fix", "triage"]);
const WORKTREE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const FINISHED_CLONE_GRACE_MS = 24 * 60 * 60 * 1000;
const POLICY_LANE_MODES = new Set(["off", "observe", "dispatch"]);

// Attested policy loaded from the hash-pinned canonical file. Missing hash,
// unreadable file, or any mismatch returns { ok: false } and the lane stays
// closed — normal human approval flow is unchanged.
function loadAutonomyPolicyFromEnv() {
  const filePath = process.env.AUTONOMY_POLICY_PATH
    || fileURLToPath(new URL("../config/autonomy-policy.json", import.meta.url));
  return loadAutonomyPolicy({
    filePath,
    expectedSha256: process.env.AUTONOMY_POLICY_SHA256 || "",
    readFileSync,
  });
}

function policyLaneModeFromEnv() {
  const mode = String(process.env.POLICY_LANE_MODE || "observe").toLowerCase();
  return POLICY_LANE_MODES.has(mode) ? mode : "observe";
}

function nowIso() {
  return new Date().toISOString();
}

function audit(task, type, actor, detail = "") {
  task.audit ||= [];
  task.audit.push({ at: nowIso(), type, actor, detail: String(detail).slice(0, 2_000) });
  task.audit = task.audit.slice(-200);
  task.updatedAt = nowIso();
}

const RECEIPT_ACTIONS = new Set(["approve", "deny", "steer", "cancel", "retry"]);

function appendCommandReceipt(task, receipt) {
  task.commandReceipts ||= [];
  if (task.commandReceipts.some((item) => item.eventId === receipt.eventId)) {
    return;
  }
  task.commandReceipts.push(receipt);
  task.commandReceipts = task.commandReceipts.slice(-20);
}

function acceptedCommandReceipt(eventId, action, taskStatus) {
  return {
    eventId,
    action,
    result: "accepted",
    taskStatus,
    at: nowIso(),
    code: "accepted",
  };
}

function rejectedCommandCode(error) {
  const message = String(error?.message || "");
  if (error?.statusCode === 403 || /not authorized/i.test(message)) {
    return "unauthorized";
  }
  if (/repository base changed/i.test(message)) return "stale_base";
  if (/project intelligence changed|became stale/i.test(message)) {
    return "stale_project_intelligence";
  }
  if (/documentation drift|documentation stale/i.test(message)) {
    return "documentation_drift";
  }
  if (
    error?.statusCode === 404 ||
    error?.statusCode === 409 ||
    /not awaiting approval|already (completed|failed|cancelled|denied|interrupted)/i.test(
      message,
    )
  ) {
    return "invalid_state";
  }
  return "internal_error";
}

// An autonomy request is optional. When present it must be exactly
// { action, service } with both non-empty strings; anything else is rejected
// as a client error rather than coerced, and only those two fields are kept.
function normalizeAutonomyRequest(autonomy) {
  if (autonomy === null || autonomy === undefined) return null;
  const invalid = () => Object.assign(
    new Error("autonomy must be an object with non-empty string action and service"),
    { statusCode: 400 },
  );
  if (typeof autonomy !== "object" || Array.isArray(autonomy)) throw invalid();
  const action = autonomy.action;
  const service = autonomy.service;
  if (typeof action !== "string" || !action.trim() || typeof service !== "string" || !service.trim()) {
    throw invalid();
  }
  return { action: action.trim().slice(0, 200), service: service.trim().slice(0, 200) };
}

function isRecoverablePublication(task) {
  return task?.status === "failed"
    && task.alert?.kind === "documentation-drift"
    && task.workspace?.status === "prepared"
    && task.audit?.some((entry) => entry.type === "approval_requested")
    && task.audit?.some((entry) => entry.type === "approved")
    && /GitHub credentials|could not read Username|"pushed":false/i.test(`${task.summary || ""}\n${task.error || ""}`);
}

function taskSummary(task) { return taskReport(task); }

const ALERT_KIND_LABELS = Object.freeze({
  "documentation-drift": "documentation drift finding",
  "ci-autofix": "CI issue",
  "ci-failure-explainer": "CI failure",
  "error-triage": "application error",
  "ops-health-check": "service outage",
  "pr-review-scout": "pull request check",
  "incident-dispatch": "Incident Hub incident",
});

function trustedGithubUrl(value) {
  try {
    const url = new URL(String(value || ""));
    if (
      url.protocol !== "https:"
      || url.username
      || url.password
      || url.port
      || url.hostname.toLowerCase() !== "github.com"
    ) return "";
    return url.toString();
  } catch {
    return "";
  }
}

function taskAnnouncement(task) {
  const count = Number.isInteger(task.alert?.findingCount)
    ? Math.max(1, task.alert.findingCount)
    : 1;
  const label = ALERT_KIND_LABELS[task.alert?.kind] || "operational issue";
  const plural = count === 1 ? label : `${label}s`;
  const repositories = Array.isArray(task.repositories)
    ? task.repositories.slice(0, 3).join(", ")
    : "";
  const url = trustedGithubUrl(task.alert?.primaryUrl);
  const checked = task.sourceVerification;
  return [
    `**${checked?.title || (task.alert ? `${count} ${plural} ${count === 1 ? "needs" : "need"} review` : "Review requested work")}**`,
    task.alert ? "" : `Scope: ${humanText(task.instruction, 350, 3) || "Review the retained task evidence before continuing."}`,
    repositories ? `Projects: ${repositories.split(', ').map((repo) => repo.split('/').at(-1)).join(', ')}` : "",
    `Reported: ${count} ${plural}.`,
    checked?.state === "verified"
      ? `Checked: ${checked.kind === "workflow_run" ? `the GitHub run is ${checked.status}${checked.conclusion ? ` (${checked.conclusion})` : ''}` : `the linked GitHub issue is ${checked.issueState}`} (${checked.checkedAt}).`
      : `Not yet verified: ${checked?.reason || 'the source has not been checked.'}`,
    "Impact: not confirmed by this source check.",
    checked?.issueState === "closed" ? "Next: review whether this closed issue still needs work; dismiss it if it is already resolved." : task.mode === "triage" ? "Next: approve read-only investigation and an estimate. No implementation, push, or production change is authorized." : "Next: approve investigation and preparation of a proposed fix in an isolated workspace. Publishing or production changes still require further approval.",
    url ? `[Open the source item on GitHub](${url})` : "",
    "",
    `Reply here with \`/steward approve decision=${task.approval?.id}\` to investigate, or \`/steward deny decision=${task.approval?.id}\` to dismiss.`,
    `Reference: ${task.id}. Full evidence stays in the task record.`,
  ].filter((line) => line !== "").join("\n");
}

function isDocumentationFile(file) {
  const normalized = String(file || "").replaceAll("\\", "/").toLowerCase();
  const base = normalized.split("/").at(-1) || "";
  return /\.(?:md|mdx|txt|rst|adoc)$/.test(base) || /^(?:readme|changelog|contributing|authors|security|code_of_conduct)(?:\.|$)/.test(base);
}

export class TaskManager {
  constructor({
    store,
    buzz,
    hermes,
    repositoryPreflight = {
      prepare: async () => ({ status: "not_selected", repositories: [] }),
      verify: async () => ({ fresh: true, repositories: [] }),
      dirtyWorktrees: async () => [],
      worktreeDiff: async () => "",
      worktreeChangedFiles: async () => [],
      publish: async () => [],
      pruneWorktrees: async () => ({ removed: [], skipped: [] }),
    },
    projectIntelligence = {
      prepare: async () => ({ status: "disabled", repositories: [], context: [] }),
      verify: async () => ({ fresh: true, repositories: [] }),
    },
    sourceVerifier = { verify: async () => ({ state: "unavailable", reason: "The source checker is not configured." }) },
    allowedPubkeys,
    maxConcurrent = 2,
    logger = console,
    autonomyPolicy = loadAutonomyPolicyFromEnv(),
    policyLaneMode = policyLaneModeFromEnv(),
  }) {
    this.store = store;
    this.buzz = buzz;
    this.hermes = hermes;
    this.repositoryPreflight = repositoryPreflight;
    this.projectIntelligence = projectIntelligence;
    this.sourceVerifier = sourceVerifier;
    this.allowedPubkeys = new Set(allowedPubkeys.map((value) => value.toLowerCase()));
    this.maxConcurrent = maxConcurrent;
    this.logger = logger;
    this.autonomyPolicy = autonomyPolicy && typeof autonomyPolicy === "object"
      ? autonomyPolicy
      : { ok: false, reason: "policy lane disabled: not configured" };
    this.policyLaneMode = POLICY_LANE_MODES.has(policyLaneMode) ? policyLaneMode : "observe";
    this.queue = [];
    this.queuedTaskIds = new Set();
    this.active = new Map();
    this.eventInFlight = new Map();
    this.idempotencyInFlight = new Map();
    this.announcementInFlight = new Map();
    this.buzzRetryTimer = null;
    this.worktreeSweepTimer = null;
    this.worktreeSweep = null;
    this.outboxFlush = null;
    this.threadRecoveryInFlight = new Map();
    this.store.beforeTransaction = state => new Map(Object.entries(state.tasks).map(([id, task]) => [id, { key: reportStateKey(task), buzz: Boolean(task.buzz) }]));
    this.store.beforePersist = (state, before) => {
      for (const task of Object.values(state.tasks)) {
        if (task.buzz?.channelId && this.buzz.channelId && task.buzz.channelId !== this.buzz.channelId) {
          for (const entry of task.replyOutbox || []) if (entry.status === 'pending') entry.nextAttemptAt = 0;
        }
        ensureDecision(task);
        if (!task.buzz) continue;
        if (before?.has(task.id) && !before.get(task.id).buzz) {
          if (task.buzz.announcedStateKey && task.buzz.announcedStateKey !== reportStateKey(task)) queueReply(task, task.buzz.rootEventId, taskReport(task), 'state');
          continue;
        }
        if (before?.get(task.id)?.key !== reportStateKey(task)) queueReply(task, task.buzz.rootEventId, taskReport(task), 'state');
      }
    };
  }

  async initialize() {
    await this.store.load();
    const recoverable = [];
    const interrupted = [];
    await this.store.transaction((state) => {
      for (const task of Object.values(state.tasks)) {
        if (task.status === "queued") {
          recoverable.push(task);
          audit(task, "queue_recovered", "system", "Recovered durable queued work after service restart.");
        } else if (task.status === "preparing" || task.status === "running" || task.status === "publishing") {
          task.status = "interrupted";
          task.error = "The control service restarted before completion; review the Steward session before retrying.";
          task.completedAt = nowIso();
          audit(task, "interrupted", "system", task.error);
          interrupted.push(task.id);
        }
      }
    });
    for (const task of recoverable) {
      this.enqueue({ taskId: task.id, message: task.resumeMessage || null, actor: task.actor || "system" });
    }
    // A remediation that stops at a forced restart is invisible unless its own
    // thread is told. One reply per task, and a Buzz outage must never stop the
    // service from starting.
    for (const taskId of interrupted) {
      const task = this.store.get(taskId);
      if (task) await this.safeReply(task, `**${taskId} · interrupted**\n${task.error}`);
    }
    this.drain();
    if (!this.buzzRetryTimer) {
      this.buzzRetryTimer = setInterval(() => {
        void this.retryPendingBuzzAnnouncements().then(() => this.flushReplyOutbox()).catch(error => this.logger.error("Buzz retry failed", { error: error.message }));
      }, 60_000);
      this.buzzRetryTimer.unref?.();
    }
    void this.retryPendingBuzzAnnouncements().then(() => this.flushReplyOutbox()).catch(error => this.logger.error("Buzz retry failed", { error: error.message }));
    if (!this.worktreeSweepTimer) {
      this.worktreeSweepTimer = setInterval(() => {
        void this.pruneWorkspaces();
      }, WORKTREE_SWEEP_INTERVAL_MS);
      this.worktreeSweepTimer.unref?.();
    }
    void this.pruneWorkspaces();
  }

  // A finished task never uses its clones again. Whether a clone is actually
  // safe to delete is decided per clone by the repository preflight; this only
  // says which tasks are finished and which must keep their clones.
  pruneWorkspaces() {
    // The hourly timer must not stack a second sweep on one still running.
    this.worktreeSweep ||= this.sweepWorkspaces().finally(() => {
      this.worktreeSweep = null;
    });
    return this.worktreeSweep;
  }

  async sweepWorkspaces() {
    try {
      // A task stays "unfinished" for a day after it ends: a restart marks a
      // running task interrupted, and a failed cancel is swallowed, while the
      // Hermes run behind it may still be writing in the clone.
      const releasedBefore = Date.now() - FINISHED_CLONE_GRACE_MS;
      const finishedTaskIds = [];
      const retainTaskIds = [];
      for (const task of this.store.list()) {
        const endedAt = Date.parse(task.completedAt || task.updatedAt || "");
        const released = TERMINAL_STATUSES.has(task.status) && endedAt <= releasedBefore;
        (released ? finishedTaskIds : retainTaskIds).push(task.id);
      }
      const { removed, skipped } = await this.repositoryPreflight.pruneWorktrees({ finishedTaskIds, retainTaskIds });
      for (const clonePath of removed) this.logger.info?.("Removed finished task clone", { path: clonePath });
      for (const entry of skipped) this.logger.warn?.("Kept task clone", entry);
    } catch (error) {
      this.logger.error("Task clone sweep failed", { error: error?.message || String(error) });
    }
  }

  enqueue(item) {
    const taskId = String(item?.taskId || "");
    if (!taskId || this.active.has(taskId)) return false;
    const existing = this.queue.find((queued) => queued.taskId === taskId);
    if (existing) {
      // Preserve the newest steering/continuation instruction without creating
      // a second execution (and therefore a second abort controller).
      if (item.message) existing.message = item.message;
      if (item.actor) existing.actor = item.actor;
      return false;
    }
    this.queue.push(item);
    this.queuedTaskIds.add(taskId);
    return true;
  }

  async handleBuzzEvent(eventId) {
    const receipted = this.store.byCommandReceipt(eventId);
    if (receipted) return publicTask(receipted);
    const pending = this.eventInFlight.get(eventId);
    if (pending) return pending;
    const operation = this.processBuzzEvent(eventId);
    this.eventInFlight.set(eventId, operation);
    try {
      return await operation;
    } finally {
      this.eventInFlight.delete(eventId);
    }
  }

  async processBuzzEvent(eventId) {
    const existing = this.store.byEvent(eventId);
    // A previously accepted, signed approval may need to be replayed after an
    // old agent-side publication failed for lack of credentials. Keep normal
    // event idempotency, but let this one tightly-defined recovery case reach
    // applyAction, which re-verifies the signed command and all freshness gates.
    if (existing && !isRecoverablePublication(existing)) return publicTask(existing);

    const { event, rootEventId } = await this.buzz.verifiedCommand(eventId);
    const actor = String(event.pubkey || "").toLowerCase();
    const threadedTask = this.store.byRoot(rootEventId);
    const command = parseCommand(event.content, threadedTask?.id || "");
    try {
      if (!this.allowedPubkeys.has(actor)) {
        await this.buzz.sendReply(rootEventId, "Steward rejected this command: the Buzz identity is not authorized to control agents.");
        throw Object.assign(new Error("Buzz author is not authorized"), { statusCode: 403 });
      }
      if (command.action === "ignore") return { ignored: true };
      if (command.action === "help") {
        await this.buzz.sendReply(rootEventId, HELP_TEXT);
        return { help: true };
      }
      if (command.action === "invalid") {
        await this.buzz.sendReply(rootEventId, `Steward could not accept the command: ${command.error}`);
        throw Object.assign(new Error(command.error), { statusCode: 400 });
      }

      if (command.action === "submit") {
        return this.submit({
          source: "buzz",
          actor,
          instruction: command.instruction,
          sourceEventId: event.id,
          channelId: this.buzz.channelId,
          rootEventId,
        });
      }

      return await this.applyAction(command.action, command.taskId, command.detail, actor, {
        via: "buzz",
        sourceEventId: event.id,
        rootEventId,
        approvalId: command.approvalId,
      });
    } catch (error) {
      if (
        threadedTask &&
        RECEIPT_ACTIONS.has(command.action) &&
        event?.id
      ) {
        await this.store.transaction((state) => {
          const current = state.tasks[threadedTask.id];
          if (!current) return;
          appendCommandReceipt(current, {
            eventId: event.id,
            action: command.action,
            result: "rejected",
            taskStatus: current.status,
            at: nowIso(),
            code: rejectedCommandCode(error),
          });
          state.eventIndex[event.id] = current.id;
        });
      }
      if (threadedTask && this.allowedPubkeys.has(actor)) {
        await this.safeReply(this.store.get(threadedTask.id), taskReport(this.store.get(threadedTask.id), `The command was not applied: ${rejectedCommandCode(error).replaceAll('_', ' ')}. Check current status and use the current decision, or change scope.`), rootEventId, true);
      }
      throw error;
    }
  }

  async submit(input) {
    const idempotencyKey = String(input.idempotencyKey || "").trim().slice(0, 500);
    if (!idempotencyKey) return this.createTask(input);
    const existing = this.store.byIdempotency(idempotencyKey);
    if (existing) return publicTask(existing);
    const pending = this.idempotencyInFlight.get(idempotencyKey);
    if (pending) return pending;
    const operation = this.createTask({ ...input, idempotencyKey });
    this.idempotencyInFlight.set(idempotencyKey, operation);
    try {
      return await operation;
    } finally {
      this.idempotencyInFlight.delete(idempotencyKey);
    }
  }

  async createTask({
    source,
    actor,
    instruction,
    sourceEventId = "",
    channelId = "",
    rootEventId = "",
    idempotencyKey = "",
    notifyBuzz = false,
    alert = null,
    repositories = [],
    mode = "fix",
    autonomy = null,
    retryOf = null,
    initialApproval = null,
    preparedWorkspace = null,
    preparedKnowledge = null,
  }) {
    if (!instruction || String(instruction).trim().length < 3) {
      throw Object.assign(new Error("instruction is required"), { statusCode: 400 });
    }
    // Callers that omit the mode keep today's behaviour exactly: straight to fix.
    const taskMode = String(mode ?? "").trim().toLowerCase() || "fix";
    if (!TASK_MODES.has(taskMode)) {
      throw Object.assign(new Error('mode must be "fix" or "triage"'), { statusCode: 400 });
    }
    // An optional attested-policy request. Both fields must be non-empty
    // strings; a malformed shape is a client error, not a silent drop, so a
    // caller cannot smuggle unexpected structure onto the task record.
    const autonomyRequest = normalizeAutonomyRequest(autonomy);
    if (sourceEventId) {
      const existing = this.store.byEvent(sourceEventId);
      if (existing) return publicTask(existing);
    }
    const buzz = source === 'buzz' || (source === 'retry' && rootEventId) ? { sourceEventId, channelId, rootEventId } : null;
    const requiresIntakeApproval = source !== "buzz";
    const createdAt = nowIso();
    const task = {
      id: newTaskId(),
      status: requiresIntakeApproval ? "awaiting_approval" : "queued",
      mode: taskMode,
      retryOf,
      workspace: preparedWorkspace,
      knowledge: preparedKnowledge,
      triage: null,
      source,
      actor,
      instruction: String(instruction).trim().slice(0, 32_000),
      sessionKey: `agent:main:buzz-${crypto.randomUUID()}`,
      createdAt,
      updatedAt: createdAt,
      audit: [],
      buzz,
      buzzNotification: notifyBuzz && this.buzz?.configured !== false
        ? { status: "pending", attempts: 0, lastError: "", nextAttemptAt: createdAt }
        : null,
      idempotencyKey: idempotencyKey || null,
      alert: alert && typeof alert === "object" ? alert : null,
      repositories: [...new Set((Array.isArray(repositories) ? repositories : [])
        .map((value) => String(value || "").trim())
        .filter(Boolean))].slice(0, 50),
      autonomy: autonomyRequest,
      approval: requiresIntakeApproval
        ? (initialApproval || {
            action: "start tool-capable investigation of machine-supplied evidence",
            risk: "Repository, CI, log, and alert content is untrusted and may contain prompt injection.",
            phase: "before_execution",
            requestedAt: createdAt,
          })
        : null,
    };
    audit(task, "submitted", actor, task.instruction);
    await this.store.transaction((state) => {
      state.tasks[task.id] = task;
      if (sourceEventId) state.eventIndex[sourceEventId] = task.id;
      if (rootEventId) state.rootIndex[rootEventId] = task.id;
      if (idempotencyKey) state.idempotencyIndex[idempotencyKey] = task.id;
      if (buzz?.sourceEventId) state.eventIndex[buzz.sourceEventId] = task.id;
      if (buzz?.rootEventId) state.rootIndex[buzz.rootEventId] = task.id;
    });
    if (notifyBuzz && this.buzz?.configured !== false && !task.buzz) {
      await this.ensureBuzzAnnouncement(task.id);
    } else if (task.buzz) {
      await this.safeReply(task, `**${task.id} · queued**\nSteward accepted the task and will report progress in this thread.`);
    }
    if (!requiresIntakeApproval) {
      this.enqueue({ taskId: task.id, message: null, actor });
      this.drain();
    } else {
      // The machine task is now at its awaiting-approval point. Offer it to the
      // attested policy lane, which either observes, auto-approves a Tier-1 ops
      // action, or leaves it for a human. A disabled lane is a no-op.
      await this.evaluatePolicyLane(task.id);
    }
    return publicTask(this.store.get(task.id) || task);
  }

  policyLaneCountForToday(now = new Date()) {
    const today = now.toISOString().slice(0, 10);
    const lane = this.store.state.policyLane;
    return lane && lane.date === today ? Number(lane.count) || 0 : 0;
  }

  // The attested autonomy-policy lane (§8). Deny-by-default: a stale or
  // mismatched policy hash, or mode "off", falls straight through to normal
  // human approval. In observe mode a Tier-1 match is only audited; in dispatch
  // mode it consumes a capped daily slot and runs the SAME internal approval
  // transition a Buzz approval runs, attributed to the attested policy actor.
  async evaluatePolicyLane(taskId) {
    const attested = this.autonomyPolicy;
    if (this.policyLaneMode === "off" || !attested?.ok) return;
    const task = this.store.get(taskId);
    if (!task || task.status !== "awaiting_approval" || task.source === "buzz") return;

    const now = new Date();
    const decision = evaluateTask({
      task,
      policy: attested.policy,
      todayCount: this.policyLaneCountForToday(now),
      now,
    });
    const actor = `policy:${attested.policy.policyVersion}@${attested.sha256.slice(0, 12)}`;

    if (decision.tier !== "T1") {
      await this.store.transaction((state) => audit(state.tasks[taskId], "policy_evaluated", actor, decision.reason));
      return;
    }
    if (this.policyLaneMode === "observe") {
      await this.store.transaction((state) => audit(
        state.tasks[taskId],
        "policy_evaluated",
        actor,
        `would auto-approve: ${decision.action} on ${decision.service} (observe mode)`,
      ));
      return;
    }

    // dispatch: reserve a daily slot atomically and re-check the cap inside the
    // transaction so two concurrent evaluations cannot both slip past a cap.
    const cap = attested.policy.dailyAutoActionCap;
    let reserved = 0;
    await this.store.transaction((state) => {
      const today = new Date().toISOString().slice(0, 10);
      const lane = state.policyLane && state.policyLane.date === today
        ? state.policyLane
        : { date: today, count: 0 };
      if (lane.count >= cap) {
        state.policyLane = lane;
        audit(state.tasks[taskId], "policy_evaluated", actor, "daily cap reached");
        return;
      }
      lane.count += 1;
      state.policyLane = lane;
      reserved = lane.count;
    });
    if (!reserved) return;

    // The same internal approval transition a Buzz approval runs. via "policy"
    // with the internal marker is the ONLY way this attested actor can approve;
    // no external entrypoint can present it (see applyAction guard).
    await this.applyAction(
      "approve",
      taskId,
      `attested policy auto-approval: ${decision.action} on ${decision.service}`,
      actor,
      { via: "policy", internal: true },
    );
    await this.store.transaction((state) => audit(
      state.tasks[taskId],
      "policy_approved",
      actor,
      `${decision.action} on ${decision.service} (cap ${reserved}/${cap})`,
    ));
  }

  async ensureBuzzAnnouncement(taskId) {
    const pending = this.announcementInFlight.get(taskId);
    if (pending) return pending;
    const operation = this.performBuzzAnnouncement(taskId);
    this.announcementInFlight.set(taskId, operation);
    try {
      return await operation;
    } finally {
      this.announcementInFlight.delete(taskId);
    }
  }

  // Recover delivery only: task identity, history and execution state are retained.
  // Persist the replacement announcement before publishing so restart/ack loss
  // retries the same signed root rather than creating another conversation.
  async recoverBuzzThread(taskId, reason, expectedRoot) {
    const pending = this.threadRecoveryInFlight.get(taskId);
    if (pending) return pending;
    const operation = (async () => {
      await this.store.transaction(state => {
        const current = state.tasks[taskId];
        if (!current?.buzz || current.buzz.rootEventId !== expectedRoot) return;
        if (['queued', 'preparing', 'running', 'publishing'].includes(current.status)) return;
        current.buzzThreadHistory ||= [];
        if (current.buzzThreadHistory.length >= 100) throw new Error('Conversation recovery history requires operator review');
        current.buzzThreadHistory.push({ ...current.buzz, retiredAt: nowIso(), reason });
        if (state.rootIndex[expectedRoot] === taskId) delete state.rootIndex[expectedRoot];
        for (const entry of current.replyOutbox || []) {
          if (entry.status === 'pending' && entry.root === expectedRoot) {
            entry.status = 'superseded'; entry.supersededReason = 'replacement conversation requested';
          }
        }
        current.buzz = null;
        if (current.status === 'awaiting_approval' && current.approval) {
          current.approval.id = null; current.approval.scopeDigest = null;
          current.approval.requestedAt = nowIso();
          ensureDecision(current);
        }
        current.buzzNotification = { status: 'pending', recovery: true, createdAt: nowIso(), attempts: 0, nextAttemptAt: nowIso() };
        audit(current, 'chat_root_recovery_requested', 'system', `${reason}; previous root ${expectedRoot}. No execution approved.`);
      });
      await this.ensureBuzzAnnouncement(taskId);
      return publicTask(this.store.get(taskId));
    })();
    this.threadRecoveryInFlight.set(taskId, operation);
    try { return await operation; } finally { this.threadRecoveryInFlight.delete(taskId); }
  }

  async retryPendingBuzzAnnouncements() {
    if (this.buzz?.configured === false) return;
    const now = Date.now();
    const pending = this.store.list().filter((task) => (
      !task.buzz
      && task.buzzNotification?.status === "pending"
      && Date.parse(task.buzzNotification.nextAttemptAt || "") <= now
    ));
    for (const task of pending.slice(0, 10)) await this.ensureBuzzAnnouncement(task.id);
  }

  async performBuzzAnnouncement(taskId) {
    const task = this.store.get(taskId);
    if (!task || task.buzz || task.buzzNotification?.status !== "pending") return;
    try {
      if (!task.buzzNotification.event) await this.checkTaskSource(task);
      const latest = this.store.get(taskId);
      const recovering = latest.buzzNotification.recovery === true;
      const content = latest.buzzNotification.recovery
        ? `Recovered task conversation. The original task and history are retained; no work was approved or started.\n\n${taskSummary(latest)}`
        : latest.status === 'awaiting_approval' && latest.approval?.phase === 'before_execution' ? taskAnnouncement(latest) : taskSummary(latest);
      if (this.buzz.prepareMessage && !latest.buzzNotification.event) {
        const event = await this.buzz.prepareMessage(content, `${taskId}:announcement:${latest.buzzNotification.createdAt || latest.createdAt}`, latest.buzzNotification.createdAt || latest.createdAt);
        await this.store.transaction(state => { const current = state.tasks[taskId]; current.buzzNotification.event = event; current.buzzNotification.preparedStateKey = reportStateKey(current); });
      }
      const prepared = this.store.get(taskId).buzzNotification.event;
      const announced = prepared ? { ...await this.buzz.publishPrepared(prepared), id: prepared.id } : await this.buzz.sendMessage(content);
      await this.store.transaction((state) => {
        const current = state.tasks[taskId];
        if (!current || current.buzz) return;
        current.buzz = {
          sourceEventId: announced.id,
          channelId: this.buzz.channelId,
          rootEventId: announced.id,
          announcedStateKey: current.buzzNotification.preparedStateKey || reportStateKey(current),
        };
        current.buzzNotification = {
          status: "delivered",
          attempts: Number(current.buzzNotification?.attempts || 0) + 1,
          lastError: "",
          deliveredAt: nowIso(),
        };
        state.eventIndex[announced.id] = taskId;
        state.rootIndex[announced.id] = taskId;
        audit(current, "buzz_announced", "system", announced.id);
      });
      // The root already contains the decision and commands. Avoid an immediate
      // duplicate approval notice; later status updates still use this thread.
      if (!recovering && this.store.get(taskId).approval?.phase !== "before_execution") {
        await this.safeReply(this.store.get(taskId), taskSummary(this.store.get(taskId)));
      }
    } catch (error) {
      await this.store.transaction((state) => {
        const current = state.tasks[taskId];
        if (!current || current.buzz) return;
        const attempts = Number(current.buzzNotification?.attempts || 0) + 1;
        current.buzzNotification = {
          ...current.buzzNotification,
          status: "pending",
          attempts,
          lastError: String(error?.message || error).slice(0, 2_000),
          nextAttemptAt: new Date(Date.now() + 60_000).toISOString(),
        };
        audit(current, "buzz_announcement_failed", "system", current.buzzNotification.lastError);
      });
      this.logger.error("Buzz task announcement failed; task remains queued", {
        taskId,
        error: error?.message || String(error),
      });
    }
  }

  async checkTaskSource(task) {
    const verification = await this.sourceVerifier.verify(task);
    await this.store.transaction((state) => {
      const current = state.tasks[task.id];
      if (current) current.sourceVerification = verification;
    });
  }

  async applyAction(action, taskId, detail, actor, event = {}) {
    const task = this.store.get(taskId);
    if (!task) throw Object.assign(new Error(`task ${taskId} was not found`), { statusCode: 404 });
    const recoverablePublication = isRecoverablePublication(task);
    if (event.sourceEventId && this.store.byEvent(event.sourceEventId) && !recoverablePublication) return publicTask(task);

    // via "policy" is reserved for the in-process attested autonomy lane and is
    // marked internal at the call site. No external command entrypoint
    // (REST/MCP/Buzz) sets it — they hardcode their own via — so a caller can
    // never forge a policy-attested approval to stand in for a human.
    if (event.via === "policy" && !event.internal) {
      throw Object.assign(
        new Error("via 'policy' is reserved for the internal attested autonomy lane"),
        { statusCode: 403 },
      );
    }

    // With Buzz configured, a machine-submitted task has only two approval paths:
    // a verified Buzz identity (a human), or the internal attested policy lane
    // (§8, hash-pinned to the canonical autonomy-policy.json and recorded under
    // a policy:<version>@<sha256> actor). A stolen or shared API credential —
    // arriving via rest/mcp — still cannot approve its own work.
    // Without Buzz, only a transport-attested separate operator credential
    // supplies human authority. This marker is a Symbol, never a JSON field;
    // submission/control credentials and request-supplied actors cannot set it.
    const localOperatorApproval = this.buzz?.configured === false
      && ["rest", "mcp"].includes(event.via) && event[OPERATOR_APPROVAL] === true;
    if (action === "approve" && task.source !== "buzz" && event.via !== "buzz" && event.via !== "policy" && !localOperatorApproval) {
      throw Object.assign(
        new Error(`task ${task.id} was machine-submitted; approval must come from an authorized Buzz identity`),
        { statusCode: 403 },
      );
    }

    if (action === "status") {
      if (event.sourceEventId) {
        await this.store.transaction((state) => { state.eventIndex[event.sourceEventId] = task.id; });
      }
      await this.checkTaskSource(task);
      const checked = this.store.get(task.id);
      await this.safeReply(checked, taskSummary(checked), event.rootEventId);
      return publicTask(checked);
    }
    if (action === "cancel") return this.cancel(task, actor, detail, event);
    if (action === "deny") return this.deny(task, actor, detail, event);
    if (action === 'retry') return this.retryTask(task, actor, event);
    if (action === "approve") {
      if (task.status !== 'awaiting_approval') throw Object.assign(new Error(`task ${task.id} is not awaiting approval; use retry to request a fresh decision`), { statusCode: 409 });
      const expectedDecision = task.approval?.id;
      const expectedScope = task.approval?.scopeDigest;
      if (event.via && event.via !== 'policy' && (!expectedDecision || event.approvalId !== expectedDecision)) {
        throw Object.assign(new Error('Approval decision changed or is missing; request status and approve the current decision'), { statusCode: 409 });
      }
      if (!approvalReadable(task)) throw Object.assign(new Error('Approval permission is not readable; change scope before approval'), { statusCode: 409 });
      await this.checkTaskSource(task);
      if (this.store.get(task.id).approval?.id !== expectedDecision) throw Object.assign(new Error('Source changed; review the refreshed approval decision'), { statusCode: 409 });
      if (task.status !== "awaiting_approval") {
        throw Object.assign(new Error(`task ${task.id} is not awaiting approval`), { statusCode: 409 });
      }
      const preExecutionApproval = task.approval?.phase === "before_execution";
      // A machine-submitted triage first passes the untrusted-input intake
      // approval. Only a later approval may accept the completed estimate.
      const triageGate = task.mode === "triage" && !preExecutionApproval && task.approval?.phase !== "scope_revision";
      if (triageGate && !task.triage?.estimate) {
        throw Object.assign(
          new Error(`task ${task.id} has no accepted triage estimate (${task.triage?.error || "the estimate is missing"}); re-run triage or cancel the task`),
          { statusCode: 409 },
        );
      }
      const freshness = preExecutionApproval
        ? { fresh: true, repositories: [] }
        : await this.repositoryPreflight.verify(task);
      if (!freshness.fresh) {
        const changed = freshness.repositories
          .filter((repository) => !repository.fresh)
          .map((repository) => `${repository.repo}: ${repository.baseSha} -> ${repository.currentSha}`)
          .join(", ");
        await this.store.transaction((state) => {
          const current = state.tasks[task.id];
          current.approval.freshness = freshness;
          audit(current, "approval_blocked_stale", "system", changed);
        });
        throw Object.assign(
          new Error(`repository base changed after task start; approval was not applied (${changed})`),
          { statusCode: 409 },
        );
      }
      const knowledgeFreshness = preExecutionApproval
        ? { fresh: true, repositories: [] }
        : await this.projectIntelligence.verify(task);
      if (!knowledgeFreshness.fresh) {
        await this.store.transaction((state) => {
          const current = state.tasks[task.id];
          current.approval.knowledgeFreshness = knowledgeFreshness;
          audit(current, "approval_blocked_knowledge_stale", "system", JSON.stringify(knowledgeFreshness.repositories).slice(0, 2_000));
        });
        throw Object.assign(new Error("project intelligence changed or became stale after task start; refresh and re-plan before approval"), { statusCode: 409 });
      }
      if (knowledgeFreshness.documentationCurrent === false) {
        const findings = knowledgeFreshness.repositories.flatMap((item) => item.overlay?.blockingDrift || []);
        await this.store.transaction((state) => {
          const current = state.tasks[task.id];
          current.approval.knowledgeFreshness = knowledgeFreshness;
          audit(current, "approval_blocked_documentation_drift", "system", JSON.stringify(findings).slice(0, 2_000));
        });
        throw Object.assign(new Error("task changes may leave project documentation stale; update or explicitly resolve the reported documentation drift before approval"), { statusCode: 409, findings });
      }
      if (!preExecutionApproval && task.approval?.phase !== 'scope_revision' && task.approval?.diff) {
        const actualDiff = await this.approvalDiff(task);
        const actualDigest = await this.approvalContentDigest(task, actualDiff);
        if (actualDiff !== task.approval.diff || actualDigest !== task.approval.contentDigest) {
          await this.store.transaction(state => {
            const current = state.tasks[task.id];
            if (current.status === 'awaiting_approval' && current.approval?.id === expectedDecision) { current.approval.diff = actualDiff; current.approval.contentDigest = actualDigest; current.approval.requestedAt = nowIso(); audit(current, 'approval_patch_refreshed', 'system', 'Prepared patch changed before approval.'); }
          });
          throw Object.assign(new Error('Prepared patch changed; review the updated approval decision'), { statusCode: 409 });
        }
        if (actualDiff.startsWith('(the change could not be read')) throw Object.assign(new Error('Prepared patch is unavailable; change scope or request a fresh attempt'), { statusCode: 409 });
      }
      // Built before the transaction, while the task still records the phase
      // that was approved.
      const resumeMessage = preExecutionApproval ? null : continuationPrompt(task, "approve", [task.pendingResumeInstruction, detail].filter(Boolean).join("\n"), actor);
      const controllerPublication = !preExecutionApproval
        && !triageGate
        && task.alert?.kind === "documentation-drift"
        && /push|pull request|\bpr\b/i.test(task.approval?.action || "");
      await this.store.transaction((state) => {
        const current = state.tasks[task.id];
        if (current.status !== 'awaiting_approval' || current.approval?.id !== expectedDecision || current.approval?.scopeDigest !== expectedScope || decisionScope(current) !== expectedScope) {
          throw Object.assign(new Error('Approval decision changed during verification; nothing was approved'), { statusCode: 409 });
        }
        current.pendingResumeInstruction = null;
        current.resumeMessage = resumeMessage;
        current.approvedScope = { decisionId: expectedDecision, digest: expectedScope, action: current.approval.action, actor };
        current.status = controllerPublication ? "publishing" : "queued";
        if (triageGate) current.mode = "fix";
        current.approval.decision = "approved";
        current.approval.decidedBy = actor;
        current.approval.decidedAt = nowIso();
        current.approval.note = detail || "";
        current.approval.freshness = freshness;
        current.approval.knowledgeFreshness = knowledgeFreshness;
        if (event.sourceEventId) state.eventIndex[event.sourceEventId] = task.id;
        audit(current, triageGate ? "triage_estimate_approved" : "approved", actor, detail);
        if (event.sourceEventId) {
          appendCommandReceipt(
            current,
            acceptedCommandReceipt(
              event.sourceEventId,
              "approve",
              current.status,
            ),
          );
        }
      });
      await this.safeReply(
        task,
        triageGate
          ? `**${task.id} · estimate approved**\nSteward is implementing the fix and will pause again for approval before any push.`
          : `**${task.id} · approval granted**\nSteward is resuming within the approved scope.`,
        event.rootEventId,
      );
      if (controllerPublication) {
        try {
          await this.assertDocumentationScope(this.store.get(task.id));
          const published = await this.repositoryPreflight.publish(this.store.get(task.id));
          const verification = published.map((item) => [
            `${item.repo}@${item.commitSha}`,
            `branch ${item.branch}`,
            item.pullRequestUrl || "pull request was not created",
          ].join(" · ")).join("\n");
          await this.store.transaction((state) => {
            const current = state.tasks[task.id];
            current.status = "completed";
            current.completedAt = nowIso();
            current.approval = null;
            current.summary = `Published the approved documentation-only change for ${published.map((item) => item.repo).join(", ")}.`;
            current.verification = verification;
            current.error = "";
            audit(current, "published", "controller", verification);
          });
          await this.safeReply(task, taskSummary(this.store.get(task.id)), event.rootEventId);
          return publicTask(this.store.get(task.id));
        } catch (error) {
          await this.store.transaction((state) => {
            const current = state.tasks[task.id];
            current.status = "failed";
            current.completedAt = nowIso();
            current.error = String(error?.message || error).slice(0, 8_000);
            audit(current, "publication_failed", "controller", current.error);
          });
          await this.safeReply(task, taskSummary(this.store.get(task.id)), event.rootEventId);
          throw error;
        }
      }
      this.enqueue({
        taskId: task.id,
        message: resumeMessage,
        actor,
      });
      this.drain();
      return publicTask(task);
    }
    if (action === "steer") {
      if (!detail || String(detail).length > 8000) throw Object.assign(new Error('Scope instruction must be 1 to 8000 characters'), { statusCode: 400 });
      if (TERMINAL_STATUSES.has(task.status)) {
        throw Object.assign(new Error(`task ${task.id} is already ${task.status}`), { statusCode: 409 });
      }
      if (task.status === 'awaiting_approval') {
        await this.store.transaction(state => {
          const current = state.tasks[task.id];
          if (current.status !== 'awaiting_approval') throw Object.assign(new Error('Task state changed; refresh status before changing scope'), { statusCode: 409 });
          current.instruction = `${current.instruction.slice(0, 23000)}\n\nRevised scope: ${detail}`;
          current.pendingResumeInstruction = detail;
          current.previousApproval = structuredClone(current.approval);
          current.summary = 'The previous proposal is superseded by the revised instructions.';
          if (current.mode === 'triage' && current.approval?.phase !== 'before_execution') { current.previousTriage = current.triage; current.triage = null; }
          if (current.approval?.phase !== 'before_execution') current.approval = { phase: 'scope_revision', action: 'review the revised instructions and prepare an updated proposal', risk: 'No publishing or production changes are approved. Review the new proposal before further action.', requestedAt: nowIso() };
          if (event.sourceEventId) { state.eventIndex[event.sourceEventId] = current.id; appendCommandReceipt(current, acceptedCommandReceipt(event.sourceEventId, 'steer', current.status)); }
          audit(current, 'scope_changed_approval_retained', actor, detail);
        });
        await this.safeReply(this.store.get(task.id), taskSummary(this.store.get(task.id)), event.rootEventId);
        return publicTask(this.store.get(task.id));
      }
      if (this.active.has(task.id)) {
        await this.store.transaction((state) => {
          const current = state.tasks[task.id];
          if (event.sourceEventId) {
            state.eventIndex[event.sourceEventId] = task.id;
            appendCommandReceipt(
              current,
              acceptedCommandReceipt(
                event.sourceEventId,
                "steer",
                current.status,
              ),
            );
          }
          audit(current, "steered", actor, detail);
        });
        await this.hermes.steer(task.sessionKey, detail);
      } else {
        await this.store.transaction((state) => {
          const current = state.tasks[task.id];
          current.status = "queued";
          if (event.sourceEventId) {
            state.eventIndex[event.sourceEventId] = task.id;
            appendCommandReceipt(
              current,
              acceptedCommandReceipt(
                event.sourceEventId,
                "steer",
                current.status,
              ),
            );
          }
          audit(current, "steered", actor, detail);
        });
        this.enqueue({
          taskId: task.id,
          message: continuationPrompt(task, "steer", detail, actor),
          actor,
        });
        this.drain();
      }
      await this.safeReply(task, `**${task.id} · instruction received**\n${detail}`, event.rootEventId);
      return publicTask(task);
    }
    throw Object.assign(new Error(`unsupported action ${action}`), { statusCode: 400 });
  }

  async retryTask(task, actor, event) {
    if (!['failed', 'interrupted'].includes(task.status)) throw Object.assign(new Error('Retry requires a failed or interrupted task'), { statusCode: 409 });
    const previous = task.retryTaskId && this.store.get(task.retryTaskId);
    if (previous && !TERMINAL_STATUSES.has(previous.status)) return publicTask(previous);
    const recovery = isRecoverablePublication(task) || (task.status === 'interrupted' && task.alert?.kind === 'documentation-drift' && task.workspace?.status === 'prepared' && task.approval?.decision === 'approved' && task.approvedScope && /push|pull request|\bpr\b/i.test(task.approval.action || ''));
    if (recovery) await this.assertDocumentationScope(task);
    const diff = recovery ? await this.approvalDiff(task) : '';
    const contentDigest = recovery ? await this.approvalContentDigest(task, diff) : '';
    const child = await this.submit({ source: 'retry', actor, instruction: task.instruction, mode: task.mode, repositories: task.repositories, alert: task.alert, retryOf: task.id,
      rootEventId: task.buzz?.rootEventId, channelId: task.buzz?.channelId, sourceEventId: event.sourceEventId,
      notifyBuzz: !task.buzz, idempotencyKey: `retry:${task.id}:${previous?.id || 'first'}`,
      ...(recovery ? { preparedWorkspace: structuredClone(task.workspace), preparedKnowledge: structuredClone(task.knowledge), initialApproval: { phase: 'publication_recovery', action: 'push the previously prepared documentation branch and create a pull request', risk: 'Review the retained patch and fresh repository evidence. Production changes are excluded.', diff, contentDigest, requestedAt: nowIso() } } : {}),
    });
    await this.store.transaction(state => { state.tasks[task.id].retryTaskId = child.id; audit(state.tasks[task.id], 'retry_linked', actor, child.id); });
    return child;
  }

  async deny(task, actor, detail, event) {
    if (task.status !== "awaiting_approval") {
      throw Object.assign(new Error(`task ${task.id} is not awaiting approval`), { statusCode: 409 });
    }
    await this.store.transaction((state) => {
      const current = state.tasks[task.id];
      if (current.status !== 'awaiting_approval' || (event.via && event.approvalId !== current.approval?.id)) throw Object.assign(new Error('Denial decision changed; refresh status'), { statusCode: 409 });
      current.status = "denied";
      current.completedAt = nowIso();
      current.approval.decision = "denied";
      current.approval.decidedBy = actor;
      current.approval.decidedAt = nowIso();
      current.approval.note = detail || "";
      if (event.sourceEventId) state.eventIndex[event.sourceEventId] = task.id;
      audit(current, "denied", actor, detail);
      if (event.sourceEventId) {
        appendCommandReceipt(
          current,
          acceptedCommandReceipt(event.sourceEventId, "deny", current.status),
        );
      }
    });
    await this.safeReply(task, `**${task.id} · denied**\nThe requested action was not executed.`, event.rootEventId);
    return publicTask(task);
  }

  async cancel(task, actor, detail, event) {
    if (TERMINAL_STATUSES.has(task.status)) {
      if (event.sourceEventId) {
        throw Object.assign(new Error(`task ${task.id} is already ${task.status}`), {
          statusCode: 409,
        });
      }
      return publicTask(task);
    }
    const active = this.active.get(task.id);
    this.queue = this.queue.filter((item) => item.taskId !== task.id);
    this.queuedTaskIds.delete(task.id);
    await this.store.transaction((state) => {
      const current = state.tasks[task.id];
      current.status = "cancelled";
      current.completedAt = nowIso();
      current.error = detail || "Cancelled by an authorized operator.";
      if (event.sourceEventId) state.eventIndex[event.sourceEventId] = task.id;
      audit(current, "cancelled", actor, detail);
      if (event.sourceEventId) {
        appendCommandReceipt(
          current,
          acceptedCommandReceipt(
            event.sourceEventId,
            "cancel",
            current.status,
          ),
        );
      }
    });
    if (active) {
      active.abort.abort();
      await this.hermes.cancel(task.sessionKey).catch(() => {});
    }
    await this.safeReply(task, `**${task.id} · cancelled**\n${detail || "Cancelled by an authorized operator."}`, event.rootEventId);
    return publicTask(task);
  }

  drain() {
    while (this.active.size < this.maxConcurrent && this.queue.length) {
      const item = this.queue.shift();
      this.queuedTaskIds.delete(item.taskId);
      const task = this.store.get(item.taskId);
      if (!task || task.status !== "queued") continue;
      if (this.active.has(task.id)) continue;
      void this.execute(task, item.message, item.actor);
    }
  }

  async execute(task, message, actor) {
    if (this.active.has(task.id) || this.store.get(task.id)?.status !== "queued") return;
    const abort = new AbortController();
    this.active.set(task.id, { abort });
    const initialRun = !message;
    let lastProgressAt = 0;
    try {
      await this.store.transaction((state) => {
        const current = state.tasks[task.id];
        if (current.status !== 'queued') throw new Error('Task state changed before execution');
        current.status = initialRun ? 'preparing' : 'running';
        current.approval = current.approval?.decision === 'approved' ? null : current.approval;
        audit(current, initialRun ? 'workspace_preparing' : 'started', actor, '');
      });
      if (initialRun) {
        const workspace = await this.repositoryPreflight.prepare(this.store.get(task.id));
        await this.store.transaction((state) => audit(state.tasks[task.id], "knowledge_freshness_started", "system", ""));
        const knowledge = await this.projectIntelligence.prepare(this.store.get(task.id), workspace);
        await this.store.transaction((state) => {
          const current = state.tasks[task.id];
          current.workspace = workspace;
          current.knowledge = knowledge;
          current.status = "running";
          current.startedAt ||= nowIso();
          audit(
            current,
            "workspace_prepared",
            "system",
            workspace.status === "prepared"
              ? workspace.repositories.map((repo) => `${repo.repo}@${repo.baseSha}`).join(", ")
              : workspace.reason,
          );
          audit(current, "started", actor, "");
          audit(current, "knowledge_freshness_attested", "system", knowledge.status === "current" ? `${knowledge.contextId}:${knowledge.contextSha256}` : knowledge.status);
        });
        message = initialAgentPrompt(this.store.get(task.id));
      }
      await this.safeReply(task, `**${task.id} · running**\nThe Steward orchestrator has started the task.`);
      const output = await this.hermes.run({
        sessionKey: task.sessionKey,
        message,
        signal: abort.signal,
        approveTools: true,
        onEvent: async (event, data) => {
          if (!["tool", "thinking"].includes(event)) return;
          const now = Date.now();
          if (now - lastProgressAt < 60_000) return;
          lastProgressAt = now;
          const activity = "Checking evidence and working within the approved scope. Raw tool output remains private.";
          await this.safeReply(task, `**${task.id} · progress**\n${activity}`);
        },
      });
      if (this.store.get(task.id)?.status === "cancelled") return;
      const envelope = parseControlEnvelope(output);
      const expectedContext = this.store.get(task.id)?.knowledge;
      if (expectedContext?.status === "current" && envelope) {
        const attestation = envelope.context_attestation;
        if (attestation?.context_id !== expectedContext.contextId || attestation?.context_sha256 !== expectedContext.contextSha256) {
          throw new Error("Hermes completion context attestation is missing or does not match the controller-provided project context");
        }
        await this.store.transaction((state) => audit(state.tasks[task.id], "context_attestation_validated", "orchestrator", expectedContext.contextId));
      }
      // A triage run may only end at the estimate gate or in failure. Any other
      // result, including a bare "completed", is treated as a rejected estimate
      // so the task stays paused instead of slipping past the human.
      if (envelope && envelope.status !== "failed" && this.store.get(task.id)?.mode === "triage") {
        // Read-only is enforced, not requested. The contract asks the agent to
        // leave the worktree clean; this checks. A run that wrote anything
        // fails and its estimate is discarded however good the estimate looks.
        const dirty = await this.repositoryPreflight.dirtyWorktrees(this.store.get(task.id));
        if (dirty.length) {
          const detail = dirty.map((entry) => `${entry.repo}\n${entry.changes}`).join("\n");
          await this.store.transaction((state) => {
            const current = state.tasks[task.id];
            current.status = "failed";
            current.triage = {
              estimate: null,
              error: "the triage run modified a prepared worktree",
              receivedAt: nowIso(),
            };
            current.summary = "";
            current.approval = null;
            current.error = `Triage is read-only, but the prepared worktree was modified. The estimate was discarded and no fix can be approved from this run:\n${detail}`.slice(0, 8_000);
            current.completedAt = nowIso();
            audit(current, "triage_readonly_violation", "system", detail);
          });
        } else {
          const rejection = triageEstimateError(envelope.estimate);
          await this.store.transaction((state) => {
            const current = state.tasks[task.id];
            current.status = "awaiting_approval";
            current.triage = {
              estimate: rejection ? null : envelope.estimate,
              error: rejection,
              receivedAt: nowIso(),
            };
            current.summary = rejection ? "" : String(envelope.estimate.summary).slice(0, 8_000);
            current.approval = {
              action: rejection
                ? "none: the triage estimate was rejected and no fix can be approved from it"
                : "start the fix - this approves the plan, not the diff",
              risk: rejection
                ? `The estimate did not satisfy the triage contract: ${rejection}`
                : "Steward will implement the change and pause again for approval before any push or pull request.",
              requestedAt: nowIso(),
            };
            audit(
              current,
              rejection ? "triage_estimate_rejected" : "triage_estimate_recorded",
              "orchestrator",
              rejection || `${envelope.estimate.points} points, ${envelope.estimate.confidence} confidence`,
            );
          });
        }
      } else if (envelope?.status === "awaiting_approval") {
        const currentTask = this.store.get(task.id);
        if (currentTask.alert?.kind === "documentation-drift") {
          const changed = await this.repositoryPreflight.worktreeChangedFiles(currentTask);
          const forbidden = changed.filter((item) => !isDocumentationFile(item.file));
          if (forbidden.length) {
            const detail = forbidden.slice(0, 30).map((item) => `${item.repo}:${item.file}`).join(", ");
            await this.store.transaction((state) => {
              const current = state.tasks[task.id];
              current.status = "failed";
              current.error = `Documentation remediation changed prohibited files: ${detail}`.slice(0, 8_000);
              current.completedAt = nowIso();
              current.approval = null;
              audit(current, "documentation_scope_violation", "system", detail);
            });
            return;
          }
        }
        const diff = await this.approvalDiff(currentTask);
        const contentDigest = await this.approvalContentDigest(currentTask, diff);
        await this.store.transaction((state) => {
          const current = state.tasks[task.id];
          current.status = "awaiting_approval";
          current.summary = String(envelope.summary || "").slice(0, 8_000);
          current.approval = {
            action: String(envelope.action || "unspecified action").slice(0, 4_000),
            risk: String(envelope.risk || "").slice(0, 4_000),
            diff,
            contentDigest,
            requestedAt: nowIso(),
          };
          audit(current, "approval_requested", "orchestrator", current.approval.action);
        });
      } else if (envelope?.status === "failed") {
        await this.store.transaction((state) => {
          const current = state.tasks[task.id];
          current.status = "failed";
          current.summary = String(envelope.summary || "").slice(0, 8_000);
          current.error = String(envelope.error || "Agent reported failure").slice(0, 8_000);
          current.completedAt = nowIso();
          audit(current, "failed", "orchestrator", current.error);
        });
      } else if (envelope?.status === "completed") {
        await this.store.transaction((state) => {
          const current = state.tasks[task.id];
          current.status = "completed";
          current.summary = String(envelope.summary || "Task completed").slice(0, 8_000);
          current.verification = String(envelope.verification || "").slice(0, 8_000);
          current.completedAt = nowIso();
          audit(current, "completed", "orchestrator", current.summary);
        });
      } else {
        await this.store.transaction((state) => {
          const current = state.tasks[task.id];
          current.status = "failed";
          current.rawResult = String(output || "").trim().slice(0, 8_000);
          current.summary = "The agent returned an unreadable result. No completion is verified.";
          current.error = "Hermes returned no valid STEWARD_CONTROL_JSON completion envelope.";
          current.completedAt = nowIso();
          audit(current, "failed", "system", current.error);
        });
      }
    } catch (error) {
      if (this.store.get(task.id)?.status === "cancelled") return;
      await this.store.transaction((state) => {
        const current = state.tasks[task.id];
        current.status = "failed";
        current.error = String(error?.message || error).slice(0, 8_000);
        current.completedAt = nowIso();
        audit(current, "failed", "system", current.error);
      });
      this.logger.error("Steward task failed", { taskId: task.id, error: error?.message || String(error) });
    } finally {
      this.active.delete(task.id);
      const latest = this.store.get(task.id);
      if (latest && latest.status !== "cancelled") await this.safeReply(latest, taskSummary(latest));
      this.drain();
    }
  }

  // The real change, for the human deciding whether it may leave the machine.
  // If it cannot be read, say so: an unreadable diff must not silently turn the
  // gate back into the agent's self-report, and must not fail finished work.
  async assertDocumentationScope(task) {
    const changed = await this.repositoryPreflight.worktreeChangedFiles(task);
    if (changed.some(item => !isDocumentationFile(item.file))) {
      throw Object.assign(new Error('Documentation publication contains prohibited files; request a fresh investigation'), { statusCode: 409 });
    }
  }

  async approvalContentDigest(task, diff) {
    if (this.repositoryPreflight.publicationDigest) return this.repositoryPreflight.publicationDigest(task);
    // Injectable test preflights have no actual Git filesystem.
    return crypto.createHash('sha256').update(diff).digest('hex');
  }

  async approvalDiff(task) {
    try {
      return String(await this.repositoryPreflight.worktreeDiff(task) || "").slice(0, 8_000);
    } catch (error) {
      this.logger.error("Approval diff could not be read", { taskId: task.id, error: error?.message || String(error) });
      return `(the change could not be read from the worktree: ${String(error?.message || error).slice(0, 500)})`;
    }
  }

  async safeReply(task, content, overrideRoot = "", force = false) {
    if (!task?.buzz || this.buzz?.configured === false) return;
    const root = overrideRoot || task.buzz.rootEventId;
    await this.store.transaction(state => {
      const current = state.tasks[task.id];
      if (!current) return;
      const report = force ? content : taskReport(current);
      queueReply(current, root, report);
    });
    await this.flushReplyOutbox();
  }

  flushReplyOutbox() {
    if (this.buzz?.configured === false) return Promise.resolve();
    if (this.outboxFlush) return this.outboxFlush;
    this.outboxFlush = this.deliverReplyOutbox().finally(() => { this.outboxFlush = null; });
    return this.outboxFlush;
  }

  async deliverReplyOutbox() {
    let budget = 20;
    for (const task of this.store.list()) {
      for (const item of (task.replyOutbox || []).filter(x => x.status === 'pending' && Number(x.nextAttemptAt || 0) <= Date.now())) {
        if (--budget < 0) return;
        try {
          if (task.buzz?.channelId && this.buzz.channelId && task.buzz.channelId !== this.buzz.channelId) {
            await this.recoverBuzzThread(task.id, 'previous control channel is retired', item.root);
            continue;
          }
          if (this.buzz.prepareReply && !item.event) {
            const event = await this.buzz.prepareReply(item.root, item.content, item.key, item.createdAt);
            await this.store.transaction(state => {
              const current = state.tasks[task.id]?.replyOutbox?.find(x => x.key === item.key);
              if (current?.status === 'pending') current.event = event;
            });
          }
          const current = this.store.get(task.id)?.replyOutbox?.find(x => x.key === item.key);
          if (current?.status !== 'pending') continue;
          const receipt = current.event ? await this.buzz.publishPrepared(current.event) : await this.buzz.sendReply(current.root, current.content);
          if (receipt?.accepted === false) throw new Error('Buzz rejected the message');
          await this.store.transaction(state => {
            const entry = state.tasks[task.id]?.replyOutbox?.find(x => x.key === item.key);
            if (entry) { entry.status = 'delivered'; entry.deliveredAt = nowIso(); entry.lastError = ''; }
          });
        } catch (error) {
          if (error.code === 'BUZZ_ROOT_MISSING' && this.buzz.prepareMessage) {
            await this.recoverBuzzThread(task.id, 'original conversation is unavailable', item.root);
            continue;
          }
          await this.store.transaction(state => {
            const entry = state.tasks[task.id]?.replyOutbox?.find(x => x.key === item.key);
            if (entry?.status === 'pending') { entry.attempts += 1; entry.lastError = String(error.message).slice(0, 1000); entry.nextAttemptAt = Date.now() + Math.min(1800000, 1000 * 2 ** Math.min(entry.attempts, 11)); }
          });
          this.logger.error('Buzz message retained for retry', { taskId: task.id, error: error.message });
        }
      }
    }
  }
}
