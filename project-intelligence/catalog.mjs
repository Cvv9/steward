import { readFile } from "node:fs/promises";

import { normalizeRepo } from "./security.mjs";
import { resolveProjectScope } from "./retrieval.mjs";

export function canonicalRepository(value, catalog = []) {
  const repo = normalizeRepo(value);
  if (!repo) return "";
  const key = repo.toLowerCase();
  const entry = catalog.find(row => row.repo.toLowerCase() === key || (row.repoAliases || []).some(alias => alias.toLowerCase() === key));
  return entry?.repo || repo;
}

export function canonicalRepositoryScope(values, catalog = []) {
  return [...new Set((values || []).map(value => value === "*" ? "*" : canonicalRepository(value, catalog)).filter(Boolean))];
}

export function repositoryAccess(credential, value, catalog = []) {
  const repo = canonicalRepository(value, catalog);
  const allowed = canonicalRepositoryScope(credential.repositories || [], catalog);
  return Boolean(repo) && (allowed.includes("*") || allowed.some(item => item.toLowerCase() === repo.toLowerCase()));
}

export function repositoryIntersection(requested, allowed, catalog = []) {
  const permitted = canonicalRepositoryScope(allowed, catalog);
  if (requested === undefined || requested === null) return permitted;
  if (!Array.isArray(requested)) throw Object.assign(new Error('Repository filter must be an array'), {statusCode:400});
  if (!requested.length) return permitted;
  const asked = canonicalRepositoryScope(requested, catalog);
  if (permitted.includes("*")) return asked;
  const visible = new Set(permitted.map(item => item.toLowerCase()));
  return asked.filter(item => visible.has(item.toLowerCase()));
}

function filterError(status, message) {
  return Object.assign(new Error(message), { statusCode: status });
}

// Strict request filter for repositories. Unlike repositoryIntersection, entries are never silently
// dropped: a supplied filter must be well-formed, registered, and visible to the credential.
export function validateRepositoryFilter(requested, credential, catalog = []) {
  const permitted = canonicalRepositoryScope(credential.repositories || [], catalog);
  if (requested === undefined || requested === null) return permitted;
  if (!Array.isArray(requested)) throw filterError(400, "repositories must be an array");
  if (!requested.length) return permitted;
  if (requested.length > 100) throw filterError(400, "repositories accepts at most 100 entries");
  const result = [];
  for (const value of requested) {
    if (typeof value !== "string" || value.length > 200 || !normalizeRepo(value)) throw filterError(400, "repositories entries must be owner/repo identifiers");
    const repo = canonicalRepository(value, catalog);
    const registered = catalog.some((row) => row.repo.toLowerCase() === repo.toLowerCase());
    if (!registered || !repositoryAccess(credential, repo, catalog)) throw filterError(403, "repository is not visible to this credential");
    if (!result.includes(repo)) result.push(repo);
  }
  return result;
}

const PROJECT_FILTER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,119}$/;

// Strict request filter for projects: every entry must be a well-formed id or name of a registered
// project with at least one repository visible to the credential.
export function validateProjectFilter(requested, credential, catalog = []) {
  if (requested === undefined || requested === null) return [];
  if (!Array.isArray(requested)) throw filterError(400, "projects must be an array");
  if (!requested.length) return [];
  if (requested.length > 20) throw filterError(400, "projects accepts at most 20 entries");
  const result = [];
  for (const value of requested) {
    if (typeof value !== "string" || !PROJECT_FILTER_PATTERN.test(value.trim())) throw filterError(400, "projects entries must be project ids or names");
    const scope = resolveProjectScope("", catalog, [value.trim()]);
    if (scope.ambiguous || scope.projects.length !== 1) throw filterError(404, "project not found");
    const key = scope.projects[0].id.toLowerCase();
    const visible = catalog.some((entry) => repositoryAccess(credential, entry.repo, catalog)
      && (entry.projectIds || [entry.projectId]).some((item) => String(item || "").toLowerCase() === key));
    if (!visible) throw filterError(404, "project not found");
    result.push(value.trim());
  }
  return result;
}

function mergeEntries(entries) {
  const repositories = new Map();
  for (const entry of entries) {
    const key = entry.repo.toLowerCase();
    const existing = repositories.get(key);
    if (!existing) {
      repositories.set(key, { ...entry, projectIds: [...(entry.projectIds || [entry.projectId])], projectNames: [...(entry.projectNames || [entry.projectName])], repoAliases: [...(entry.repoAliases || [])] });
      continue;
    }
    existing.projectIds = [...new Set([...existing.projectIds, ...(entry.projectIds || [entry.projectId])])];
    existing.projectNames = [...new Set([...existing.projectNames, ...(entry.projectNames || [entry.projectName])])];
    existing.repoAliases = [...new Set([...existing.repoAliases, ...(entry.repoAliases || [])])];
    existing.sourceDocuments = [...new Set([...(existing.sourceDocuments || []), ...(entry.sourceDocuments || [])])];
  }
  return [...repositories.values()];
}

async function readCatalog(file) {
  const parsed = JSON.parse(await readFile(file, "utf8"));
  const projects = Array.isArray(parsed) ? parsed : Array.isArray(parsed.projects) ? parsed.projects : Object.entries(parsed.projects || {}).map(([id, project]) => ({ id, ...project }));
  const repositories = [];
  for (const project of projects) {
    const sources = project.repos && typeof project.repos === "object" && !Array.isArray(project.repos)
      ? Object.entries(project.repos).map(([label, repo]) => ({ label, repo }))
      : (project.repositories || project.repos || []).map((repo, index) => ({ label: `repository-${index + 1}`, repo }));
    for (const source of sources) {
      const repo = normalizeRepo(source.repo);
      if (!repo) continue;
      repositories.push({
        projectId: String(project.id || project.key || project.name || repo).trim(),
        projectName: String(project.name || project.id || project.key || repo).trim(),
        label: source.label,
        repo,
        sourceDocuments: Array.isArray(project.source_documents) ? project.source_documents : [],
      });
    }
  }
  const aliases = Array.isArray(parsed) ? [] : parsed.repository_aliases || [];
  if (!Array.isArray(aliases)) throw new Error('Repository aliases must be an array');
  return { repositories, aliases };
}

export async function loadCatalog(file) { return loadCatalogs([file]); }

export async function loadCatalogs(files, { aliasAuthority } = {}) {
  const sources = files.filter(Boolean);
  const authority = aliasAuthority ?? sources.at(-1);
  const combined = [];
  const definitions = [];
  for (const file of sources) {
    try {
      const result = await readCatalog(file);
      if (result.aliases.length && String(file) !== String(authority)) throw new Error('Repository alias definitions require the reviewed authority catalog');
      combined.push(...result.repositories); definitions.push(...result.aliases);
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  const aliases = new Map();
  const canonicalDefinitions = new Map();
  for (const definition of definitions) {
    const alias = normalizeRepo(definition.alias), canonical = normalizeRepo(definition.canonical);
    const keys = definition.project_keys;
    if (!alias || !canonical || alias.toLowerCase() === canonical.toLowerCase()
        || !Number.isSafeInteger(definition.repository_id) || definition.repository_id < 1
        || !Array.isArray(keys) || !keys.length || keys.some(key => typeof key !== 'string' || !key.trim())) {
      throw new Error('Invalid repository alias definition');
    }
    const normalized = {alias, canonical, repositoryId:definition.repository_id, keys:[...new Set(keys.map(key => key.trim().toLowerCase()))].sort()};
    const previous = aliases.get(alias.toLowerCase());
    if (previous && JSON.stringify(previous) !== JSON.stringify(normalized)) throw new Error('Conflicting repository alias definition');
    const canonicalDefinition = canonicalDefinitions.get(canonical.toLowerCase());
    if (canonicalDefinition && (canonicalDefinition.repositoryId !== normalized.repositoryId || JSON.stringify(canonicalDefinition.keys) !== JSON.stringify(normalized.keys))) throw new Error('Conflicting canonical alias identity or ownership');
    canonicalDefinitions.set(canonical.toLowerCase(), normalized);
    aliases.set(alias.toLowerCase(), normalized);
  }
  for (const alias of aliases.values()) {
    if (aliases.has(alias.canonical.toLowerCase())) throw new Error('Chained repository alias definition');
    const owners = combined.filter(row => row.repo.toLowerCase() === alias.canonical.toLowerCase());
    if (!owners.length || owners.some(row => !alias.keys.includes(row.projectId.toLowerCase()))) throw new Error('Repository alias canonical ownership is not registered');
    if (combined.some(row => row.repo.toLowerCase() === alias.alias.toLowerCase() && !alias.keys.includes(row.projectId.toLowerCase()))) throw new Error('Repository alias project ownership mismatch');
  }
  return mergeEntries(combined.map(entry => {
    const alias = aliases.get(entry.repo.toLowerCase());
    if (alias) return {...entry,repo:alias.canonical,repositoryId:alias.repositoryId,repoAliases:[alias.alias]};
    const definition = canonicalDefinitions.get(entry.repo.toLowerCase());
    return definition ? {...entry,repositoryId:definition.repositoryId,repoAliases:[]} : entry;
  }));
}
