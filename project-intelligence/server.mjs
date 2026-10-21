import http from "node:http";
import path from "node:path";

import { loadCatalogs, canonicalRepository, repositoryAccess, repositoryIntersection, validateProjectFilter, validateRepositoryFilter } from "./catalog.mjs";
import { BookStackConnector, ConnectorScheduler, DeploymentCatalogConnector, GithubOperationsConnector, IncidentHubConnector } from "./connectors.mjs";
import { GitMirrorManager } from "./git.mjs";
import { ProjectIndexer } from "./indexer.mjs";
import { handleMcp } from "./mcp.mjs";
import { bearer, normalizeRepo, timingSafeText, verifyGithubSignature } from "./security.mjs";
import { IntelligenceService } from "./service.mjs";
import { IntelligenceStore } from "./store.mjs";
import { INDEX_VERSION } from "./parser.mjs";
import { GithubStatusReporter } from "./github-status.mjs";

const MAX_BODY = 2 * 1024 * 1024;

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

function configuredCredentials(env) {
  const credentials = [];
  if (env.PROJECT_INTELLIGENCE_READ_TOKEN) credentials.push({ name: "read-api", token: env.PROJECT_INTELLIGENCE_READ_TOKEN, scopes: ["read"], repositories: ["*"], sources: ["*"] });
  if (env.PROJECT_INTELLIGENCE_ADMIN_TOKEN) credentials.push({ name: "admin-api", token: env.PROJECT_INTELLIGENCE_ADMIN_TOKEN, scopes: ["read", "index"], repositories: ["*"], sources: ["*"] });
  if (env.PROJECT_INTELLIGENCE_INGEST_TOKEN) credentials.push({ name: "source-ingest", token: env.PROJECT_INTELLIGENCE_INGEST_TOKEN, scopes: ["ingest"], repositories: [], sources: String(env.PROJECT_INTELLIGENCE_INGEST_SOURCES || "").split(",").map((item) => item.trim()).filter(Boolean) });
  if (env.PROJECT_INTELLIGENCE_TOKENS_JSON) {
    const parsed = JSON.parse(env.PROJECT_INTELLIGENCE_TOKENS_JSON);
    for (const item of parsed) if (item?.token && Array.isArray(item.scopes)) credentials.push({ name: String(item.name || "configured"), token: String(item.token), scopes: item.scopes, repositories: Array.isArray(item.repositories) ? item.repositories.map((repo) => repo === "*" ? "*" : normalizeRepo(repo)).filter(Boolean) : ["*"], sources: Array.isArray(item.sources) ? item.sources : ["*"] });
  }
  return credentials;
}

function credentialFor(req, credentials) {
  const token = bearer(req.headers.authorization);
  return credentials.find((item) => timingSafeText(token, item.token)) || null;
}

function canAccess(credential, repository, catalog) {
  return repositoryAccess(credential, repository, catalog);
}

function canAccessSource(credential, sourceId) {
  return credential.sources.includes("*") || credential.sources.includes(sourceId);
}

function intersectRequested(requested, allowed, catalog) {
  if (catalog) return repositoryIntersection(requested, allowed, catalog);
  const asked = Array.isArray(requested) ? requested.map(String).filter(Boolean) : [];
  if (!asked.length) return allowed;
  if (allowed.includes("*")) return asked;
  const visible = new Set(allowed.map((item) => item.toLowerCase()));
  return asked.filter((item) => visible.has(item.toLowerCase()));
}

function requireArrayFilter(value, name) {
  if (value !== undefined && value !== null && !Array.isArray(value)) throw Object.assign(new Error(`${name} must be an array`), { statusCode: 400 });
}

function sourceIdFromPath(apiPath) {
  const encoded = apiPath.slice("/v1/sources/".length);
  if (!encoded || encoded.includes("/") || /%2f|%5c/i.test(encoded)) throw Object.assign(new Error("invalid source identifier"), { statusCode: 400 });
  let sourceId;
  try { sourceId = decodeURIComponent(encoded); } catch { throw Object.assign(new Error("invalid source identifier"), { statusCode: 400 }); }
  if (!/^[a-z0-9][a-z0-9._-]{0,119}$/.test(sourceId)) throw Object.assign(new Error("invalid source identifier"), { statusCode: 400 });
  return sourceId;
}

export async function createIntelligenceServer(overrides = {}) {
  const env = overrides.env || process.env;
  const dataDir = env.PROJECT_INTELLIGENCE_DATA_DIR || "/data";
  const requiredSources = String(env.PROJECT_INTELLIGENCE_REQUIRED_SOURCES || "").split(",").map((item) => item.trim()).filter(Boolean);
  const catalog = overrides.catalog || await loadCatalogs([
    env.PROJECT_REGISTRY_PATH || "/workspace/projects/projects.json",
    env.PROJECT_INTELLIGENCE_CATALOG_PATH || "/app/catalog.seed.json",
  ], { aliasAuthority: env.PROJECT_INTELLIGENCE_CATALOG_PATH || "/app/catalog.seed.json" });
  if (!catalog.length) throw new Error("No project repositories are registered for intelligence indexing");
  const store = overrides.store || new IntelligenceStore(dataDir, { retainGenerations: Number(env.PROJECT_INTELLIGENCE_RETAIN_GENERATIONS || 10) });
  const git = overrides.git || new GitMirrorManager({ root: path.join(dataDir, "mirrors"), token: env.GITHUB_TOKEN || "" });
  const indexer = overrides.indexer || new ProjectIndexer({ store, git, taskRoot: env.STEWARD_WORKTREE_ROOT || "/workspace/projects/task-worktrees" });
  const statusReporter = overrides.statusReporter || new GithubStatusReporter({ enabled: env.PROJECT_INTELLIGENCE_COMMIT_STATUSES === "true", token: env.GITHUB_TOKEN || "", targetUrl: env.PROJECT_INTELLIGENCE_STATUS_TARGET_URL || "" });
  const service = overrides.service || new IntelligenceService({ store, indexer, git, catalog, statusReporter, requiredSources });
  await service.initialize();
  const credentials = overrides.credentials || configuredCredentials(env);
  const webhookSecret = env.PROJECT_INTELLIGENCE_WEBHOOK_SECRET || "";
  const scheduler = overrides.scheduler || new ConnectorScheduler({ store });
  const integrations = {
    bookstack: Boolean(env.BOOKSTACK_URL && env.BOOKSTACK_TOKEN_ID && env.BOOKSTACK_TOKEN_SECRET),
    "incident-hub": Boolean(env.INCIDENT_HUB_API_URL && env.INCIDENT_HUB_API_TOKEN),
    "aws-cloud": Boolean(env.PROJECT_INTELLIGENCE_CLOUD_PROVIDER === "aws"),
    "azure-cloud": Boolean(env.PROJECT_INTELLIGENCE_CLOUD_PROVIDER === "azure"),
    "gcp-cloud": Boolean(env.PROJECT_INTELLIGENCE_CLOUD_PROVIDER === "gcp"),
  };
  for (const [name, enabled] of Object.entries(integrations)) if (!enabled) console.info(`${name}: not configured (disabled)`);
  if (env.BOOKSTACK_URL && env.BOOKSTACK_TOKEN_ID && env.BOOKSTACK_TOKEN_SECRET) scheduler.add("bookstack", new BookStackConnector({ service, baseUrl: env.BOOKSTACK_URL, tokenId: env.BOOKSTACK_TOKEN_ID, tokenSecret: env.BOOKSTACK_TOKEN_SECRET }), Number(env.BOOKSTACK_SYNC_INTERVAL_MS || 10800000));
  if (env.GITHUB_TOKEN) scheduler.add("github-operations", new GithubOperationsConnector({ service, token: env.GITHUB_TOKEN, catalog }), Number(env.GITHUB_OPERATIONS_SYNC_INTERVAL_MS || 3600000));
  if (env.PROJECT_INTELLIGENCE_DEPLOYMENT_CATALOG_PATH) scheduler.add("deployment-catalog", new DeploymentCatalogConnector({ service, file: env.PROJECT_INTELLIGENCE_DEPLOYMENT_CATALOG_PATH }), Number(env.DEPLOYMENT_CATALOG_SYNC_INTERVAL_MS || 21600000));
  if (env.INCIDENT_HUB_API_URL && env.INCIDENT_HUB_API_TOKEN) scheduler.add("incident-hub", new IncidentHubConnector({ service, baseUrl: env.INCIDENT_HUB_API_URL, token: env.INCIDENT_HUB_API_TOKEN }), Number(env.INCIDENT_HUB_SYNC_INTERVAL_MS || 60000));
  if (String(env.PROJECT_INTELLIGENCE_CONNECTORS_ENABLED || "true").toLowerCase() === "true") scheduler.start({ runOnStartup: String(env.PROJECT_INTELLIGENCE_CONNECTORS_ON_STARTUP || "true").toLowerCase() === "true" });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://project-intelligence.internal");
    const publicPath = url.pathname.replace(/^\/integrations\/project-intelligence(?=\/(?:health|ready|v1)(?:\/|$))/, "");
    const apiPath = publicPath;
    try {
      if (req.method === "GET" && publicPath === "/health") { json(res, 200, { status: "ok", integrations, repositories: catalog.length, queued: store.state.queue.length, running: Object.values(store.state.events).filter((event) => event.status === "running").length }); return; }
      if (req.method === "GET" && publicPath === "/ready") {
        const unavailable = catalog.filter((entry) => { const state = store.repository(entry.repo); return !state?.indexedSha || state.status !== "current" || state.remoteSha !== state.indexedSha || state.indexVersion !== INDEX_VERSION; });
        const unavailableSources = requiredSources.filter((sourceId) => !service.listSources().find((source) => source.sourceId === sourceId && source.fresh));
        const degraded = unavailable.length > 0 || unavailableSources.length > 0;
        json(res, degraded ? 503 : 200, { status: degraded ? "syncing-or-degraded" : "ready", unavailableCount: unavailable.length, failedCount: unavailable.filter((entry) => store.repository(entry.repo)?.status === "failed").length, requiredSourceCount: requiredSources.length, unavailableSourceCount: unavailableSources.length }); return;
      }

      if (req.method === "POST" && url.pathname === "/integrations/project-intelligence/github") {
        const raw = await rawBody(req);
        if (!verifyGithubSignature(raw, req.headers["x-hub-signature-256"], webhookSecret)) { json(res, 401, { error: "invalid webhook signature" }); return; }
        const result = await service.acceptGithubEvent({ deliveryId: req.headers["x-github-delivery"], eventName: req.headers["x-github-event"], payload: parseJson(raw) });
        json(res, result.ignored ? 202 : 202, result);
        return;
      }

      const credential = credentialFor(req, credentials);
      if (!credential) { json(res, 401, { error: "unauthorized" }); return; }
      if (req.method === "POST" && url.pathname === "/integrations/project-intelligence/mcp") {
        const response = await handleMcp(service, parseJson(await rawBody(req)), credential);
        if (response === null) { res.writeHead(202, { "cache-control": "no-store" }); res.end(); } else json(res, 200, response);
        return;
      }
      if (req.method === "POST" && apiPath.startsWith("/v1/sources/") && apiPath.endsWith("/snapshots")) {
        if (!credential.scopes.includes("ingest")) { json(res, 403, { error: "ingest scope is required" }); return; }
        const sourceId = decodeURIComponent(apiPath.slice("/v1/sources/".length, -"/snapshots".length));
        if (!canAccessSource(credential, sourceId)) { json(res, 403, { error: "credential cannot publish this knowledge source" }); return; }
        json(res, 202, await service.ingestSource(sourceId, parseJson(await rawBody(req)), `api:${credential.name}`));
        return;
      }
      if (!credential.scopes.includes("read")) { json(res, 403, { error: "read scope is required" }); return; }
      if (req.method === "GET" && apiPath === "/v1/sources") { json(res, 200, service.listSources().filter((source) => canAccessSource(credential, source.sourceId))); return; }
      if (req.method === "GET" && apiPath.startsWith("/v1/sources/")) {
        const sourceId = sourceIdFromPath(apiPath);
        if (!canAccessSource(credential, sourceId)) { json(res, 403, { error: "knowledge source is not visible to this credential" }); return; }
        json(res, 200, service.sourceFreshness(sourceId)); return;
      }
      if (req.method === "GET" && apiPath === "/v1/repositories") { json(res, 200, catalog.filter((entry) => canAccess(credential, entry.repo, catalog)).map((entry) => ({ ...entry, freshness: service.freshness(entry.repo) }))); return; }
      if (req.method === "POST" && apiPath === "/v1/search-all") {
        const body = parseJson(await rawBody(req));
        if (typeof body.query !== "string" || body.query.trim().length < 2 || body.query.length > 4_000) { json(res, 400, { error: "query must contain 2 to 4000 characters" }); return; }
        let repositories = validateRepositoryFilter(body.repositories, credential, catalog);
        const projects = validateProjectFilter(body.projects, credential, catalog).map((item) => item.toLowerCase());
        requireArrayFilter(body.sourceIds, "sourceIds");
        if (projects.length) {
          const projectRepos = new Set(catalog.filter((entry) => projects.some((project) => (entry.projectIds || [entry.projectId]).some((id) => String(id).toLowerCase() === project) || (entry.projectNames || [entry.projectName]).some((name) => String(name).toLowerCase() === project))).map((entry) => entry.repo.toLowerCase()));
          repositories = repositories.includes("*")
            ? catalog.filter((entry) => projectRepos.has(entry.repo.toLowerCase()) && canAccess(credential, entry.repo, catalog)).map((entry) => entry.repo)
            : repositories.filter((repo) => projectRepos.has(repo.toLowerCase()));
        }
        const sourceIds = intersectRequested(body.sourceIds, credential.sources || []);
        const result = await service.searchAll(body.query.trim(), { repositories, sourceIds, limit: body.limit, includeContent: body.includeContent === true });
        const sourceMap = new Map(result.sourceFreshness.map((source) => [source.sourceId, source]));
        result.requiredSources = requiredSources.map((sourceId) => sourceMap.get(sourceId) || { sourceId, status: "missing", fresh: false });
        result.requiredSourcesFresh = result.requiredSources.every((source) => source.fresh);
        json(res, 200, result); return;
      }
      if (req.method === "POST" && apiPath === "/v1/retrieve") {
        const body = parseJson(await rawBody(req));
        if (typeof body.query !== "string" || body.query.trim().length < 2 || body.query.length > 4_000) { json(res, 400, { error: "query must contain 2 to 4000 characters" }); return; }
        const projects = validateProjectFilter(body.projects, credential, catalog);
        const repositories = validateRepositoryFilter(body.repositories, credential, catalog);
        requireArrayFilter(body.sourceIds, "sourceIds");
        const result = await service.retrieve(body.query.trim(), {
          projects,
          repositories,
          sourceIds: intersectRequested(body.sourceIds, credential.sources || []),
          limit: body.limit,
        });
        const sourceMap = new Map(result.sourceFreshness.map((source) => [source.sourceId, source]));
        result.requiredSources = requiredSources.map((sourceId) => sourceMap.get(sourceId) || { sourceId, status: "missing", fresh: false });
        result.requiredSourcesFresh = result.requiredSources.every((source) => source.fresh);
        json(res, 200, result); return;
      }
      if (req.method === "POST" && apiPath === "/v1/architecture") {
        const body = parseJson(await rawBody(req));
        json(res, 200, await service.architecture({
          environment: String(body.environment || "").slice(0, 120),
          project: String(body.project || "").slice(0, 160),
          repositories: intersectRequested(body.repositories, credential.repositories || [], catalog),
          sourceIds: intersectRequested(body.sourceIds, credential.sources || []),
          limit: Math.min(Math.max(Number(body.nodeLimit || body.limit) || 200, 1), 500),
        })); return;
      }
      if (req.method === "POST" && apiPath === "/v1/drift") {
        const body = parseJson(await rawBody(req));
        json(res, 200, await service.portfolioDrift({ repositories: intersectRequested(body.repositories, credential.repositories || [], catalog), limit: body.limit })); return;
      }
      if (req.method === "POST" && apiPath === "/v1/verify-commit") {
        const body = parseJson(await rawBody(req));
        if (!canAccess(credential, body.repository, catalog)) { json(res, 403, { error: "repository is not visible to this credential" }); return; }
        const evaluation = await service.evaluateCommit(canonicalRepository(body.repository, catalog), body.commitSha);
        json(res, evaluation.ready ? 200 : 409, evaluation); return;
      }
      if (req.method === "POST" && apiPath === "/v1/context") { const body = parseJson(await rawBody(req)); if (!canAccess(credential, body.repository, catalog)) { json(res, 403, { error: "repository is not visible to this credential" }); return; } json(res, 200, await indexer.context({ repo: canonicalRepository(body.repository, catalog), sha: body.commitSha, query: body.query, limit: body.limit })); return; }
      if (req.method === "POST" && apiPath === "/v1/ensure-fresh") { if (!credential.scopes.includes("index")) { json(res, 403, { error: "index scope is required" }); return; } const body = parseJson(await rawBody(req)); if (!canAccess(credential, body.repository, catalog)) { json(res, 403, { error: "repository is not visible to this credential" }); return; } json(res, 200, await service.ensureFresh({ repo: canonicalRepository(body.repository, catalog), sha: body.commitSha, defaultBranch: body.defaultBranch, forced: body.force, reason: body.reason || `api:${credential.name}` })); return; }
      if (req.method === "POST" && apiPath === "/v1/workspace-index") { if (!credential.scopes.includes("index")) { json(res, 403, { error: "index scope is required" }); return; } const body = parseJson(await rawBody(req)); if (!canAccess(credential, body.repository, catalog)) { json(res, 403, { error: "repository is not visible to this credential" }); return; } json(res, 200, await indexer.indexWorkspace({ repo: canonicalRepository(body.repository, catalog), baseSha: body.baseSha, workspacePath: body.workspacePath })); return; }
      if (req.method === "POST" && apiPath === "/v1/reconcile") { if (!credential.scopes.includes("index")) { json(res, 403, { error: "index scope is required" }); return; } json(res, 200, await service.reconcile()); return; }
      json(res, 404, { error: "not found" });
    } catch (error) {
      const status = Number(error?.statusCode || 500);
      if (status >= 500) console.error("project intelligence request failed", { path: url.pathname, error: error.message });
      json(res, status, { error: error.message || "internal server error" });
    }
  });
  server.on("close", () => scheduler.stop());
  return { server, service, store, indexer, scheduler };
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const read = process.env.PROJECT_INTELLIGENCE_READ_TOKEN || "";
  const admin = process.env.PROJECT_INTELLIGENCE_ADMIN_TOKEN || "";
  const webhook = process.env.PROJECT_INTELLIGENCE_WEBHOOK_SECRET || "";
  const ingest = process.env.PROJECT_INTELLIGENCE_INGEST_TOKEN || "";
  const configured = configuredCredentials(process.env);
  if (!read || !admin || !webhook) throw new Error("PROJECT_INTELLIGENCE_READ_TOKEN, PROJECT_INTELLIGENCE_ADMIN_TOKEN, and PROJECT_INTELLIGENCE_WEBHOOK_SECRET are required");
  if (!configured.some((item) => item.scopes.includes("ingest") && item.sources.length)) throw new Error("At least one source-scoped ingest credential is required");
  const configuredTokens = configured.map((item) => item.token);
  if (new Set(configuredTokens).size !== configuredTokens.length || (ingest && (ingest === read || ingest === admin))) throw new Error("Project intelligence credentials must differ");
  const { server, service } = await createIntelligenceServer();
  const interval = Math.max(60_000, Number(process.env.PROJECT_INTELLIGENCE_RECONCILE_INTERVAL_MS || 900_000));
  setInterval(() => void service.reconcile().catch((error) => console.error("reconciliation failed", { error: error.message })), interval).unref();
  if (String(process.env.PROJECT_INTELLIGENCE_RECONCILE_ON_STARTUP || "true").toLowerCase() === "true") void service.reconcile().catch((error) => console.error("startup reconciliation failed", { error: error.message }));
  server.listen(Number(process.env.PORT || 8793), "0.0.0.0", () => console.log(`Project intelligence listening on :${process.env.PORT || 8793}`));
  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Project intelligence received ${signal}; closing`);
    service.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}
