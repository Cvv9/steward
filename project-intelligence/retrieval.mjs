import crypto from "node:crypto";

import { queryTerms } from "./query-terms.mjs";

const MAX_CHUNK = 1_600;
const OVERLAP = 220;

function normalized(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function compact(value) { return normalized(value).replaceAll(" ", ""); }

function projectRows(catalog) {
  const rows = new Map();
  for (const entry of catalog || []) {
    const ids = entry.projectIds || [entry.projectId];
    const names = entry.projectNames || [entry.projectName];
    for (let index = 0; index < Math.max(ids.length, names.length); index += 1) {
      const id = String(ids[index] || ids[0] || "").trim();
      const name = String(names[index] || names[0] || id).trim();
      if (!id) continue;
      const key = id.toLowerCase();
      const row = rows.get(key) || { id, name, aliases: new Set(), repositories: new Set() };
      for (const alias of [id, name, entry.repo?.split("/").at(-1)]) if (compact(alias).length >= 4) row.aliases.add(normalized(alias));
      row.repositories.add(entry.repo);
      rows.set(key, row);
    }
  }
  const projects = [...rows.values()].map((row) => ({ ...row, aliases: [...row.aliases], repositories: [...row.repositories] }));
  const owners = new Map();
  for (const project of projects) {
    for (const alias of project.aliases) {
      const key = compact(alias);
      const ids = owners.get(key) || new Set();
      ids.add(project.id.toLowerCase());
      owners.set(key, ids);
    }
  }
  return projects.map(project => ({ ...project, sourceAliases: project.aliases.filter(alias => owners.get(compact(alias)).size === 1) }));
}

export function resolveProjectScope(query, catalog, requested = []) {
  const projects = projectRows(catalog);
  if (requested.length) {
    const selected = new Map();
    let ambiguous = false;
    for (const item of requested) {
      const key = normalized(item);
      const ids = projects.filter((project) => normalized(project.id) === key);
      // A registered ID is authoritative even when another project's display
      // name normalizes to it. Name-only matches still require a unique owner.
      const matches = ids.length ? ids : projects.filter((project) => normalized(project.name) === key);
      if (matches.length !== 1) ambiguous = true;
      for (const project of matches) selected.set(project.id.toLowerCase(), project);
    }
    return { explicit: true, projects: [...selected.values()], ambiguous: ambiguous || selected.size !== requested.length };
  }
  const words = ` ${normalized(query)} `;
  const joined = compact(query);
  const matches = projects.flatMap((project) => project.aliases
    .filter((alias) => words.includes(` ${alias} `) || joined.includes(compact(alias)))
    .map((alias) => ({ project, specificity: compact(alias).length })));
  if (!matches.length) return { explicit: false, projects: [], ambiguous: false };
  const max = Math.max(...matches.map((match) => match.specificity));
  const strongest = new Map(matches.filter((match) => match.specificity === max).map((match) => [match.project.id.toLowerCase(), match.project]));
  return { explicit: false, projects: strongest.size === 1 ? [...strongest.values()] : [], ambiguous: strongest.size > 1 };
}

export function chunkText(value, { max = MAX_CHUNK, overlap = OVERLAP } = {}) {
  const text = String(value || "").replace(/\r\n/g, "\n").trim();
  if (!text) return [];
  const blocks = text.split(/\n{2,}|(?=^#{1,6}\s)/m).map((block) => block.trim()).filter(Boolean);
  const chunks = [];
  let current = "";
  const flush = () => {
    if (!current) return;
    chunks.push(current.trim());
    current = current.slice(Math.max(0, current.length - overlap));
  };
  for (const block of blocks) {
    if (block.length > max) {
      flush();
      for (let start = 0; start < block.length; start += max - overlap) chunks.push(block.slice(start, start + max).trim());
      current = "";
    } else if (!current || current.length + block.length + 2 <= max) current = `${current}${current ? "\n\n" : ""}${block}`;
    else { flush(); current = `${current}${current ? "\n\n" : ""}${block}`.slice(-max); }
  }
  if (current.trim() && chunks.at(-1) !== current.trim()) chunks.push(current.trim());
  return chunks;
}

function projectMention(text, project) {
  const haystack = compact(text);
  return (project.sourceAliases || project.aliases).some((alias) => haystack.includes(compact(alias)));
}

function scoreChunk(chunk, query, authority = 0) {
  const terms = queryTerms(query);
  const text = normalized(chunk);
  if (!terms.length || !text) return 0;
  let score = authority;
  let matched = 0;
  for (const term of terms) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const count = Math.min((text.match(new RegExp(`\\b${escaped}`, "g")) || []).length, 5);
    if (count) { matched += 1; score += (term.length >= 8 ? 8 : term.length >= 5 ? 5 : 3) * (1 + Math.log2(count)); }
  }
  score += (matched / terms.length) * 20;
  if (text.includes(normalized(query))) score += 25;
  return score;
}

function stableChunkId(...parts) { return crypto.createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 24); }

export function sourceChunks(snapshot, query, scope) {
  const rows = [];
  const scoped = scope.projects || [];
  for (const document of snapshot.documents || []) {
    const metadataProject = String(document.attributes?.projectId || document.attributes?.project_id || "").toLowerCase();
    const searchable = `${document.title} ${document.content} ${JSON.stringify(document.attributes || {})}`;
    if (scoped.length && !scoped.some((project) => metadataProject ? metadataProject === project.id.toLowerCase() : projectMention(searchable, project))) continue;
    for (const [index, content] of chunkText(document.content).entries()) {
      const score = scoreChunk(`${document.title}\n${content}`, query, 8);
      if (score) rows.push({ type: "source-document", score, chunkId: stableChunkId(snapshot.sourceId, snapshot.snapshotId, document.id, index), sourceId: snapshot.sourceId, snapshotId: snapshot.snapshotId, capturedAt: snapshot.capturedAt, expiresAt: snapshot.expiresAt, projectId: metadataProject || scoped[0]?.id || null, document: { ...document, content, chunkIndex: index, truncated: content.length < document.content.length } });
    }
  }
  for (const fact of snapshot.facts || []) {
    const content = `${fact.type} ${fact.name} ${JSON.stringify(fact.attributes || {})} ${JSON.stringify(fact.relationships || [])}`;
    const metadataProject = String(fact.attributes?.projectId || fact.attributes?.project_id || "").toLowerCase();
    if (scoped.length && !scoped.some((project) => metadataProject ? metadataProject === project.id.toLowerCase() : projectMention(content, project))) continue;
    const score = scoreChunk(content, query, 12);
    if (score) rows.push({ type: "source-fact", score, chunkId: stableChunkId(snapshot.sourceId, snapshot.snapshotId, fact.id), sourceId: snapshot.sourceId, snapshotId: snapshot.snapshotId, capturedAt: snapshot.capturedAt, expiresAt: snapshot.expiresAt, projectId: metadataProject || scoped[0]?.id || null, fact });
  }
  return rows;
}

export function repositoryChunks(generation, entry, query, scope) {
  if (scope.projects?.length && !scope.projects.some((project) => project.repositories.some((repo) => repo.toLowerCase() === entry.repo.toLowerCase()))) return [];
  const projectId = (entry.projectIds || [entry.projectId]).find((id) => !scope.projects?.length || scope.projects.some((project) => project.id.toLowerCase() === String(id).toLowerCase())) || entry.projectId;
  const rows = [];
  for (const file of Object.values(generation.files || {})) {
    if (!file.document?.content) continue;
    for (const [index, content] of chunkText(file.document.content).entries()) {
      const score = scoreChunk(`${file.path}\n${file.document.headings?.map((heading) => heading.text).join(" ")}\n${content}`, query, 6);
      if (score) rows.push({ type: "document-chunk", score, chunkId: stableChunkId(entry.repo, generation.sha, file.path, index), repo: entry.repo, sha: generation.sha, generation: generation.generation, projectId, file: file.path, hash: file.hash, content, chunkIndex: index });
    }
  }
  return rows;
}
