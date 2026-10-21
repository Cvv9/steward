import { TriageChannelPoster } from './triage-channels.mjs';
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BuzzClient } from "./buzz-client.mjs";
import { OPERATOR_APPROVAL, bearerToken, credentialActor, isEventId, parseCommand, publicTask, timingSafeEqualText } from "./control.mjs";
import { HermesClient } from "./hermes-client.mjs";
import { handleMcp } from "./mcp.mjs";
import { RepositoryPreflight } from "./repo-preflight.mjs";
import { ProjectIntelligenceClient } from "./project-intelligence-client.mjs";
import { AzureRegistryCleaner, createManagedIdentityTokenProvider } from "./azure-registry-cleaner.mjs";
import { GcpRegistryCleaner } from "./gcp-registry-cleaner.mjs";
import { AzureToGcpTokenProvider } from "./gcp-workload-identity.mjs";
import { RegistryCleanerRouter } from "./registry-cleaner-router.mjs";
import { RegistryCleanupManager, parseAllowedRegistryIds } from "./registry-cleanup-manager.mjs";
import { RegistryCleanupStore } from "./registry-cleanup-store.mjs";
import { TaskStore } from "./store.mjs";
import { TaskManager } from "./task-manager.mjs";
import { GithubSourceVerifier } from "./source-verification.mjs";
import { WorkActionService } from "./work-actions.mjs";
import { WorkActionStore } from "./work-action-store.mjs";
import { WorkProjectionClient } from "./work-projection-client.mjs";

const PORT = Number(process.env.PORT || 8792);
const DATA_DIR = process.env.STEWARD_CONTROL_DATA_DIR || "/data";
const WORKFLOW_TOKEN = process.env.BUZZ_STEWARD_WORKFLOW_TOKEN || "";
const API_TOKEN = process.env.STEWARD_CONTROL_API_TOKEN || "";
const READ_TOKEN = process.env.STEWARD_CONTROL_READ_TOKEN || "";
const APPROVAL_TOKEN = process.env.STEWARD_APPROVAL_API_TOKEN || "";
const MAX_BODY = 64 * 1024;
// approve authorizes a push/PR; steer rewrites what the agent does mid-flight.
const APPROVAL_ACTIONS = new Set(["approve", "steer"]);

function required(name) {
  const value = String(process.env[name] || "").trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function optionalGcpCleaner(fetchImpl) {
  const values = {
    workloadIdentityProvider: String(process.env.GCP_WIF_PROVIDER || "").trim(),
    serviceAccountEmail: String(process.env.GCP_CLEANUP_SERVICE_ACCOUNT_EMAIL || "").trim(),
    azureTokenResource: String(process.env.GCP_WIF_AZURE_TOKEN_RESOURCE || "").trim(),
  };
  const configured = Object.values(values).filter(Boolean).length;
  if (configured === 0) return null;
  if (configured !== Object.keys(values).length) return null;
  return new GcpRegistryCleaner({
    tokenProvider: new AzureToGcpTokenProvider({
      ...values,
      azureManagedIdentityClientId: String(process.env.GCP_WIF_AZURE_MANAGED_IDENTITY_CLIENT_ID || "").trim(),
      fetchImpl,
    }),
    fetchImpl,
  });
}

function json(res, status, payload, headers = {}) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
    "cache-control": "no-store",
    ...headers,
  });
  res.end(body);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(new Error("request body too large"), { statusCode: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("invalid JSON"), { statusCode: 400 });
  }
}

function authorized(req, expected) {
  return Boolean(expected) && timingSafeEqualText(bearerToken(req.headers.authorization), expected);
}

// Identifies which configured credential the caller presented. An unset
// approval token can never match, so dangerous actions fail closed.
export function validateReadCredential(readToken, privilegedTokens) {
  if (readToken && privilegedTokens.some((token) => token && token === readToken)) {
    throw new Error("STEWARD_CONTROL_READ_TOKEN must differ from every write-capable credential");
  }
}

function credentialFor(req) {
  if (authorized(req, READ_TOKEN)) return { identity: "credential:read-api", canApprove: false, readOnly: true };
  if (authorized(req, APPROVAL_TOKEN)) return { identity: "credential:approval-api", canApprove: true };
  if (authorized(req, API_TOKEN)) return { identity: "credential:control-api", canApprove: false };
  return null;
}

export async function verifyBuzzWorkAction({ buzz, manager, eventId, expected }) {
  if (!buzz?.verifiedCommand) {
    throw Object.assign(new Error("Buzz verification is not configured"), { statusCode: 503, code: "buzz_verification_unavailable" });
  }
  const { event, rootEventId } = await buzz.verifiedCommand(eventId);
  const actor = String(event?.pubkey || "").toLowerCase();
  if (!manager?.allowedPubkeys?.has(actor)) {
    throw Object.assign(new Error("Buzz author is not authorized"), { statusCode: 403, code: "buzz_author_unauthorized" });
  }
  const threadedTask = manager.store?.byRoot?.(rootEventId) || null;
  if (expected.taskId && threadedTask?.id !== expected.taskId) {
    throw Object.assign(new Error("Buzz event is not in the requested task thread"), { statusCode: 409, code: "buzz_thread_mismatch" });
  }
  const command = parseCommand(event?.content, threadedTask?.id || "");
  if (command.action !== expected.action) {
    throw Object.assign(new Error("Buzz command does not match the requested action"), { statusCode: 409, code: "buzz_command_mismatch" });
  }
  if (expected.taskId && command.taskId !== expected.taskId) {
    throw Object.assign(new Error("Buzz command is bound to a different task"), { statusCode: 409, code: "buzz_task_mismatch" });
  }
  const commandDetail = command.action === "submit" ? command.instruction : command.detail;
  if (String(commandDetail || "").trim() !== String(expected.detail || "").trim()) {
    throw Object.assign(new Error("Buzz command detail does not match the requested action"), { statusCode: 409, code: "buzz_command_mismatch" });
  }
  const prior = manager.store?.byEvent?.(event.id);
  if (prior && expected.taskId && prior.id !== expected.taskId) {
    throw Object.assign(new Error("Buzz event is already bound to a different task"), { statusCode: 409, code: "buzz_event_conflict" });
  }
  if (expected.approvalId && command.approvalId !== expected.approvalId) throw Object.assign(new Error('Buzz decision does not match the requested action'), { statusCode: 409, code: 'buzz_decision_mismatch' });
  return { actor, rootEventId, ...(command.approvalId ? { approvalId: command.approvalId } : {}) };
}

export async function createControlServer(overrides = {}) {
  validateReadCredential(READ_TOKEN, [WORKFLOW_TOKEN, API_TOKEN, APPROVAL_TOKEN]);
  const store = overrides.store || overrides.manager?.store || new TaskStore(path.join(DATA_DIR, "tasks.json"), {
    sharedReadGid: process.env.STEWARD_TASK_READ_GID,
  });
  const triagePoster = overrides.triagePoster || new TriageChannelPoster({
    relayUrl: process.env.BUZZ_RELAY_URL,
    privateKey: process.env.BUZZ_STEWARD_BOT_PRIVATE_KEY,
    channels: {
      'needs-you': process.env.BUZZ_STEWARD_NEEDS_YOU_CHANNEL_ID || '',
      handled: process.env.BUZZ_STEWARD_HANDLED_CHANNEL_ID || '',
      operations: process.env.BUZZ_STEWARD_OPERATIONS_CHANNEL_ID || '',
      'tech-radar': process.env.BUZZ_STEWARD_TECH_RADAR_CHANNEL_ID || '',
    },
    statePath: path.join(DATA_DIR, 'triage-deliveries.json'),
  });
  let manager = overrides.manager;
  let buzz = overrides.buzz || null;
  if (!manager) {
    const buzzConfigured = ["BUZZ_RELAY_URL", "BUZZ_STEWARD_BOT_PRIVATE_KEY", "BUZZ_STEWARD_CHANNEL_ID", "BUZZ_STEWARD_ALLOWED_PUBKEYS", "BUZZ_STEWARD_WORKFLOW_TOKEN"].every((name) => process.env[name]);
    if (!buzz && !buzzConfigured) console.info("Buzz: not configured (disabled)");
    buzz = buzz || (buzzConfigured ? new BuzzClient({
      binary: process.env.BUZZ_BINARY || "/usr/local/bin/buzz",
      relayUrl: required("BUZZ_RELAY_URL"),
      privateKey: required("BUZZ_STEWARD_BOT_PRIVATE_KEY"),
      channelId: required("BUZZ_STEWARD_CHANNEL_ID"),
    }) : { configured: false, channelId: "" });
    const hermes = overrides.hermes || new HermesClient({
      baseUrl: process.env.HERMES_BFF_URL || "http://hermes-workspace:3000",
      password: required("HERMES_PASSWORD"),
      apiBaseUrl: process.env.HERMES_API_URL || "http://hermes-agent:8642",
      apiToken: required("API_SERVER_KEY"),
    });
    const repositoryPreflight = overrides.repositoryPreflight || new RepositoryPreflight({
      registryPath: process.env.PROJECT_REGISTRY_PATH || "/workspace/projects/projects.json",
      projectRoot: process.env.PROJECT_ROOT || "/workspace/projects/repos",
      worktreeRoot: process.env.STEWARD_WORKTREE_ROOT || "/workspace/projects/task-worktrees",
      githubToken: process.env.GITHUB_TOKEN || "",
      workspaceUid: process.env.STEWARD_WORKSPACE_UID || "10000",
      workspaceGid: process.env.STEWARD_WORKSPACE_GID || "10000",
    });
    const projectIntelligence = overrides.projectIntelligence || new ProjectIntelligenceClient({
      baseUrl: process.env.PROJECT_INTELLIGENCE_URL || "http://project-intelligence:8793",
      token: process.env.PROJECT_INTELLIGENCE_ADMIN_TOKEN || "",
      mode: process.env.PROJECT_INTELLIGENCE_MODE || "enforce",
      timeoutMs: process.env.PROJECT_INTELLIGENCE_TIMEOUT_MS || "180000",
      maxContextBytes: process.env.PROJECT_INTELLIGENCE_MAX_CONTEXT_BYTES || "32000",
    });
    const allowedPubkeys = overrides.allowedPubkeys || String(process.env.BUZZ_STEWARD_ALLOWED_PUBKEYS || "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    manager = new TaskManager({
      store,
      buzz,
      hermes,
      repositoryPreflight,
      projectIntelligence,
      sourceVerifier: overrides.sourceVerifier || new GithubSourceVerifier({ token: process.env.GITHUB_TOKEN || "" }),
      allowedPubkeys,
      maxConcurrent: Number(process.env.STEWARD_CONTROL_MAX_CONCURRENT || 2),
    });
  }
  await manager.initialize();
  let registryCleanupManager = overrides.registryCleanupManager;
  const azureCleanupConfigured = Boolean(process.env.AZURE_SUBSCRIPTION_ID && process.env.AZURE_TENANT_ID);
  const gcpCleanupConfigured = ["GCP_WIF_PROVIDER", "GCP_CLEANUP_SERVICE_ACCOUNT_EMAIL", "GCP_WIF_AZURE_TOKEN_RESOURCE"].every((key) => process.env[key]);
  let cleanupAllowedIds = [];
  try { cleanupAllowedIds = parseAllowedRegistryIds(process.env.STEWARD_REGISTRY_CLEANUP_ALLOWED_IDS); }
  catch { /* Missing, empty or invalid optional allowlists never enable deletion. */ }
  if (!registryCleanupManager && (overrides.manager || !cleanupAllowedIds.length || (!azureCleanupConfigured && !gcpCleanupConfigured))) {
    if (!overrides.manager) console.info("Registry cleanup: not configured (disabled)");
    const unavailable = async () => {
      throw Object.assign(new Error("registry cleanup is not configured"), { statusCode: 503 });
    };
    registryCleanupManager = {
      configured: false,
      initialize: async () => undefined,
      list: () => [],
      get: () => null,
      createPlan: unavailable,
      approve: unavailable,
    };
  }
  if (!registryCleanupManager) {
    const fetchImpl = overrides.fetchImpl || globalThis.fetch;
    const cleaners = [];
    if (process.env.AZURE_SUBSCRIPTION_ID && process.env.AZURE_TENANT_ID) cleaners.push(new AzureRegistryCleaner({
        subscriptionId: required("AZURE_SUBSCRIPTION_ID"),
        tenantId: required("AZURE_TENANT_ID"),
        tokenProvider: createManagedIdentityTokenProvider({ fetchImpl }),
        fetchImpl,
      }));
    const gcpCleaner = optionalGcpCleaner(fetchImpl);
    if (gcpCleaner) cleaners.push(gcpCleaner);
    registryCleanupManager = new RegistryCleanupManager({
      store: new RegistryCleanupStore(path.join(DATA_DIR, "registry-cleanups.json")),
      cleaner: new RegistryCleanerRouter(cleaners),
      allowedRegistryIds: cleanupAllowedIds,
      buzz,
    });
  }
  await registryCleanupManager.initialize();

  let workActionService = overrides.workActionService;
  if (!workActionService) {
    const workActionStore = overrides.workActionStore || new WorkActionStore(path.join(DATA_DIR, "work-actions.json"));
    await workActionStore.load();
    workActionService = new WorkActionService({
      manager,
      store: workActionStore,
      projection: overrides.workProjection || new WorkProjectionClient({
        baseUrl: process.env.LEDGER_URL || "http://ledger:8794",
        token: process.env.LEDGER_READ_TOKEN || "",
        timeoutMs: process.env.WORK_PROJECTION_TIMEOUT_MS || "5000",
        fetchImpl: overrides.fetchImpl || globalThis.fetch,
      }),
      verifyBuzzSource: (eventId, expected) => verifyBuzzWorkAction({ buzz, manager, eventId, expected }),
    });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://steward-control.internal");
    try {
      if (
        req.method === "GET"
        && (url.pathname === "/health" || url.pathname === "/integrations/steward/health")
      ) {
        json(res, 200, { status: "ok", active: manager.active.size, queued: manager.queue.length });
        return;
      }

      if (req.method === "GET" && url.pathname === "/integrations/steward/v1/connectivity") {
        if (!credentialFor(req)) { json(res, 401, { error: "unauthorized" }); return; }
        let connected = false;
        try {
          await buzz.invoke("messages", "get", "--channel", buzz.channelId, "--limit", "1");
          connected = true;
        } catch { /* Return only a fixed public-safe status, never CLI output. */ }
        json(res, 200, { registryCleanup: { configured: registryCleanupManager.configured !== false }, buzz: { configured: buzz?.configured !== false && Boolean(buzz), connected, code: buzz?.configured === false || !buzz ? "not_configured" : connected ? "channel_access_verified" : "buzz_channel_unavailable" } });
        return;
      }

      const buzzMatch = /^\/integrations\/buzz\/commands\/([a-f0-9]{64})$/i.exec(url.pathname);
      if (req.method === "POST" && buzzMatch) {
        if (!authorized(req, WORKFLOW_TOKEN)) {
          json(res, 401, { error: "unauthorized" });
          return;
        }
        if (!isEventId(buzzMatch[1])) {
          json(res, 400, { error: "invalid event ID" });
          return;
        }
        const eventId = buzzMatch[1].toLowerCase();
        void manager.handleBuzzEvent(eventId).catch((error) => {
          console.error("Steward Buzz command failed", {
            eventId,
            error: error?.message || String(error),
          });
        });
        json(res, 202, { accepted: true, eventId });
        return;
      }

      if (url.pathname === "/integrations/steward/mcp" && req.method === "POST") {
        const credential = credentialFor(req);
        if (!credential) {
          json(res, 401, { error: "unauthorized" });
          return;
        }
        const response = await handleMcp(manager, await readJson(req), credential, workActionService);
        if (response === null) {
          res.writeHead(202, { "cache-control": "no-store" });
          res.end();
        } else {
          json(res, 200, response);
        }
        return;
      }

      const apiPath = url.pathname.replace(/^\/integrations\/steward/, "");
      if (apiPath.startsWith("/v1/")) {
        const credential = credentialFor(req);
        if (!credential) {
          json(res, 401, { error: "unauthorized" });
          return;
        }
        // An allowlist prevents future routes from granting read credentials effects.
        if (credential.readOnly && !(req.method === "GET" && /^\/v1\/tasks(?:\/[^/]+)?$/.test(apiPath))) {
          json(res, 403, { error: "read-only credential cannot perform this operation" });
          return;
        }
        if (req.method === "POST" && apiPath === "/v1/triage-posts") {
          if (credential.identity !== "credential:control-api") {
            json(res, 403, { error: "control credential required" });
            return;
          }
          try {
            const result = await triagePoster.post(await readJson(req));
            json(res, result.duplicate ? 200 : 201, result);
          } catch (error) {
            json(res, error.statusCode || 500, { error: error.statusCode ? error.message : "triage delivery failed" });
          }
          return;
        }
        if (req.method === "POST" && apiPath === "/v1/work-actions") {
          const receipt = await workActionService.apply(await readJson(req), credential);
          json(res, 202, receipt);
          return;
        }
        const workActionMatch = /^\/v1\/work-actions\/([^/]+)$/.exec(apiPath);
        if (req.method === "GET" && workActionMatch) {
          const receipt = workActionService.getReceipt(decodeURIComponent(workActionMatch[1]));
          if (!receipt) {
            json(res, 404, { error: "work action receipt not found" });
            return;
          }
          json(res, 200, receipt);
          return;
        }
        if (req.method === "GET" && apiPath === "/v1/tasks") {
          const statusFilter = url.searchParams.get("status");
          const tasks = store.list()
            .filter((task) => !statusFilter || task.status === statusFilter)
            .map((task) => publicTask(task));
          json(res, 200, { tasks });
          return;
        }
        if (req.method === "POST" && apiPath === "/v1/tasks") {
          const body = await readJson(req);
          const task = await manager.submit({
            source: body.notifyBuzz ? "automation" : "agent-api",
            actor: credentialActor(credential.identity, body.actor),
            instruction: body.instruction,
            repositories: body.repositories,
            mode: body.mode,
            idempotencyKey: body.idempotencyKey,
            notifyBuzz: body.notifyBuzz === true,
            alert: body.alert,
            autonomy: body.autonomy,
          });
          json(res, 202, task);
          return;
        }
        if (apiPath === "/v1/registry-cleanups" && req.method === "GET") {
          json(res, 200, { items: registryCleanupManager.list() });
          return;
        }
        if (apiPath === "/v1/registry-cleanups" && req.method === "POST") {
          const body = await readJson(req);
          const operation = await registryCleanupManager.createPlan({
            registryId: String(body.registryId || ""),
            actor: credentialActor(credential.identity, body.actor),
          });
          json(res, 201, operation);
          return;
        }
        const cleanupMatch = /^\/v1\/registry-cleanups\/(rc_[a-f0-9]{24})(?:\/(approve))?$/.exec(apiPath);
        if (cleanupMatch && req.method === "GET" && !cleanupMatch[2]) {
          const operation = registryCleanupManager.get(cleanupMatch[1]);
          if (!operation) {
            json(res, 404, { error: "cleanup operation not found" });
            return;
          }
          json(res, 200, operation);
          return;
        }
        if (cleanupMatch && req.method === "POST" && cleanupMatch[2] === "approve") {
          if (!credential.canApprove) {
            json(res, 403, { error: "cleanup approval requires the Steward approval credential" });
            return;
          }
          const body = await readJson(req);
          const operation = await registryCleanupManager.approve({
            id: cleanupMatch[1],
            planDigest: String(body.planDigest || ""),
            actor: credentialActor(credential.identity, body.actor),
          });
          json(res, 200, operation);
          return;
        }
        const match = /^\/v1\/tasks\/([^/]+)(?:\/(steer|approve|deny|cancel|retry))?$/.exec(apiPath);
        if (match && req.method === "GET" && !match[2]) {
          const task = store.get(match[1]);
          if (!task) {
            json(res, 404, { error: "task not found" });
            return;
          }
          json(res, 200, publicTask(task));
          return;
        }
        if (match && req.method === "POST" && match[2]) {
          const body = await readJson(req);
          if (APPROVAL_ACTIONS.has(match[2]) && !credential.canApprove) {
            json(res, 403, { error: `${match[2]} requires the Steward approval credential` });
            return;
          }
          const detail = body.instruction || body.note || body.reason || "";
          const task = await manager.applyAction(
            match[2],
            match[1],
            String(detail),
            credentialActor(credential.identity, body.actor),
            { via: "rest", ...(credential.canApprove ? { [OPERATOR_APPROVAL]: true } : {}), ...(body.approvalId ? { approvalId: body.approvalId } : {}) },
          );
          json(res, 202, task);
          return;
        }
      }

      json(res, 404, { error: "not found" });
    } catch (error) {
      const status = Number(error?.statusCode || 500);
      if (status >= 500) console.error("Steward control request failed", { path: url.pathname, error: error?.message || String(error) });
      json(res, status, {
        error: error?.message || "internal server error",
        ...(error?.code ? { code: error.code } : {}),
      });
    }
  });

  return { server, manager, registryCleanupManager, workActionService };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!API_TOKEN) throw new Error("STEWARD_CONTROL_API_TOKEN is required");
  if (APPROVAL_TOKEN && APPROVAL_TOKEN === API_TOKEN) throw new Error("STEWARD_APPROVAL_API_TOKEN must differ from STEWARD_CONTROL_API_TOKEN");
  const { server } = await createControlServer();
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Steward control listening on :${PORT}`);
  });
}
