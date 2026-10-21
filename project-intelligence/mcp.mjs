import {canonicalRepository, repositoryAccess, validateProjectFilter, validateRepositoryFilter} from "./catalog.mjs";

function text(value, isError = false) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], ...(isError ? { isError: true } : {}) };
}

const tools = [
  { name: "knowledge_list_projects", description: "List the projects and repositories visible to this credential, with exact-SHA freshness. Paginate with limit/cursor and follow next_cursor until null.", inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 100 }, cursor: { type: "string" } }, additionalProperties: false } },
  { name: "knowledge_get_freshness", description: "Get commit-addressed index freshness and coverage for a repository.", inputSchema: { type: "object", properties: { repository: { type: "string" } }, required: ["repository"], additionalProperties: false } },
  { name: "knowledge_search", description: "Search code symbols, files, and documents at an exact indexed commit.", inputSchema: { type: "object", properties: { repository: { type: "string" }, commit_sha: { type: "string" }, query: { type: "string", minLength: 2 }, limit: { type: "integer", minimum: 1, maximum: 100 } }, required: ["repository", "query"], additionalProperties: false } },
  { name: "knowledge_get_task_context", description: "Return bounded, source-backed project context for a task at an exact commit SHA.", inputSchema: { type: "object", properties: { repository: { type: "string" }, commit_sha: { type: "string" }, task: { type: "string", minLength: 2 }, limit: { type: "integer", minimum: 1, maximum: 30 } }, required: ["repository", "commit_sha", "task"], additionalProperties: false } },
  { name: "knowledge_list_documentation_drift", description: "List deterministic documentation drift findings for an exact repository generation.", inputSchema: { type: "object", properties: { repository: { type: "string" }, commit_sha: { type: "string" } }, required: ["repository"], additionalProperties: false } },
  { name: "knowledge_get_change_impact", description: "Find symbols, files, imports, and documentation related to a proposed change.", inputSchema: { type: "object", properties: { repository: { type: "string" }, commit_sha: { type: "string" }, change: { type: "string", minLength: 2 }, limit: { type: "integer", minimum: 1, maximum: 50 } }, required: ["repository", "change"], additionalProperties: false } },
  { name: "knowledge_search_portfolio", description: "Search all projects visible to this credential and return exact-SHA source results.", inputSchema: { type: "object", properties: { query: { type: "string", minLength: 2 }, limit: { type: "integer", minimum: 1, maximum: 100 } }, required: ["query"], additionalProperties: false } },
  { name: "knowledge_find_cross_project_dependencies", description: "Find declared package dependencies between indexed Acme repositories.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "knowledge_list_sources", description: "List live documentation, cloud, runtime, and operational knowledge sources with independent freshness and provenance.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "knowledge_get_source_freshness", description: "Get freshness, checksum, capture time, expiry, and coverage for one non-Git knowledge source.", inputSchema: { type: "object", properties: { source_id: { type: "string" } }, required: ["source_id"], additionalProperties: false } },
  { name: "knowledge_search_all", description: "Search repository knowledge and all visible live/document sources with provenance and freshness.", inputSchema: { type: "object", properties: { query: { type: "string", minLength: 2 }, limit: { type: "integer", minimum: 1, maximum: 100 } }, required: ["query"], additionalProperties: false } },
  { name: "knowledge_retrieve", description: "Retrieve provenance-backed document chunks and operational facts with automatic or explicit hard project scoping. Prefer this tool for answering factual questions.", inputSchema: { type: "object", properties: { query: { type: "string", minLength: 2 }, projects: { type: "array", items: { type: "string" }, maxItems: 20 }, repositories: { type: "array", items: { type: "string" }, maxItems: 100 }, source_ids: { type: "array", items: { type: "string" }, maxItems: 100 }, limit: { type: "integer", minimum: 1, maximum: 100 } }, required: ["query"], additionalProperties: false } },
  { name: "knowledge_get_architecture", description: "Return source-backed deployment and architecture facts across environments and projects.", inputSchema: { type: "object", properties: { environment: { type: "string" }, project: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 500 } }, additionalProperties: false } },
  { name: "knowledge_ingest_source", description: "Publish a validated source snapshot. Requires ingest scope and rejects sensitive fields.", inputSchema: { type: "object", properties: { source_id: { type: "string" }, snapshot: { type: "object" } }, required: ["source_id", "snapshot"], additionalProperties: false } },
  { name: "knowledge_request_reindex", description: "Request or synchronously ensure an exact repository commit is indexed. Requires index scope.", inputSchema: { type: "object", properties: { repository: { type: "string" }, commit_sha: { type: "string" }, default_branch: { type: "string" }, force: { type: "boolean" }, reason: { type: "string" } }, required: ["repository"], additionalProperties: false } },
];

function canAccess(credential, repo, catalog) {
  return repositoryAccess(credential, repo, catalog);
}

function requireRepo(credential, repo, catalog) {
  if (!canAccess(credential, repo, catalog)) throw Object.assign(new Error("repository is not visible to this credential"), { statusCode: 403 });
}

function requireSource(credential, sourceId) {
  const allowed = credential.sources || [];
  if (!allowed.includes("*") && !allowed.includes(sourceId)) throw Object.assign(new Error("credential cannot publish this knowledge source"), { statusCode: 403 });
}

function publicRepositories(service, credential) {
  return service.catalog.filter((entry) => canAccess(credential, entry.repo, service.catalog)).map((entry) => {
    const freshness = { ...(service.store.repository(entry.repo) || {}) };
    if (freshness.error) freshness.error = "repository refresh failed; see operator logs";
    return { ...entry, freshness };
  });
}

export async function handleMcp(service, payload, credential) {
  const id = payload?.id ?? null;
  if (payload?.method === "initialize") return { jsonrpc: "2.0", id, result: { protocolVersion: payload?.params?.protocolVersion || "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "steward-project-intelligence", version: "0.1.0" } } };
  if (payload?.method === "notifications/initialized") return null;
  if (payload?.method === "ping") return { jsonrpc: "2.0", id, result: {} };
  if (payload?.method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: tools.filter((tool) => {
    if (tool.name === "knowledge_request_reindex") return credential.scopes.includes("index");
    if (tool.name === "knowledge_ingest_source") return credential.scopes.includes("ingest");
    return credential.scopes.includes("read");
  }) } };
  if (payload?.method !== "tools/call") return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
  const name = payload?.params?.name;
  const args = {...(payload?.params?.arguments || {})};
  if (args.repository !== undefined) args.repository = canonicalRepository(args.repository, service.catalog);
  try {
    if (args.repositories !== undefined && args.repositories !== null && !Array.isArray(args.repositories)) throw Object.assign(new Error('Repository filter must be an array'), {statusCode:400});
    if (name !== "knowledge_request_reindex" && name !== "knowledge_ingest_source" && !credential.scopes.includes("read")) throw Object.assign(new Error("read scope is required"), { statusCode: 403 });
    let result;
    if (name === "knowledge_list_projects") {
      const limit = args.limit === undefined ? 25 : args.limit;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw Object.assign(new Error("limit must be an integer between 1 and 100"), { statusCode: 400 });
      const projects = publicRepositories(service, credential);
      let offset = 0;
      if (args.cursor !== undefined) {
        try {
          if (typeof args.cursor !== "string" || !/^[A-Za-z0-9_-]+$/.test(args.cursor)) throw new Error();
          const decoded = Buffer.from(args.cursor, "base64url");
          if (decoded.toString("base64url") !== args.cursor) throw new Error();
          offset = JSON.parse(decoded.toString("utf8")).o;
          if (!Number.isSafeInteger(offset) || offset < 0 || offset > projects.length) throw new Error();
        } catch {
          throw Object.assign(new Error("invalid cursor"), { statusCode: 400 });
        }
      }
      const end = offset + limit;
      result = { projects: projects.slice(offset, end), total: projects.length, next_cursor: end < projects.length ? Buffer.from(JSON.stringify({ o: end })).toString("base64url") : null };
    }
    else if (name === "knowledge_get_freshness") { requireRepo(credential, args.repository, service.catalog); result = service.freshness(args.repository); }
    else if (name === "knowledge_search") { requireRepo(credential, args.repository, service.catalog); result = await service.indexer.search({ repo: args.repository, sha: args.commit_sha, query: args.query, limit: args.limit }); }
    else if (name === "knowledge_get_task_context") { requireRepo(credential, args.repository, service.catalog); result = await service.indexer.context({ repo: args.repository, sha: args.commit_sha, query: args.task, limit: args.limit }); }
    else if (name === "knowledge_list_documentation_drift") { requireRepo(credential, args.repository, service.catalog); result = await service.drift(args.repository, args.commit_sha); }
    else if (name === "knowledge_get_change_impact") { requireRepo(credential, args.repository, service.catalog); result = await service.impact(args.repository, args.commit_sha, args.change, args.limit); }
    else if (name === "knowledge_search_portfolio") result = await service.portfolioSearch(args.query, { repositories: credential.repositories, limit: args.limit });
    else if (name === "knowledge_find_cross_project_dependencies") result = await service.crossProjectDependencies({ repositories: credential.repositories });
    else if (name === "knowledge_list_sources") result = service.listSources().filter((source) => (credential.sources || ["*"]).includes("*") || (credential.sources || []).includes(source.sourceId));
    else if (name === "knowledge_get_source_freshness") {
      if (!(credential.sources || ["*"]).includes("*") && !(credential.sources || []).includes(args.source_id)) throw Object.assign(new Error("knowledge source is not visible to this credential"), { statusCode: 403 });
      result = service.sourceFreshness(args.source_id);
    }
    else if (name === "knowledge_search_all") result = await service.searchAll(args.query, { repositories: credential.repositories, sourceIds: credential.sources || ["*"], limit: args.limit });
    else if (name === "knowledge_retrieve") {
      if (args.projects !== undefined && args.projects !== null && !Array.isArray(args.projects)) throw Object.assign(new Error("projects must be an array"), { statusCode: 400 });
      const requestedRepos = validateRepositoryFilter(args.repositories, credential, service.catalog);
      const requestedProjects = validateProjectFilter(args.projects, credential, service.catalog);
      const allowedSources = credential.sources || ["*"];
      const requestedSources = Array.isArray(args.source_ids) && args.source_ids.length ? args.source_ids : allowedSources;
      for (const sourceId of requestedSources) if (!allowedSources.includes("*") && !allowedSources.includes(sourceId)) throw Object.assign(new Error("knowledge source is not visible to this credential"), { statusCode: 403 });
      result = await service.retrieve(args.query, { projects: requestedProjects, repositories: requestedRepos, sourceIds: requestedSources, limit: args.limit });
    }
    else if (name === "knowledge_get_architecture") result = await service.architecture({ environment: args.environment, project: args.project, repositories: credential.repositories || [], sourceIds: credential.sources || ["*"], limit: args.limit });
    else if (name === "knowledge_ingest_source") {
      if (!credential.scopes.includes("ingest")) throw Object.assign(new Error("ingest scope is required"), { statusCode: 403 });
      requireSource(credential, args.source_id);
      result = await service.ingestSource(args.source_id, args.snapshot, `mcp:${credential.name}`);
    }
    else if (name === "knowledge_request_reindex") {
      if (!credential.scopes.includes("index")) throw Object.assign(new Error("index scope is required"), { statusCode: 403 });
      requireRepo(credential, args.repository, service.catalog);
      result = await service.ensureFresh({ repo: args.repository, sha: args.commit_sha, defaultBranch: args.default_branch, forced: args.force, reason: args.reason || `mcp:${credential.name}` });
    } else throw Object.assign(new Error(`unknown tool ${name}`), { statusCode: 404 });
    return { jsonrpc: "2.0", id, result: text(result) };
  } catch (error) {
    return { jsonrpc: "2.0", id, result: text({ error: error.message }, true) };
  }
}
