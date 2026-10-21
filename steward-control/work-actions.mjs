import { createHash } from "node:crypto";
import { OPERATOR_APPROVAL } from "./control.mjs";

const ACTIONS = new Set(["submit", "approve", "deny", "steer", "cancel"]);
const PRIVILEGED = new Set(["approve", "steer"]);
const APPLIED_APPROVAL_STATUSES = new Set(["queued", "preparing", "running", "publishing", "completed"]);
const ACTIVE_TASK_STATUSES = new Set(["queued", "preparing", "running", "publishing", "awaiting_approval"]);

function coded(message, code, statusCode = 400) {
  return Object.assign(new Error(message), { code, statusCode });
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).filter((key) => value[key] !== undefined).sort().map((key) => [key, stable(value[key])]));
}

function normalizeRequest(input = {}) {
  const source = input.source && typeof input.source === "object" ? input.source : {};
  const request = {
    actionId: String(input.actionId || "").trim(),
    action: String(input.action || "").trim(),
    workItemKey: String(input.workItemKey || "").trim(),
    ...(input.taskId ? { taskId: String(input.taskId).trim() } : {}),
    ...(input.approvalId ? { approvalId: String(input.approvalId).trim() } : {}),
    expectedProjectionVersion: String(input.expectedProjectionVersion || "").trim(),
    reason: String(input.reason || "").trim(),
    ...(input.instruction ? { instruction: String(input.instruction).trim() } : {}),
    source: {
      kind: String(source.kind || "api").trim(),
      ...(source.eventId ? { eventId: String(source.eventId).trim().toLowerCase() } : {}),
    },
  };
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(request.actionId)) throw coded("actionId must be 8 to 128 safe characters", "invalid_action_id");
  if (!ACTIONS.has(request.action)) throw coded("unsupported work action", "invalid_action");
  if (!/^ticket:[^/\s]+\/[^#\s]+#\d+$/.test(request.workItemKey)) throw coded("workItemKey must be ticket:owner/repo#number", "invalid_work_item");
  if (!/^[0-9a-f]{64}$/.test(request.expectedProjectionVersion)) throw coded("expectedProjectionVersion must be a SHA-256 digest", "invalid_projection_version");
  if (request.reason.length < 3 || request.reason.length > 1000) throw coded("reason must be 3 to 1000 characters", "invalid_reason");
  if (!new Set(["api", "buzz", "forge"]).has(request.source.kind)) throw coded("source kind must be api, buzz, or forge", "invalid_source");
  if (request.source.kind === "buzz" && !/^[0-9a-f]{64}$/.test(request.source.eventId || "")) throw coded("Buzz source requires a valid eventId", "invalid_source");
  if (request.action === "submit" && (!request.instruction || request.instruction.length < 3)) throw coded("submit requires an instruction", "invalid_instruction");
  if (request.action === "steer" && (!request.instruction || request.instruction.length < 1)) throw coded("steer requires an instruction", "invalid_instruction");
  if (request.instruction && request.instruction.length > 8000) throw coded("instruction is too long", "invalid_instruction");
  if (request.action !== "submit" && !request.taskId) throw coded(`${request.action} requires taskId`, "missing_task_id");
  if (request.action === "submit" && request.taskId) throw coded("submit must not include taskId", "invalid_task_id");
  return request;
}

function linkedTasks(item) {
  return [item?.execution?.implementationTask, item?.execution?.qaTask].filter(Boolean);
}

function currentTask(item, taskId) {
  return linkedTasks(item).find((task) => task.id === taskId) || null;
}

function assertFresh(item) {
  for (const source of ["github", "steward"]) {
    const status = item?.derived?.freshness?.[source];
    if (!status || status.available === false || status.stale === true) {
      throw coded(`${source} authority is not fresh`, "source_not_fresh", 409);
    }
  }
}

function assertEligible(item, request, task) {
  assertFresh(item);
  const phase = String(item?.derived?.phase || "");
  if (phase === "drifted") throw coded("work item must be reconciled before mutation", "work_item_ineligible", 409);
  if (request.action === "submit") {
    const loopLabels = (item?.canonical?.labels || []).filter((label) => String(label).startsWith("loop:"));
    if (loopLabels.length !== 1 || item?.canonical?.state !== "open" || !["triage", "ready"].includes(phase) || linkedTasks(item).some((entry) => ACTIVE_TASK_STATUSES.has(entry.status))) {
      throw coded("work item is not eligible for submission", "work_item_ineligible", 409);
    }
    return;
  }
  if (!task) throw coded(`task ${request.taskId} is not linked to ${request.workItemKey}`, "task_not_linked", 409);
  const status = String(task.status || "");
  if (["approve", "deny"].includes(request.action) && (phase !== "awaiting_approval" || status !== "awaiting_approval")) {
    throw coded(`${request.action} is allowed only for an awaiting-approval task`, "work_item_ineligible", 409);
  }
  if (request.action === "steer" && !["queued", "preparing", "running", "awaiting_approval"].includes(status)) {
    throw coded("steer is allowed only for active work", "work_item_ineligible", 409);
  }
  if (request.action === "cancel" && !ACTIVE_TASK_STATUSES.has(status)) {
    throw coded("cancel is allowed only for active work", "work_item_ineligible", 409);
  }
}

export class WorkActionService {
  constructor({ manager, projection, store, verifyBuzzSource = async () => undefined, now = () => new Date().toISOString() } = {}) {
    this.manager = manager;
    this.projection = projection;
    this.store = store;
    this.verifyBuzzSource = verifyBuzzSource;
    this.now = now;
    this.inFlight = new Map();
    this.workInFlight = new Map();
  }

  digestRequest(input) {
    return createHash("sha256").update(JSON.stringify(stable(normalizeRequest(input)))).digest("hex");
  }

  getReceipt(actionId) {
    return this.store.get(String(actionId || ""));
  }

  async persist(receipt) {
    await this.store.transaction((state) => {
      if (!state.receipts || typeof state.receipts !== "object") state.receipts = {};
      state.receipts[receipt.actionId] = receipt;
    });
    return receipt;
  }

  async recover(receipt, item) {
    const request = receipt.request;
    const task = request.taskId ? currentTask(item, request.taskId) : null;
    let applied = false;
    if (request.action === "cancel") applied = task?.status === "cancelled";
    if (request.action === "deny") applied = task?.status === "denied";
    if (request.action === "approve") applied = APPLIED_APPROVAL_STATUSES.has(task?.status);
    if (!applied) throw coded("the prior action outcome cannot be proven; inspect authority state before retrying with a new action ID", "action_in_doubt", 409);
    return this.persist({ ...receipt, status: "applied", recovered: true, appliedAt: this.now(), afterStatus: task.status, taskId: task.id });
  }

  async apply(input, credential = {}) {
    const request = normalizeRequest(input);
    const digest = this.digestRequest(request);
    const existing = this.store.get(request.actionId);
    if (existing) {
      if (existing.digest !== digest) throw coded("actionId was already used for different content", "idempotency_conflict", 409);
      if (existing.status !== "requested") return existing;
      const item = await this.projection.get(request.workItemKey);
      return this.recover(existing, item);
    }
    const inFlight = this.inFlight.get(request.actionId);
    if (inFlight) {
      if (inFlight.digest !== digest) throw coded("actionId is already in flight with different content", "idempotency_conflict", 409);
      return inFlight.operation;
    }
    if (request.action === "submit" && this.workInFlight.has(request.workItemKey)) {
      throw coded("another submission for this work item is in flight", "work_item_busy", 409);
    }
    const operation = this.applyNew(request, digest, credential);
    this.inFlight.set(request.actionId, { digest, operation });
    if (request.action === "submit") this.workInFlight.set(request.workItemKey, operation);
    try {
      return await operation;
    } finally {
      this.inFlight.delete(request.actionId);
      if (request.action === "submit" && this.workInFlight.get(request.workItemKey) === operation) this.workInFlight.delete(request.workItemKey);
    }
  }

  async applyNew(request, digest, credential) {
    if (PRIVILEGED.has(request.action) && !credential.canApprove) throw coded(`${request.action} requires the Steward approval credential`, "approval_required", 403);
    const item = await this.projection.get(request.workItemKey);
    if (item.projectionVersion !== request.expectedProjectionVersion) throw coded("Work Projection changed; refresh before applying the action", "stale_projection", 409);
    const task = request.taskId ? currentTask(item, request.taskId) : null;
    assertEligible(item, request, task);
    if (request.action === "submit") {
      const prior = typeof this.store.list === "function" ? this.store.list().find((receipt) =>
        receipt?.request?.action === "submit"
        && receipt?.request?.workItemKey === request.workItemKey
        && receipt?.request?.expectedProjectionVersion === request.expectedProjectionVersion
        && ["requested", "applied"].includes(receipt.status)) : null;
      if (prior) throw coded(`work was already submitted by action ${prior.actionId}`, "work_already_submitted", 409);
    }
    const provenance = request.source.kind === "buzz" ? await this.verifyBuzzSource(request.source.eventId, {
      action: request.action,
      taskId: request.taskId || null,
      workItemKey: request.workItemKey,
      detail: request.action === "steer" || request.action === "submit" ? request.instruction : request.reason,
        approvalId: request.approvalId,
    }) : null;
    const actor = String(provenance?.actor || credential.identity || "credential:unknown");
    const receipt = {
      actionId: request.actionId,
      digest,
      status: "requested",
      request,
      actor,
      requestedAt: this.now(),
      beforeStatus: task?.status || null,
      taskId: task?.id || null,
      ...(provenance?.rootEventId ? { buzzRootEventId: provenance.rootEventId } : {}),
    };
    await this.persist(receipt);
    try {
      let result;
      if (request.action === "submit") {
        result = await this.manager.submit({
          source: "agent-api",
          actor,
          instruction: request.instruction,
          repositories: [item.canonical.repo],
          idempotencyKey: `work-action:${request.actionId}`,
          notifyBuzz: true,
          alert: { kind: "work-action", primaryUrl: item.canonical.url, workItemKey: item.key },
        });
      } else {
        const detail = request.action === "steer" ? request.instruction : request.reason;
        result = await this.manager.applyAction(request.action, request.taskId, detail, actor, {
          via: request.source.kind === "buzz" ? "buzz" : "rest",
          ...(credential.canApprove ? { [OPERATOR_APPROVAL]: true } : {}),
            ...((provenance?.approvalId || request.approvalId) ? { approvalId: provenance?.approvalId || request.approvalId } : {}),
          ...(request.source.eventId ? { sourceEventId: request.source.eventId } : {}),
        });
      }
      return this.persist({
        ...receipt,
        status: "applied",
        appliedAt: this.now(),
        taskId: result?.id || receipt.taskId,
        afterStatus: result?.status || null,
      });
    } catch (error) {
      await this.persist({ ...receipt, status: "failed", failedAt: this.now(), error: String(error?.message || error).slice(0, 1000) });
      throw error;
    }
  }
}

export { normalizeRequest as normalizeWorkActionRequest };
