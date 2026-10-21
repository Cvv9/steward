import crypto from "node:crypto";

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

function contextHash(value) {
  return crypto.createHash("sha256").update(stableJson(value)).digest("hex");
}

function compactEvidence(item, contentLimit = 1_500) {
  const output = { ...item };
  if (typeof output.content === "string") output.content = output.content.slice(0, contentLimit);
  if (output.document) output.document = { ...output.document, content: String(output.document.content || "").slice(0, contentLimit) };
  if (output.fact?.attributes) output.fact = { ...output.fact, attributes: Object.fromEntries(Object.entries(output.fact.attributes).slice(0, 50).map(([key, value]) => [key, typeof value === "string" ? value.slice(0, 500) : value])) };
  return output;
}

async function responseError(response) {
  const text = await response.text().catch(() => "");
  try { return JSON.parse(text).error || text; } catch { return text; }
}

export class ProjectIntelligenceClient {
  constructor({ baseUrl = "", token = "", mode = "enforce", timeoutMs = 180_000, maxContextBytes = 32_000, fetchImpl = fetch } = {}) {
    this.baseUrl = String(baseUrl).replace(/\/$/, "");
    this.token = token;
    this.mode = ["off", "observe", "enforce"].includes(mode) ? mode : "enforce";
    this.timeoutMs = Number(timeoutMs) || 180_000;
    this.maxContextBytes = Math.max(4_096, Math.min(Number(maxContextBytes) || 32_000, 128_000));
    this.fetch = fetchImpl;
    if (this.mode === "enforce" && (!this.baseUrl || !this.token)) throw new Error("Project intelligence URL and token are required in enforce mode");
  }

  async request(route, body) {
    const response = await this.fetch(`${this.baseUrl}${route}`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) throw new Error(`Project intelligence ${route} failed (${response.status}): ${await responseError(response)}`.replaceAll(this.token, "[REDACTED]"));
    const raw = await response.text();
    if (Buffer.byteLength(raw) > this.maxContextBytes * 4) throw new Error("Project intelligence response exceeded the safety limit");
    return JSON.parse(raw);
  }

  async prepare(task, workspace) {
    if (this.mode === "off") return { status: "disabled", repositories: [], context: [], contextId: "", contextSha256: "" };
    const repositories = [];
    const context = [];
    try {
      for (const repository of workspace?.repositories || []) {
        const fresh = await this.request("/v1/ensure-fresh", {
          repository: repository.repo,
          commitSha: repository.baseSha,
          defaultBranch: String(repository.remoteRef || "").replace(/^origin\//, ""),
          reason: `steward-task:${task.id}`,
        });
        if (!fresh.fresh || fresh.indexedSha !== repository.baseSha) throw new Error(`knowledge SHA mismatch for ${repository.repo}: expected ${repository.baseSha}, received ${fresh.indexedSha || "none"}`);
        const relevant = await this.request("/v1/context", {
          repository: repository.repo,
          commitSha: repository.baseSha,
          query: task.instruction,
          limit: 12,
        });
        if (relevant.sha !== repository.baseSha) throw new Error(`context SHA mismatch for ${repository.repo}`);
        repositories.push({ projectId: repository.projectId || "", repo: repository.repo, commitSha: repository.baseSha, generation: fresh.generation, indexedAt: fresh.indexedAt || null, counts: fresh.counts || {} });
        context.push({ repo: repository.repo, commitSha: repository.baseSha, generation: fresh.generation, results: relevant.results || [] });
      }
      const projectIds = [...new Set((workspace?.repositories || []).flatMap((repository) => repository.projectId ? [repository.projectId] : []))];
      const repositoryIds = [...new Set((workspace?.repositories || []).map((repository) => repository.repo).filter(Boolean))];
      const external = await this.request("/v1/retrieve", { query: task.instruction, projects: projectIds, repositories: repositoryIds, limit: 20 });
      if (this.mode === "enforce" && external.requiredSourcesFresh === false) {
        const unavailable = (external.requiredSources || []).filter((source) => !source.fresh).map((source) => source.sourceId).join(", ");
        throw new Error(`required project knowledge sources are stale or missing: ${unavailable}`);
      }
      const sourceAttestations = (external.requiredSources || external.sourceFreshness || []).map((source) => ({ sourceId: source.sourceId, snapshotId: source.snapshotId || "", checksum: source.checksum || "", capturedAt: source.capturedAt || null, expiresAt: source.expiresAt || null, fresh: source.fresh === true }));
      context.push({ source: "company-knowledge", results: external.results || [], sourceAttestations });
      let bounded = context;
      let encoded = JSON.stringify(bounded);
      if (Buffer.byteLength(encoded) > this.maxContextBytes) {
        bounded = context.map((entry) => ({ ...entry, results: entry.results.map((item) => compactEvidence(item)).slice(0, 8) }));
        encoded = JSON.stringify(bounded);
      }
      if (Buffer.byteLength(encoded) > this.maxContextBytes) bounded = context.map((entry) => ({ ...entry, results: entry.results.slice(0, 5).map((item) => compactEvidence(item, 0)) }));
      if (Buffer.byteLength(JSON.stringify(bounded)) > this.maxContextBytes) throw new Error("bounded project knowledge context still exceeds the safety limit");
      const contextSha256 = contextHash({ taskId: task.id, repositories, sourceAttestations, context: bounded });
      return { status: "current", contextId: `ctx-${contextSha256.slice(0, 20)}`, contextSha256, generatedAt: new Date().toISOString(), repositories, sources: sourceAttestations, context: bounded };
    } catch (error) {
      if (this.mode === "enforce") throw error;
      return { status: "unavailable", error: String(error.message).slice(0, 2_000), generatedAt: new Date().toISOString(), repositories, context: [], contextId: "", contextSha256: "" };
    }
  }

  async verify(task) {
    if (this.mode === "off" || task.knowledge?.status !== "current") return { fresh: this.mode !== "enforce", repositories: [] };
    const checks = [];
    const projectIds = [...new Set((task.workspace?.repositories || []).flatMap((repository) => repository.projectId ? [repository.projectId] : []))];
    const repositoryIds = [...new Set((task.workspace?.repositories || []).map((repository) => repository.repo).filter(Boolean))];
    const external = await this.request("/v1/retrieve", { query: task.instruction, projects: projectIds, repositories: repositoryIds, limit: 1 });
    const currentSources = new Map((external.requiredSources || external.sourceFreshness || []).map((source) => [source.sourceId, source]));
    const sourceChecks = (task.knowledge.sources || []).map((attested) => {
      const current = currentSources.get(attested.sourceId);
      const snapshotId = current?.snapshotId || "";
      return {
        sourceId: attested.sourceId,
        originalSnapshotId: attested.snapshotId,
        snapshotId,
        advanced: Boolean(snapshotId && attested.snapshotId && snapshotId !== attested.snapshotId),
        fresh: current?.fresh === true,
      };
    });
    for (const repository of task.workspace?.repositories || []) {
      const fresh = await this.request("/v1/ensure-fresh", { repository: repository.repo, commitSha: repository.baseSha, defaultBranch: String(repository.remoteRef || "").replace(/^origin\//, ""), reason: `steward-approval:${task.id}` });
      const attested = task.knowledge.repositories.find((item) => item.repo === repository.repo);
      const overlay = await this.request("/v1/workspace-index", { repository: repository.repo, baseSha: repository.baseSha, workspacePath: repository.path });
      const changed = new Set(overlay.changedPaths || []);
      const blockingDrift = (overlay.drift || []).filter((finding) => (
        finding.confidence >= 0.8
        && (finding.kind === "changed-code-needs-doc-review" || changed.has(finding.document))
      ));
      checks.push({ repo: repository.repo, baseSha: repository.baseSha, indexedSha: fresh.indexedSha, generation: fresh.generation, originalGeneration: attested?.generation, fresh: fresh.indexedSha === repository.baseSha && fresh.generation === attested?.generation, documentationCurrent: blockingDrift.length === 0, overlay: { indexedAt: overlay.indexedAt, changedPaths: overlay.changedPaths || [], counts: overlay.counts, drift: overlay.drift || [], blockingDrift } });
    }
    return { fresh: checks.every((item) => item.fresh) && sourceChecks.every((item) => item.fresh), documentationCurrent: checks.every((item) => item.documentationCurrent), repositories: checks, sources: sourceChecks, checkedAt: new Date().toISOString() };
  }
}
