// Ledger service: REST + MCP over a rebuildable cross-reference graph (spec §9).
//
// Mirrors project-intelligence's serving pattern: http.createServer routing,
// bearer-token credentials (LEDGER_READ_TOKEN / LEDGER_ADMIN_TOKEN), a scheduled
// background job, and a createLedgerServer(overrides) factory so tests can inject
// stubs and drive the request handler without listening on a real port.
//
// The graph is a disposable read model: state is persisted atomically to
// <LEDGER_DATA_DIR>/ledger-state.json and reloaded at boot, but a corrupt state
// file is logged and ignored — the next crawl rebuilds it from scratch.

import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";

import { runCrawl } from "./crawler.mjs";
import { forProject, lookup, recurrences } from "./graph.mjs";
import { handleMcp } from "./mcp.mjs";
import { buildWorkProjection, getWorkItem, listWorkItems, summarizeWorkProjection } from "./work-projection.mjs";

const MAX_BODY = 2 * 1024 * 1024;
const STATE_FILE = "ledger-state.json";

function json(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": body.length, "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(body);
}

async function rawBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(new Error("request body too large"), { statusCode: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parseJson(raw) {
  try { return raw.length ? JSON.parse(raw.toString("utf8")) : {}; } catch { throw Object.assign(new Error("invalid JSON"), { statusCode: 400 }); }
}

function timingSafeText(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string" || !expected) return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function bearer(header) {
  const match = /^Bearer[ \t]+(.+)$/i.exec(String(header || "").trim());
  return match ? match[1].trim() : "";
}

export function degradeProjection(projection, sourceStatus) {
  const freshness = Object.fromEntries(Object.entries(sourceStatus || {}).sort(([a], [b]) => a.localeCompare(b)).map(([name, status]) => [name, {
    observedAt: status?.observedAt || null,
    available: status?.available !== false,
    stale: status?.stale === true,
    ...(status?.error ? { error: String(status.error) } : {}),
  }]));
  const sourceDrift = Object.entries(freshness).flatMap(([name, status]) => {
    if (!status.available) return [{ code: "source_unavailable", detail: `${name}: ${status.error || "unavailable"}` }];
    if (status.stale) return [{ code: "source_stale", detail: `${name}: stale` }];
    return [];
  });
  const items = (projection?.items || []).map((item) => {
    const drift = [...(item.derived?.drift || []).filter((entry) => !["source_unavailable", "source_stale"].includes(entry.code)), ...sourceDrift];
    const alreadyDegraded = item.derived?.phase === "drifted" && JSON.stringify(item.derived?.freshness || {}) === JSON.stringify(freshness) && JSON.stringify(item.derived?.drift || []) === JSON.stringify(drift);
    const projectionVersion = alreadyDegraded ? item.projectionVersion : crypto.createHash("sha256").update(JSON.stringify([item.projectionVersion, freshness])).digest("hex");
    return { ...item, projectionVersion, derived: { ...item.derived, phase: sourceDrift.length ? "drifted" : item.derived.phase, requiresAttention: sourceDrift.length > 0 || item.derived.requiresAttention, drift, freshness, eligibleActions: [] } };
  });
  return { ...projection, sourceStatus: freshness, items, version: crypto.createHash("sha256").update(JSON.stringify(items.map((item) => [item.key, item.projectionVersion]))).digest("hex") };
}

// Minimal, standalone registry loader (services do not import across dirs). It
// mirrors project-bots/project-registry-reconciler.mjs's schema validation.
export function loadProjectRegistry(filePath, { read = (p) => readFileSync(p, "utf8") } = {}) {
  let raw;
  try { raw = read(filePath); } catch (err) { throw new Error(`project registry: could not read ${filePath}: ${err.message}`); }
  let parsed;
  try { parsed = JSON.parse(raw); } catch (err) { throw new Error(`project registry: invalid JSON in ${filePath}: ${err.message}`); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("project registry: the root value must be an object.");
  if (parsed.schemaVersion !== 1) throw new Error(`project registry: unsupported schemaVersion ${JSON.stringify(parsed.schemaVersion)} (expected 1).`);
  const { projects } = parsed;
  if (!projects || typeof projects !== "object" || Array.isArray(projects) || Object.keys(projects).length === 0) throw new Error('project registry: "projects" must be a non-empty object.');
  return parsed;
}

function configuredCredentials(env) {
  const credentials = [];
  if (env.LEDGER_READ_TOKEN) credentials.push({ name: "read-api", token: env.LEDGER_READ_TOKEN, scopes: ["read"] });
  if (env.LEDGER_ADMIN_TOKEN) credentials.push({ name: "admin-api", token: env.LEDGER_ADMIN_TOKEN, scopes: ["read", "refresh"] });
  return credentials;
}

function credentialFor(req, credentials) {
  const token = bearer(req.headers.authorization);
  return credentials.find((item) => timingSafeText(token, item.token)) || null;
}

async function defaultReadTasksFile(tasksFile) {
  return JSON.parse(await readFile(tasksFile, "utf8"));
}

async function defaultReadJsonFile(filePath) {
  return JSON.parse(await readFile(filePath, "utf8"));
}

async function defaultReadOptionalJsonFile(filePath, fallback) {
  try {
    return await defaultReadJsonFile(filePath);
  } catch (error) {
    if (error?.code === "ENOENT") return fallback;
    throw error;
  }
}

async function defaultListFindingsArchive(archiveDir) {
  let names = [];
  try {
    names = await readdir(archiveDir);
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  const docs = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      docs.push(JSON.parse(await readFile(path.join(archiveDir, name), "utf8")));
    } catch {
      // A single unreadable archive file must not sink the crawl.
    }
  }
  return docs;
}

export async function createLedgerServer(overrides = {}) {
  const env = overrides.env || process.env;
  const log = overrides.log || ((...args) => console.log(...args));
  const dataDir = env.LEDGER_DATA_DIR || "/data";
  const tasksFile = env.LEDGER_TASKS_FILE || "/tasks-data/tasks.json";
  const findingsArchive = env.LEDGER_FINDINGS_ARCHIVE || "/automation-data/findings-archive";
  const claimsFile = env.LEDGER_CLAIMS_FILE || "/automation-data/work-loop-state.json";
  const forgeMappingsFile = env.LEDGER_FORGE_MAPPINGS_FILE || "/automation-data/project-state.json";
  const actionsFile = env.LEDGER_ACTIONS_FILE || "/tasks-data/work-actions.json";
  const registryPath = env.LEDGER_REGISTRY_PATH || fileURLToPath(new URL("../config/project-registry.json", import.meta.url));
  const interval = Math.max(60_000, Number(env.LEDGER_CRAWL_INTERVAL_MS || 900_000));
  const lookbackDays = Number(env.LEDGER_ISSUE_LOOKBACK_DAYS || 120);

  const registry = overrides.registry || loadProjectRegistry(registryPath);
  const credentials = overrides.credentials || configuredCredentials(env);
  const readTasksFile = overrides.readTasksFile || (() => defaultReadTasksFile(tasksFile));
  const listFindingsArchive = overrides.listFindingsArchive || (() => defaultListFindingsArchive(findingsArchive));
  const readClaimsFile = overrides.readClaimsFile || (() => defaultReadOptionalJsonFile(claimsFile, { claims: {} }));
  const readForgeMappingsFile = overrides.readForgeMappingsFile || (() => defaultReadJsonFile(forgeMappingsFile));
  const readActionReceiptsFile = overrides.readActionReceiptsFile || (() => defaultReadJsonFile(actionsFile));

  let octokit = overrides.octokit;
  if (!octokit) {
    const { Octokit } = await import("@octokit/rest");
    octokit = new Octokit({ auth: env.GITHUB_TOKEN || "" });
  }

  const emptyGraph = { nodes: [], edges: [] };
  const state = {
    graph: emptyGraph,
    projection: buildWorkProjection({ graph: emptyGraph, observedAt: null }),
    sourceStatus: {},
    sourceData: {},
    actionCounts: { requested: 0, applied: 0, failed: 0 },
    lastCrawlAt: null,
    lastCrawlDurationMs: null,
  };
  const stateFilePath = path.join(dataDir, STATE_FILE);

  // Load prior state; a corrupt file is disposable and rebuilt by the next crawl.
  try {
    const parsed = JSON.parse(await readFile(stateFilePath, "utf8"));
    if (parsed?.graph && Array.isArray(parsed.graph.nodes) && Array.isArray(parsed.graph.edges)) {
      state.graph = parsed.graph;
      state.lastCrawlAt = parsed.lastCrawlAt || null;
      state.sourceStatus = parsed.sourceStatus && typeof parsed.sourceStatus === "object" ? parsed.sourceStatus : {};
      state.sourceData = parsed.sourceData && typeof parsed.sourceData === "object" ? parsed.sourceData : {};
      state.actionCounts = parsed.actionCounts && typeof parsed.actionCounts === "object" ? parsed.actionCounts : state.actionCounts;
      state.projection = parsed.projection && Array.isArray(parsed.projection.items)
        ? parsed.projection
        : buildWorkProjection({ graph: parsed.graph, sourceStatus: state.sourceStatus, observedAt: state.lastCrawlAt });
      state.lastCrawlDurationMs = Number.isFinite(parsed.lastCrawlDurationMs) ? parsed.lastCrawlDurationMs : null;
    } else {
      log("[ledger] ignoring malformed ledger-state.json; a fresh crawl will rebuild it");
    }
  } catch (err) {
    if (err?.code !== "ENOENT") log(`[ledger] ignoring unreadable ledger-state.json (${err.message}); a fresh crawl will rebuild it`);
  }

  async function persistState() {
    await mkdir(dataDir, { recursive: true });
    const temporary = `${stateFilePath}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify({ graph: state.graph, projection: state.projection, sourceStatus: state.sourceStatus, sourceData: state.sourceData, actionCounts: state.actionCounts, lastCrawlAt: state.lastCrawlAt, lastCrawlDurationMs: state.lastCrawlDurationMs }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, stateFilePath);
  }

  let crawlInFlight = null;
  async function runCrawlNow(reason = "manual") {
    if (crawlInFlight) return crawlInFlight;
    crawlInFlight = (async () => {
      const startedAt = Date.now();
      try {
        const result = await runCrawl({ octokit, registry, readTasksFile, listFindingsArchive, readClaimsFile, readForgeMappingsFile, previousSources: state.sourceData, previousSourceStatus: state.sourceStatus, log, lookbackDays });
        const requiredSourceFailed = result.sourceStatus.github?.available === false || result.sourceStatus.steward?.available === false;
        const hasRetainableSlices = Array.isArray(state.sourceData?.issues) || Array.isArray(state.sourceData?.tasks);
        if (requiredSourceFailed && !hasRetainableSlices && state.projection.items.length) {
          state.projection = degradeProjection(state.projection, result.sourceStatus);
        } else {
          state.graph = result.graph;
          state.projection = result.projection;
          state.sourceData = result.sourceData;
        }
        state.sourceStatus = result.sourceStatus;
        try {
          const actionDocument = await readActionReceiptsFile();
          const counts = { requested: 0, applied: 0, failed: 0 };
          for (const receipt of Object.values(actionDocument?.receipts || {})) {
            if (Object.prototype.hasOwnProperty.call(counts, receipt?.status)) counts[receipt.status] += 1;
          }
          state.actionCounts = counts;
        } catch (error) {
          log(`[ledger] action receipt status unavailable: ${error.message}`);
        }
        state.lastCrawlAt = new Date().toISOString();
        state.lastCrawlDurationMs = Date.now() - startedAt;
        await persistState();
        log(`[ledger] crawl (${reason}) complete: ${state.graph.nodes.length} nodes, ${state.graph.edges.length} edges`);
      } catch (err) {
        log(`[ledger] crawl (${reason}) failed: ${err.message}`);
      } finally {
        crawlInFlight = null;
      }
    })();
    return crawlInFlight;
  }

  const api = {
    lookup: (id) => lookup(state.graph, id),
    project: (slug) => (Object.prototype.hasOwnProperty.call(registry.projects || {}, slug) ? (forProject(state.graph, slug) || { nodes: [], edges: [] }) : null),
    recurrences: (fingerprint) => recurrences(state.graph, fingerprint),
    workList: (filters) => listWorkItems(state.projection, filters),
    workGet: (ref) => getWorkItem(state.projection, ref),
    workStatus: () => ({
      ...summarizeWorkProjection(state.projection),
      lastCrawlAt: state.lastCrawlAt,
      lastCrawlDurationMs: state.lastCrawlDurationMs,
      rolloutModes: {
        workLoop: env.WORK_LOOP_MODE || "off",
        policyLane: env.POLICY_LANE_MODE || "observe",
        forgeProjection: env.FORGE_PROJECTION_MODE || "observe",
      },
      actions: state.actionCounts,
    }),
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://ledger.internal");
    const parts = url.pathname.split("/").filter(Boolean);
    try {
      if (req.method === "GET" && url.pathname === "/healthz") {
        json(res, 200, { ok: true, lastCrawlAt: state.lastCrawlAt, lastCrawlDurationMs: state.lastCrawlDurationMs, nodes: state.graph.nodes.length, edges: state.graph.edges.length, workItems: state.projection.items.length, requiresAttention: summarizeWorkProjection(state.projection).requiresAttention, sources: state.sourceStatus });
        return;
      }

      const credential = credentialFor(req, credentials);
      if (!credential) { json(res, 401, { error: "unauthorized" }); return; }

      if (req.method === "POST" && url.pathname === "/mcp") {
        const response = await handleMcp(api, parseJson(await rawBody(req)), credential);
        if (response === null) { res.writeHead(202, { "cache-control": "no-store" }); res.end(); } else json(res, 200, response);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/ledger/refresh") {
        if (!credential.scopes.includes("refresh")) { json(res, 403, { error: "refresh scope is required" }); return; }
        void runCrawlNow("api");
        json(res, 202, { started: true });
        return;
      }

      if (!credential.scopes.includes("read")) { json(res, 403, { error: "read scope is required" }); return; }

      if (req.method === "GET" && url.pathname === "/api/work/items") {
        const attentionValue = url.searchParams.get("attention");
        let attention;
        if (attentionValue !== null) {
          if (!['true', 'false'].includes(attentionValue)) throw Object.assign(new Error("attention must be true or false"), { statusCode: 400 });
          attention = attentionValue === "true";
        }
        const activeValue = url.searchParams.get("active");
        let active;
        if (activeValue !== null) {
          if (!['true', 'false'].includes(activeValue)) throw Object.assign(new Error("active must be true or false"), { statusCode: 400 });
          active = activeValue === "true";
        }
        json(res, 200, api.workList({
          project: url.searchParams.get("project") || undefined,
          phase: url.searchParams.get("phase") || undefined,
          attention,
          active,
          limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined,
          cursor: url.searchParams.get("cursor") || undefined,
        }));
        return;
      }

      if (req.method === "GET" && parts[0] === "api" && parts[1] === "work" && parts[2] === "items" && parts.length === 4) {
        const ref = decodeURIComponent(parts[3]);
        const result = api.workGet(ref);
        if (!result) { json(res, 404, { error: `work item ${ref} was not found` }); return; }
        json(res, 200, result);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/work/status") {
        json(res, 200, api.workStatus());
        return;
      }

      if (req.method === "GET" && parts[0] === "api" && parts[1] === "ledger" && parts[2] === "lookup" && parts.length === 4) {
        const id = decodeURIComponent(parts[3]);
        const result = api.lookup(id);
        if (!result) { json(res, 404, { error: `ledger id ${id} was not found` }); return; }
        json(res, 200, result);
        return;
      }

      if (req.method === "GET" && parts[0] === "api" && parts[1] === "ledger" && parts[2] === "project" && parts.length === 4) {
        const slug = decodeURIComponent(parts[3]);
        const result = api.project(slug);
        if (!result) { json(res, 404, { error: `project ${slug} is not in the registry` }); return; }
        json(res, 200, result);
        return;
      }

      if (req.method === "GET" && parts[0] === "api" && parts[1] === "ledger" && parts[2] === "recurrences" && parts.length === 4) {
        json(res, 200, api.recurrences(decodeURIComponent(parts[3])));
        return;
      }

      json(res, 404, { error: "not found" });
    } catch (error) {
      const status = Number(error?.statusCode || 500);
      if (status >= 500) console.error("ledger request failed", { path: url.pathname, error: error.message });
      json(res, status, { error: error.message || "internal server error" });
    }
  });

  let timer = null;
  if (String(env.LEDGER_CRAWL_ENABLED ?? "true").toLowerCase() === "true") {
    timer = setInterval(() => void runCrawlNow("scheduled"), interval);
    timer.unref?.();
    if (String(env.LEDGER_CRAWL_ON_STARTUP ?? "true").toLowerCase() === "true") void runCrawlNow("startup");
  }
  server.on("close", () => { if (timer) clearInterval(timer); });

  return { server, state, api, registry, runCrawlNow };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const read = process.env.LEDGER_READ_TOKEN || "";
  if (!read) throw new Error("LEDGER_READ_TOKEN is required");
  const { server } = await createLedgerServer();
  const port = Number(process.env.PORT || 8794);
  server.listen(port, "0.0.0.0", () => console.log(`Ledger listening on :${port}`));
  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Ledger received ${signal}; closing`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}
