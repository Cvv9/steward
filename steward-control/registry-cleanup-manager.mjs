import crypto from "node:crypto";

const AZURE_REGISTRY_ID = /^\/subscriptions\/[0-9a-f-]{36}\/resourceGroups\/[A-Za-z0-9_.()-]{1,90}\/providers\/Microsoft\.ContainerRegistry\/registries\/[a-z0-9][a-z0-9-]{2,49}$/i;
const GCP_REGISTRY_ID = /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/locations\/[a-z0-9-]{2,40}\/repositories\/[a-z][a-z0-9._-]{0,62}$/;
const DAY_MS = 24 * 60 * 60 * 1_000;
const PLAN_TTL_MS = 15 * 60 * 1_000;
const STALE_DAYS = 30;
const BUILDKIT_CACHE_STALE_DAYS = 7;

function publicOperation(operation) {
  if (!operation) return null;
  const repositoryMap = new Map();
  for (const target of operation.targets || []) {
    const summary = repositoryMap.get(target.repository) || {
      name: target.repository,
      targetCount: 0,
      targetBytes: 0,
    };
    summary.targetCount += 1;
    summary.targetBytes += target.imageSizeBytes || 0;
    repositoryMap.set(target.repository, summary);
  }
  return {
    id: operation.id,
    provider: operation.provider,
    registryId: operation.registryId,
    registryName: operation.registryName,
    status: operation.status,
    createdAt: operation.createdAt,
    updatedAt: operation.updatedAt,
    expiresAt: operation.expiresAt,
    staleBefore: operation.staleBefore,
    buildCacheStaleBefore: operation.buildCacheStaleBefore,
    planDigest: operation.planDigest,
    targetCount: operation.targetCount,
    targetBytes: operation.targetBytes,
    protectedCount: operation.protectedCount,
    manifestCount: operation.manifestCount,
    repositories: [...repositoryMap.values()].sort((left, right) => left.name.localeCompare(right.name)),
    ...(operation.receipt ? { receipt: operation.receipt } : {}),
    ...(operation.failureCode ? { failureCode: operation.failureCode } : {}),
  };
}

function failureCode(error) {
  const value = error instanceof Error ? error.message : "CLEANUP_FAILED";
  return /^[A-Z][A-Z0-9_]{2,80}(?:_[0-9]{3})?$/.test(value) ? value : "CLEANUP_FAILED";
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)} GB`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)} MB`;
  return `${Math.round(value / 1_000)} KB`;
}

function planAnnouncement(operation) {
  return [
    `**🧹 Registry cleanup plan ready: ${operation.registryName}**`,
    `Will delete ${operation.targetCount} versions (${formatBytes(operation.targetBytes)}); ${operation.protectedCount} in-use versions protected.`,
    "Approve in the incident hub dashboard within 15 minutes. This is a notification only — approval stays in Incident Hub.",
  ].join("\n");
}

function receiptAnnouncement(operation) {
  const receipt = operation.receipt || {};
  return [
    `**✅ Registry cleanup completed: ${operation.registryName}**`,
    `Deleted ${receipt.deletedCount ?? 0} versions and freed ${formatBytes(receipt.deletedBytes)}. Verification found ${receipt.remainingTargetCount ?? 0} approved targets remaining.`,
  ].join("\n");
}

function failureAnnouncement(operation) {
  return [
    `**❌ Registry cleanup failed: ${operation.registryName}**`,
    `Failure code ${operation.failureCode || "CLEANUP_FAILED"}. No further deletions will run for this plan; create a fresh plan in Incident Hub to retry.`,
  ].join("\n");
}

export function parseAllowedRegistryIds(value) {
  let entries;
  try {
    entries = JSON.parse(String(value || "[]"));
  } catch {
    throw new Error("STEWARD_REGISTRY_CLEANUP_ALLOWED_IDS_INVALID");
  }
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > 20) {
    throw new Error("STEWARD_REGISTRY_CLEANUP_ALLOWED_IDS_INVALID");
  }
  const ids = entries.map((item) => String(item));
  if (
    ids.some((item) => !AZURE_REGISTRY_ID.test(item) && !GCP_REGISTRY_ID.test(item))
    || new Set(ids.map((item) => item.toLowerCase())).size !== ids.length
  ) {
    throw new Error("STEWARD_REGISTRY_CLEANUP_ALLOWED_IDS_INVALID");
  }
  return ids;
}

export class RegistryCleanupManager {
  constructor({ store, cleaner, allowedRegistryIds, buzz = null, logger = console, now = Date.now, randomBytes = crypto.randomBytes }) {
    this.store = store;
    this.cleaner = cleaner;
    this.allowed = new Set(allowedRegistryIds.map((item) => item.toLowerCase()));
    this.buzz = buzz;
    this.logger = logger;
    this.now = now;
    this.randomBytes = randomBytes;
    this.inFlight = new Map();
  }

  // Notification only: a Buzz outage must never block or fail the cleanup flow.
  #announce(content) {
    if (!this.buzz || this.buzz.configured === false) return;
    void Promise.resolve()
      .then(() => this.buzz.sendMessage(content))
      .catch((error) => {
        this.logger.error?.("Buzz registry-cleanup announcement failed", {
          message: error instanceof Error ? error.message : String(error),
        });
      });
  }

  async initialize() {
    await this.store.load();
  }

  list() {
    return this.store.list().map(publicOperation);
  }

  get(id) {
    return publicOperation(this.store.get(id));
  }

  async createPlan({ registryId, actor }) {
    if (
      (!AZURE_REGISTRY_ID.test(registryId || "") && !GCP_REGISTRY_ID.test(registryId || ""))
      || !this.allowed.has(registryId.toLowerCase())
    ) {
      throw Object.assign(new Error("registry is not approved for cleanup"), { statusCode: 403 });
    }
    const created = this.now();
    const staleBefore = new Date(created - STALE_DAYS * DAY_MS).toISOString();
    const buildCacheStaleBefore = new Date(created - BUILDKIT_CACHE_STALE_DAYS * DAY_MS).toISOString();
    const plan = await this.cleaner.plan({ registryId, staleBefore, buildCacheStaleBefore });
    const id = `rc_${this.randomBytes(12).toString("hex")}`;
    const operation = {
      ...plan,
      id,
      status: plan.targetCount === 0 ? "completed" : "awaiting_approval",
      createdAt: new Date(created).toISOString(),
      updatedAt: new Date(created).toISOString(),
      expiresAt: new Date(created + PLAN_TTL_MS).toISOString(),
      requestedBy: String(actor || "unknown").slice(0, 200),
      ...(plan.targetCount === 0 ? {
        receipt: { deletedCount: 0, deletedBytes: 0, remainingTargetCount: 0, completedAt: new Date(created).toISOString() },
      } : {}),
    };
    await this.store.transaction((state) => {
      state.operations[id] = operation;
      for (const existing of Object.values(state.operations)) {
        if (
          existing.id !== id
          && existing.registryId.toLowerCase() === registryId.toLowerCase()
          && existing.status === "awaiting_approval"
        ) {
          existing.status = "superseded";
          existing.updatedAt = operation.updatedAt;
        }
      }
    });
    if (operation.status === "awaiting_approval") this.#announce(planAnnouncement(operation));
    return publicOperation(operation);
  }

  async approve({ id, planDigest, actor }) {
    if (this.inFlight.has(id)) {
      await this.inFlight.get(id);
      return this.get(id);
    }
    const start = this.#startApproval({ id, planDigest, actor });
    this.inFlight.set(id, start);
    try {
      const operation = await start;
      const execution = this.#executeApproved({ id, plan: operation.plan });
      this.inFlight.set(id, execution);
      void execution.finally(() => {
        if (this.inFlight.get(id) === execution) this.inFlight.delete(id);
      });
      return operation.publicOperation;
    } catch (error) {
      if (this.inFlight.get(id) === start) this.inFlight.delete(id);
      throw error;
    }
  }

  async #startApproval({ id, planDigest, actor }) {
    const operation = this.store.get(id);
    if (!operation) throw Object.assign(new Error("cleanup operation not found"), { statusCode: 404 });
    if (operation.status !== "awaiting_approval") {
      throw Object.assign(new Error("cleanup operation is not awaiting approval"), { statusCode: 409 });
    }
    if (!/^[a-f0-9]{64}$/.test(planDigest || "") || planDigest !== operation.planDigest) {
      throw Object.assign(new Error("cleanup plan digest does not match"), { statusCode: 409 });
    }
    if (this.now() >= Date.parse(operation.expiresAt)) {
      await this.store.transaction((state) => {
        state.operations[id].status = "expired";
        state.operations[id].updatedAt = new Date(this.now()).toISOString();
      });
      throw Object.assign(new Error("cleanup plan expired"), { statusCode: 409 });
    }
    const current = await this.cleaner.plan({
      registryId: operation.registryId,
      staleBefore: operation.staleBefore,
      buildCacheStaleBefore: operation.buildCacheStaleBefore,
    });
    if (current.planDigest !== operation.planDigest) {
      await this.store.transaction((state) => {
        state.operations[id].status = "replan_required";
        state.operations[id].updatedAt = new Date(this.now()).toISOString();
        state.operations[id].failureCode = "CLEANUP_PLAN_DRIFTED";
      });
      throw Object.assign(new Error("cleanup plan changed and must be reviewed again"), { statusCode: 409 });
    }
    await this.store.transaction((state) => {
      state.operations[id].status = "applying";
      state.operations[id].approvedBy = String(actor || "unknown").slice(0, 200);
      state.operations[id].updatedAt = new Date(this.now()).toISOString();
    });
    return { plan: current, publicOperation: this.get(id) };
  }

  async #executeApproved({ id, plan }) {
    try {
      const applied = await this.cleaner.apply(plan);
      const verification = await this.cleaner.plan({
        registryId: plan.registryId,
        staleBefore: plan.staleBefore,
        buildCacheStaleBefore: plan.buildCacheStaleBefore,
      });
      const remaining = new Set(verification.targets.map((target) => `${target.repository}@${target.digest}`));
      if (plan.targets.some((target) => remaining.has(`${target.repository}@${target.digest}`))) {
        throw new Error("CLEANUP_VERIFY_FAILED");
      }
      const completedAt = new Date(this.now()).toISOString();
      await this.store.transaction((state) => {
        state.operations[id].status = "completed";
        state.operations[id].updatedAt = completedAt;
        state.operations[id].receipt = {
          ...applied,
          remainingTargetCount: verification.targetCount,
          completedAt,
        };
      });
      this.#announce(receiptAnnouncement(this.store.get(id)));
    } catch (error) {
      await this.store.transaction((state) => {
        state.operations[id].status = "failed";
        state.operations[id].updatedAt = new Date(this.now()).toISOString();
        state.operations[id].failureCode = failureCode(error);
      });
      this.#announce(failureAnnouncement(this.store.get(id)));
    }
  }
}

export function publicRegistryCleanup(operation) {
  return publicOperation(operation);
}
