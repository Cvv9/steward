import crypto from "node:crypto";

import { buildDerived, INDEX_VERSION, searchGeneration } from "./parser.mjs";
import { canonicalRepository, canonicalRepositoryScope } from "./catalog.mjs";
import { normalizeSnapshot, searchSnapshot, sourceFreshness } from "./sources.mjs";
import { repositoryChunks, resolveProjectScope, sourceChunks } from "./retrieval.mjs";

// Largest generation file a search/retrieve request may parse. Safe because scans are serialized and scoped:
// a synthetic 142 MB generation of buzz's shape peaks at ~420 MB RSS / ~310 MB heap (fits even a 320 MB heap).
export const MAX_QUERY_GENERATION_BYTES = Number(process.env.PROJECT_INTELLIGENCE_MAX_QUERY_GENERATION_BYTES) || 192 * 1024 * 1024;

// Bump when isolation evaluation or its scope/attribution rules change. This
// invalidates older boolean results without rebuilding parsed Git generations.
export const ISOLATION_EVALUATION_VERSION = 1;

export class IntelligenceService {
  constructor({ store, indexer, git, catalog = [], logger = console, statusReporter = null, requiredSources = [], maxQueryGenerationBytes = MAX_QUERY_GENERATION_BYTES }) {
    this.maxQueryGenerationBytes = maxQueryGenerationBytes;
    this.store = store;
    this.indexer = indexer;
    this.git = git;
    this.catalog = catalog;
    this.logger = logger;
    this.statusReporter = statusReporter;
    this.requiredSources = requiredSources;
    this.running = false;
    this.timer = null;
    this.reconciliation = null;
    this.queryChain = Promise.resolve();
  }

  // Generation-scanning queries run one at a time so two requests can never hold two large parsed indexes at once.
  withQuerySlot(task) {
    const run = this.queryChain.then(task, task);
    this.queryChain = run.catch(() => {});
    return run;
  }

  allowed(repo) { return this.catalog.some((entry) => entry.repo.toLowerCase() === canonicalRepository(repo, this.catalog).toLowerCase()); }

  async initialize() {
    await this.store.load();
    for (const entry of this.catalog) await this.store.setRepository(entry.repo, { projectId: entry.projectId, projectIds: entry.projectIds || [entry.projectId], projectName: entry.projectName, projectNames: entry.projectNames || [entry.projectName], label: entry.label, registered: true });
    this.startWorker();
  }

  startWorker() {
    if (this.running) return;
    this.running = true;
    void this.drain();
  }

  async drain() {
    while (this.running) {
      const event = await this.store.claim();
      if (!event) { this.timer = setTimeout(() => void this.drain(), 500); this.timer.unref?.(); return; }
      try {
        await this.indexer.indexRepository(event);
        await this.store.finishEvent(event.id, "completed");
      } catch (error) {
        this.logger.error?.("index event failed", { id: event.id, repo: event.repo, error: error.message });
        await this.store.finishEvent(event.id, "failed", { error: error.message });
        await this.publishStatus({ repo: event.repo, sha: event.sha, state: "failure", context: "project-intelligence/readiness", description: `Indexing failed: ${String(error.message).slice(0, 100)}` });
        continue;
      }
      await this.publishCommitEvaluation(event.repo, event.sha).catch((error) => {
        this.logger.error?.("commit evaluation failed", { repo: event.repo, sha: event.sha, error: error.message });
      });
    }
  }

  stop() { this.running = false; if (this.timer) clearTimeout(this.timer); }

  async publishStatus(status) {
    if (!this.statusReporter?.configured) return { skipped: true };
    try { return await this.statusReporter.publish(status); }
    catch (error) { this.logger.error?.("GitHub commit status failed", { repo: status.repo, sha: status.sha, context: status.context, error: error.message }); return { error: error.message }; }
  }

  async evaluateCommit(repo, sha, { checkIsolation = true } = {}) {
    if (!sha) return { skipped: true };
    if (!/^[a-f0-9]{40}$/i.test(String(sha))) throw Object.assign(new Error("commitSha must be a 40-character Git SHA"), { statusCode: 400 });
    repo = canonicalRepository(repo, this.catalog);
    const entry = this.catalog.find((item) => item.repo.toLowerCase() === String(repo).toLowerCase());
    if (!entry) throw Object.assign(new Error("repository is not registered"), { statusCode: 404 });
    repo = entry.repo;
    const state = this.store.repository(repo) || {};
    const required = this.requiredSources.map((sourceId) => this.listSources().find((source) => source.sourceId === sourceId) || { sourceId, fresh: false });
    const staleSources = required.filter((source) => !source.fresh).map((source) => source.sourceId);
    const projects = entry?.projectIds || [entry?.projectId].filter(Boolean);
    const isolationEvaluation = state.isolationEvaluation;
    const cachedIsolation = isolationEvaluation?.sha === sha && isolationEvaluation.indexVersion === INDEX_VERSION
      && isolationEvaluation.version === ISOLATION_EVALUATION_VERSION && typeof isolationEvaluation.isolationSafe === "boolean";
    let isolationSafe = cachedIsolation ? isolationEvaluation.isolationSafe : null;
    if (checkIsolation && isolationSafe === null) {
      isolationSafe = true;
      for (const project of projects) {
        const result = await this.retrieve(`${project} architecture deployment`, { projects: [project], repositories: [repo], sourceIds: ["*"], limit: 20 });
        const allowed = new Set(result.scope.projects.map((item) => item.id.toLowerCase()));
        if (result.scope.ambiguous || !allowed.size || result.results.some((item) => item.projectId && !allowed.has(String(item.projectId).toLowerCase()))) isolationSafe = false;
      }
    }
    if (isolationSafe === null) isolationSafe = false;
    const generation = await this.store.loadGeneration(repo, sha);
    const blockingDrift = (generation?.drift || []).filter((finding) => Number(finding.confidence) >= 0.8);
    const ready = state.indexedSha === sha && state.remoteSha === sha && state.indexVersion === INDEX_VERSION && !staleSources.length && isolationSafe;
    const evaluation = { repo, sha, ready, staleSources, isolationSafe, blockingDrift, evaluatedAt: new Date().toISOString() };
    await this.store.setRepository(repo, {
      lastEvaluationSha: sha,
      lastEvaluationIndexVersion: INDEX_VERSION,
      isolationEvaluation: checkIsolation || cachedIsolation
        ? { sha, indexVersion: INDEX_VERSION, version: ISOLATION_EVALUATION_VERSION, isolationSafe }
        : state.isolationEvaluation || null,
      lastEvaluationAt: evaluation.evaluatedAt,
      knowledgeReady: ready,
      documentationCurrent: blockingDrift.length === 0,
      isolationSafe,
      blockingDriftCount: blockingDrift.length,
    });
    return evaluation;
  }

  async publishCommitEvaluation(repo, sha, options = {}) {
    const evaluation = await this.evaluateCommit(repo, sha, options);
    if (evaluation.skipped) return evaluation;
    const { ready, staleSources, isolationSafe, blockingDrift } = evaluation;
    await this.publishStatus({ repo, sha, state: ready ? "success" : "failure", context: "project-intelligence/readiness", description: ready ? "Exact SHA indexed; sources fresh; project isolation passed" : `Not ready: ${staleSources.length ? `stale sources ${staleSources.slice(0, 3).join(",")}` : !isolationSafe ? "project isolation failed" : "SHA not current"}` });
    await this.publishStatus({ repo, sha, state: blockingDrift.length ? "failure" : "success", context: "project-intelligence/documentation", description: blockingDrift.length ? `${blockingDrift.length} high-confidence documentation drift finding(s)` : "No high-confidence documentation drift detected" });
    return evaluation;
  }

  freshness(repo) {
    const identity = canonicalRepository(repo, this.catalog);
    if (!this.allowed(identity)) throw Object.assign(new Error("repository is not registered"), { statusCode: 404 });
    const state = this.store.repository(identity) || {};
    return { repo: identity, ...state, fresh: Boolean(state.indexedSha && state.remoteSha === state.indexedSha && state.status === "current" && state.indexVersion === INDEX_VERSION) };
  }

  async acceptGithubEvent({ deliveryId, eventName, payload }) {
    const repo = canonicalRepository(payload?.repository?.full_name, this.catalog);
    if (!repo || !this.allowed(repo)) throw Object.assign(new Error("repository is not registered"), { statusCode: 403 });
    if (eventName === "ping") return { pong: true };
    if (eventName !== "push") return { ignored: true, event: eventName };
    const defaultBranch = String(payload.repository?.default_branch || "");
    const ref = String(payload.ref || "");
    if (!defaultBranch || ref !== `refs/heads/${defaultBranch}`) return { ignored: true, reason: "non-default branch", ref };
    if (payload.deleted) return { ignored: true, reason: "default branch deleted" };
    const after = String(payload.after || "");
    const before = String(payload.before || "");
    const id = String(deliveryId || crypto.createHash("sha256").update(`${repo}:${after}`).digest("hex"));
    const queued = await this.store.enqueue(id, { repo, sha: after, beforeSha: before, defaultBranch, forced: payload.forced === true, reason: "github-push", eventName });
    await this.store.setRepository(repo, { remoteSha: after, defaultBranch, status: this.store.repository(repo)?.indexedSha === after ? "current" : "stale", lastDeliveryId: id, lastPushAt: new Date().toISOString() });
    if (!queued.duplicate) {
      await this.publishStatus({ repo, sha: after, state: "pending", context: "project-intelligence/readiness", description: "Indexing exact commit and checking required knowledge sources" });
      await this.publishStatus({ repo, sha: after, state: "pending", context: "project-intelligence/documentation", description: "Checking documentation drift against changed code" });
    }
    this.startWorker();
    if (!this.timer) void this.drain();
    return { accepted: true, duplicate: queued.duplicate, deliveryId: id, repo, sha: after };
  }

  async ensureFresh({ repo, sha = "", defaultBranch = "", forced = false, reason = "ensure-fresh" }) {
    const identity = canonicalRepository(repo, this.catalog);
    if (!this.allowed(identity)) throw Object.assign(new Error("repository is not registered"), { statusCode: 403 });
    return this.indexer.indexRepository({ repo: identity, sha, defaultBranch, forced, reason });
  }

  async reconcile() {
    if (this.reconciliation) return this.reconciliation;
    this.reconciliation = this.performReconciliation();
    try { return await this.reconciliation; } finally { this.reconciliation = null; }
  }

  async performReconciliation() {
    const results = [];
    for (const entry of this.catalog) {
      try {
        const state = this.store.repository(entry.repo) || {};
        await this.store.setRepository(entry.repo, { status: state.indexedSha ? state.status : "fetching", lastReconcileStartedAt: new Date().toISOString() });
        const head = await this.git.defaultHead(entry.repo, state.defaultBranch || "");
        await this.store.setRepository(entry.repo, { remoteSha: head.sha, defaultBranch: head.branch, lastReconciledAt: new Date().toISOString(), status: state.indexedSha === head.sha ? "current" : "stale", error: "" });
        if (state.indexedSha !== head.sha || state.indexVersion !== INDEX_VERSION) results.push(await this.ensureFresh({ repo: entry.repo, sha: head.sha, defaultBranch: head.branch, reason: state.indexVersion !== INDEX_VERSION ? "index-version-upgrade" : "reconciliation" }));
        else results.push({ repo: entry.repo, sha: head.sha, fresh: true, reused: true });
        await this.publishCommitEvaluation(entry.repo, head.sha).catch((error) => {
          this.logger.error?.("reconciliation commit evaluation failed", { repo: entry.repo, sha: head.sha, error: error.message });
        });
      } catch (error) {
        await this.store.setRepository(entry.repo, { status: "failed", error: String(error.message).slice(0, 2_000), lastReconciledAt: new Date().toISOString() });
        results.push({ repo: entry.repo, error: error.message, fresh: false });
      }
    }
    return { checkedAt: new Date().toISOString(), results };
  }

  async drift(repo, sha = "") {
    const identity = canonicalRepository(repo, this.catalog);
    if (!this.allowed(identity)) throw Object.assign(new Error("repository is not registered"), { statusCode: 403 });
    const state = this.store.repository(identity);
    const generation = await this.store.loadGeneration(identity, sha || state?.indexedSha);
    if (!generation) throw Object.assign(new Error("requested generation is unavailable"), { statusCode: 404 });
    const freshness = this.freshness(identity);
    freshness.fresh = freshness.fresh && generation.sha === state?.indexedSha && generation.indexVersion === INDEX_VERSION;
    return { repo: identity, sha: generation.sha, generation: generation.generation, freshness, findings: generation.drift || [] };
  }

  async impact(repo, sha, change, limit = 30) {
    repo = canonicalRepository(repo, this.catalog);
    const found = await this.indexer.search({ repo, sha, query: change, limit });
    const state = this.store.repository(found.repo);
    const generation = await this.store.loadGeneration(found.repo, found.sha);
    const files = new Set(found.results.map((item) => item.file).filter(Boolean));
    const imports = (generation.edges || []).filter((edge) => files.has(edge.from) || files.has(edge.to) || [...files].some((file) => String(edge.to).includes(file)));
    const documents = (generation.drift || []).filter((item) => files.has(item.target) || files.has(item.document));
    return { ...found, imports, documents, freshness: { indexedSha: state?.indexedSha, remoteSha: state?.remoteSha, fresh: state?.indexedSha === state?.remoteSha } };
  }

  portfolioSearch(query, options = {}) { return this.withQuerySlot(() => this.portfolioSearchUnlocked(query, options)); }

  async portfolioSearchUnlocked(query, { repositories = ["*"], limit = 30, includeContent = false } = {}) {
    repositories = canonicalRepositoryScope(repositories, this.catalog);
    const allowed = (repo) => repositories.includes("*") || repositories.some((item) => item.toLowerCase() === repo.toLowerCase());
    const results = [];
    for (const entry of this.catalog.filter((item) => allowed(item.repo))) {
      const state = this.store.repository(entry.repo);
      if (!state?.indexedSha) continue;
      try {
        const maxBytes = this.maxQueryGenerationBytes;
        const found = includeContent
          ? await this.indexer.context({ repo: entry.repo, sha: state.indexedSha, query, limit: Math.min(limit, 20), maxBytes })
          : await this.indexer.search({ repo: entry.repo, sha: state.indexedSha, query, limit: Math.min(limit, 20), maxBytes });
        results.push(...found.results.map((item) => ({ ...item, repo: entry.repo, sha: found.sha, generation: found.generation, projectId: entry.projectId })));
      } catch { /* One unavailable repository must not erase healthy portfolio results. */ }
    }
    return { query, results: results.sort((a, b) => b.score - a.score).slice(0, Math.min(Number(limit) || 30, 100)) };
  }

  async crossProjectDependencies({ repositories = ["*"] } = {}) {
    repositories = canonicalRepositoryScope(repositories, this.catalog);
    const allowed = (repo) => repositories.includes("*") || repositories.some((item) => item.toLowerCase() === repo.toLowerCase());
    const indexed = [];
    for (const entry of this.catalog.filter((item) => allowed(item.repo))) {
      const state = this.store.repository(entry.repo);
      const generation = await this.store.loadGeneration(entry.repo, state?.indexedSha);
      if (!generation) continue;
      const packages = Object.values(generation.files || {}).map((file) => file.manifest?.name).filter(Boolean);
      indexed.push({ entry, generation, packages });
    }
    const owners = new Map(indexed.flatMap((item) => item.packages.map((name) => [name, item.entry.repo])));
    const edges = [];
    for (const item of indexed) {
      for (const edge of item.generation.edges || []) {
        if (edge.type !== "depends-on-package" || !owners.has(edge.to) || owners.get(edge.to) === item.entry.repo) continue;
        edges.push({ fromRepository: item.entry.repo, toRepository: owners.get(edge.to), package: edge.to, source: { path: edge.from, sha: item.generation.sha }, confidence: 1 });
      }
    }
    return { generatedAt: new Date().toISOString(), repositories: indexed.length, edges };
  }

  async ingestSource(sourceId, payload, producer = "api") {
    const snapshot = normalizeSnapshot(sourceId, { ...payload, producer: payload?.producer || producer });
    const state = await this.store.publishSource(snapshot);
    return { ...sourceFreshness(state), checksum: snapshot.checksum };
  }

  listSources() {
    return Object.values(this.store.state.sources || {}).map((state) => sourceFreshness(state)).sort((a, b) => a.sourceId.localeCompare(b.sourceId));
  }

  sourceFreshness(sourceId) {
    const state = this.store.source(sourceId);
    if (!state) throw Object.assign(new Error("knowledge source is not registered"), { statusCode: 404 });
    return sourceFreshness(state);
  }

  async searchSources(query, { sourceIds = ["*"], limit = 30 } = {}) {
    const visible = (id) => sourceIds.includes("*") || sourceIds.includes(id);
    const results = [];
    const freshness = [];
    for (const state of this.listSources().filter((item) => visible(item.sourceId))) {
      freshness.push(state);
      const snapshot = await this.store.loadSourceSnapshot(state.sourceId, state.snapshotId);
      if (snapshot) results.push(...searchSnapshot(snapshot, query, { limit: Math.min(Number(limit) || 30, 100) }));
    }
    return { query, freshness, results: results.sort((a, b) => b.score - a.score).slice(0, Math.min(Number(limit) || 30, 100)) };
  }

  async searchAll(query, options = {}) {
    const [repositories, sources] = await Promise.all([
      this.portfolioSearch(query, { repositories: options.repositories || ["*"], limit: options.limit || 30, includeContent: options.includeContent === true }),
      this.searchSources(query, { sourceIds: options.sourceIds || ["*"], limit: options.limit || 30 }),
    ]);
    const results = [...repositories.results, ...sources.results].sort((a, b) => b.score - a.score).slice(0, Math.min(Number(options.limit) || 30, 100));
    return { query, results, sourceFreshness: sources.freshness };
  }

  retrieve(query, options = {}) { return this.withQuerySlot(() => this.retrieveUnlocked(query, options)); }

  async retrieveUnlocked(query, options = {}) {
    const limit = Math.min(Math.max(Number(options.limit) || 30, 1), 100);
    let scope = resolveProjectScope(query, this.catalog, options.projects || []);
    options = {...options, repositories: canonicalRepositoryScope(options.repositories || ["*"], this.catalog)};
    const requestedRepositories = options.repositories;
    if (scope.ambiguous && !requestedRepositories.includes("*")) {
      const repositorySet = new Set(requestedRepositories.map((repo) => String(repo).toLowerCase()));
      const canonicalProjects = [...new Set(this.catalog
        .filter((entry) => repositorySet.has(entry.repo.toLowerCase()))
        .flatMap((entry) => entry.projectIds || [entry.projectId])
        .filter(Boolean))];
      if (canonicalProjects.length) scope = resolveProjectScope(query, this.catalog, canonicalProjects);
    }
    if (scope.ambiguous) return { query, scope: { ambiguous: true, projects: [] }, results: [], sourceFreshness: [] };
    const allowedRepo = (repo) => (options.repositories || ["*"]).includes("*") || (options.repositories || []).some((item) => item.toLowerCase() === repo.toLowerCase());
    const visibleSource = (id) => (options.sourceIds || ["*"]).includes("*") || (options.sourceIds || []).includes(id);
    // A hard project scope must narrow the repositories BEFORE any index is read; previously every allowed
    // repository's generation was parsed and then discarded by repositoryChunks.
    const inScope = (repo) => !scope.projects.length || scope.projects.some((project) => project.repositories.some((item) => item.toLowerCase() === repo.toLowerCase()));
    const results = [];
    const skippedRepositories = [];
    for (const entry of this.catalog.filter((item) => allowedRepo(item.repo) && inScope(item.repo))) {
      const state = this.store.repository(entry.repo);
      let generation;
      try { generation = await this.store.loadGeneration(entry.repo, state?.indexedSha, { maxBytes: this.maxQueryGenerationBytes }); } catch (error) {
        if (error.code !== "GENERATION_TOO_LARGE") throw error;
        skippedRepositories.push({ repo: entry.repo, reason: "index-too-large" });
        continue;
      }
      // Keep only the best `limit` chunks per repository so intermediate rows stay bounded.
      if (generation) results.push(...repositoryChunks(generation, entry, query, scope).sort((a, b) => b.score - a.score || String(a.chunkId).localeCompare(String(b.chunkId))).slice(0, limit));
    }
    const freshness = [];
    for (const state of this.listSources().filter((item) => visibleSource(item.sourceId))) {
      freshness.push(state);
      const snapshot = await this.store.loadSourceSnapshot(state.sourceId, state.snapshotId);
      if (snapshot) results.push(...sourceChunks(snapshot, query, scope));
    }
    return {
      query,
      retrieval: { mode: "scoped-chunk-lexical-v1", hardProjectScope: scope.projects.length > 0 },
      scope: { explicit: scope.explicit, ambiguous: false, projects: scope.projects.map(({ id, name }) => ({ id, name })) },
      results: results.sort((a, b) => b.score - a.score || String(a.chunkId).localeCompare(String(b.chunkId))).slice(0, limit),
      sourceFreshness: freshness,
      ...(skippedRepositories.length ? { skippedRepositories } : {}),
    };
  }

  async architecture({ environment = "", project = "", repositories = ["*"], sourceIds = ["*"], limit = 200 } = {}) {
    const visible = (id) => sourceIds.includes("*") || sourceIds.includes(id);
    repositories = canonicalRepositoryScope(repositories, this.catalog);
    const repositoryVisible = (repo) => repositories.includes("*") || repositories.some((item) => item.toLowerCase() === repo.toLowerCase());
    const freshness = this.listSources().filter((source) => visible(source.sourceId) && (!environment || source.environment === environment || source.environment === "all"));
    const nodes = [];
    const edges = [];
    const projectMap = new Map();
    for (const entry of this.catalog.filter((item) => repositoryVisible(item.repo))) {
      const ids = entry.projectIds || [entry.projectId];
      const names = entry.projectNames || [entry.projectName];
      ids.forEach((projectId, index) => {
        if (!projectId || (project && !`${projectId} ${names[index] || ""}`.toLowerCase().includes(project.toLowerCase()))) return;
        if (!projectMap.has(projectId)) {
          const node = { id: `project:${projectId}`, type: "project", name: names[index] || projectId, attributes: { projectId } };
          projectMap.set(projectId, node); nodes.push(node);
        }
        const repositoryId = `repository:${entry.repo}`;
        if (!nodes.some((node) => node.id === repositoryId)) nodes.push({ id: repositoryId, type: "repository", name: entry.repo, attributes: { projectId, label: entry.label || "" } });
        edges.push({ type: "owns-repository", from: `project:${projectId}`, to: repositoryId, confidence: 1 });
      });
    }
    const cloudByName = new Map();
    const factRows = [];
    for (const source of freshness) {
      const snapshot = await this.store.loadSourceSnapshot(source.sourceId, source.snapshotId);
      for (const fact of snapshot?.facts || []) {
        const node = { id: `source:${source.sourceId}:${fact.id}`, type: fact.type, name: fact.name, attributes: fact.attributes, provenance: { sourceId: source.sourceId, snapshotId: source.snapshotId, capturedAt: source.capturedAt, expiresAt: source.expiresAt, sourceRef: fact.sourceRef } };
        nodes.push(node); factRows.push({ source, fact, node });
        if (fact.type === "aws-lightsail-instance" || fact.type === "azure-resource") cloudByName.set(String(fact.name).toLowerCase(), node.id);
        for (const relationship of fact.relationships || []) edges.push({ type: relationship.type, from: node.id, to: relationship.target, confidence: 1, provenance: node.provenance });
      }
    }
    const normalized = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
    for (const { source, fact, node } of factRows) {
      if (fact.type === "github-repository") {
        const entries = this.catalog.filter((entry) => entry.repo.toLowerCase() === fact.name.toLowerCase());
        for (const entry of entries) for (const projectId of entry.projectIds || [entry.projectId]) edges.push({ type: "implemented-by", from: `project:${projectId}`, to: node.id, confidence: 1 });
      }
      if (fact.type === "knowledge-book") {
        for (const projectNode of projectMap.values()) if (normalized(projectNode.name) === normalized(fact.name)) edges.push({ type: "documented-by", from: projectNode.id, to: node.id, confidence: 1 });
      }
      if (fact.type === "curated-system-map") {
        const claimedProject = normalized(fact.attributes?.projectId || fact.name);
        for (const projectNode of projectMap.values()) {
          const projectId = normalized(projectNode.attributes?.projectId);
          const projectName = normalized(projectNode.name);
          if (claimedProject && (claimedProject === projectId || claimedProject === projectName || projectName.includes(claimedProject) || claimedProject.includes(projectName))) {
            edges.push({ type: "explained-by", from: projectNode.id, to: node.id, confidence: 0.9, provenance: node.provenance });
          }
        }
      }
      if (fact.type === "runtime-node") {
        const cloudName = [...cloudByName.keys()].find((name) => String(source.sourceUrl || "").toLowerCase().includes(name));
        if (cloudName) edges.push({ type: "runs-on-cloud-resource", from: node.id, to: cloudByName.get(cloudName), confidence: 1 });
      }
      if (fact.type === "runtime-container") {
        const serviceName = normalized(fact.attributes?.composeService || fact.name);
        for (const projectNode of projectMap.values()) if (serviceName && (serviceName.includes(normalized(projectNode.name)) || normalized(projectNode.name).includes(serviceName))) edges.push({ type: "deployed-as", from: projectNode.id, to: node.id, confidence: 0.8 });
      }
    }
    const boundedNodes = nodes.slice(0, Math.min(Math.max(Number(limit) || 200, 1), 500));
    const kept = new Set(boundedNodes.map((node) => node.id));
    return { generatedAt: new Date().toISOString(), environment: environment || "all", project: project || "all", freshness, nodes: boundedNodes, edges: edges.filter((edge) => kept.has(edge.from) && kept.has(edge.to)).slice(0, 1_000) };
  }

  async portfolioDrift({ repositories = ["*"], limit = 500 } = {}) {
    repositories = canonicalRepositoryScope(repositories, this.catalog);
    const visible = (repo) => repositories.includes("*") || repositories.some((item) => item.toLowerCase() === repo.toLowerCase());
    const rows = [];
    for (const entry of this.catalog.filter((item) => visible(item.repo))) {
      const state = this.store.repository(entry.repo);
      if (!state?.indexedSha) continue;
      try {
        const result = await this.drift(entry.repo, state.indexedSha);
        rows.push(...result.findings.map((finding) => ({
          ...finding,
          repository: entry.repo,
          projectId: entry.projectId,
          commitSha: result.sha,
          generation: result.generation,
          fresh: result.freshness.fresh,
        })));
      } catch { /* One unavailable generation must not erase other drift findings. */ }
    }
    return { generatedAt: new Date().toISOString(), findings: rows.slice(0, Math.min(Math.max(Number(limit) || 500, 1), 1_000)) };
  }
}
