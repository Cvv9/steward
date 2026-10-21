import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";

import { buildDerived, indexableFile, INDEX_VERSION, MAX_FILE_BYTES, parseFile, searchGeneration } from "./parser.mjs";
import { isSha, normalizeRepo } from "./security.mjs";

function generationNumber(previous) { return Number(previous?.generation || 0) + 1; }

export class ProjectIndexer {
  constructor({ store, git, taskRoot = "/workspace/projects/task-worktrees", logger = console }) {
    this.store = store;
    this.git = git;
    this.taskRoot = path.resolve(taskRoot);
    this.logger = logger;
    this.locks = new Map();
  }

  async locked(repo, operation) {
    const prior = this.locks.get(repo) || Promise.resolve();
    const current = prior.catch(() => {}).then(operation);
    this.locks.set(repo, current);
    try { return await current; } finally { if (this.locks.get(repo) === current) this.locks.delete(repo); }
  }

  async indexFile(mirror, sha, file) {
    if (!indexableFile(file)) return null;
    const size = await this.git.fileSize(mirror, sha, file);
    if (!Number.isFinite(size) || size > MAX_FILE_BYTES) return null;
    try { return parseFile(file, await this.git.readFile(mirror, sha, file), size); } catch (error) {
      if (!String(error.message).includes("binary file")) this.logger.warn?.("index file skipped", { file, error: error.message });
      return null;
    }
  }

  async indexRepository({ repo, sha = "", beforeSha = "", defaultBranch = "", forced = false, reason = "manual" }) {
    const identity = normalizeRepo(repo);
    if (!identity) throw new Error("invalid repository identity");
    return this.locked(identity, async () => {
      const currentState = this.store.repository(identity);
      if (sha && currentState?.indexedSha === sha && currentState.indexVersion === INDEX_VERSION) {
        return { ...currentState, repo: identity, fresh: true, reused: true };
      }
      await this.store.setRepository(identity, { status: "indexing", remoteSha: sha || currentState?.remoteSha || "", defaultBranch: defaultBranch || currentState?.defaultBranch || "", error: "" });
      try {
        const head = await this.git.defaultHead(identity, defaultBranch || currentState?.defaultBranch || "");
        const targetSha = sha || head.sha;
        if (!isSha(targetSha) || !(await this.git.hasCommit(head.mirror, targetSha))) throw new Error(`target commit is unavailable: ${targetSha}`);
        const previous = await this.store.loadGeneration(identity, currentState?.indexedSha);
        let full = forced || !previous || previous.indexVersion !== INDEX_VERSION;
        let changes = [];
        if (!full) {
          const base = isSha(beforeSha) && beforeSha === previous.sha ? beforeSha : previous.sha;
          try { changes = await this.git.diffFiles(head.mirror, base, targetSha); } catch { full = true; }
        }
        const files = full ? {} : structuredClone(previous.files || {});
        const changedPaths = [];
        const treePaths = await this.git.listFiles(head.mirror, targetSha);
        if (full) {
          for (const file of treePaths) {
            const parsed = await this.indexFile(head.mirror, targetSha, file);
            if (parsed) files[file] = parsed;
          }
          if (previous?.sha === targetSha) changedPaths.push(...(previous.changedPaths || []));
          else if (previous?.sha) {
            try {
              const fullChanges = await this.git.diffFiles(head.mirror, previous.sha, targetSha);
              for (const change of fullChanges) changedPaths.push(change.path, ...(change.oldPath ? [change.oldPath] : []));
            } catch { /* A full generation remains valid; drift waits for the next incremental diff. */ }
          }
        } else {
          for (const change of changes) {
            if (change.oldPath) delete files[change.oldPath];
            if (change.status === "D") delete files[change.path];
            else {
              const parsed = await this.indexFile(head.mirror, targetSha, change.path);
              if (parsed) files[change.path] = parsed; else delete files[change.path];
            }
            changedPaths.push(change.path, ...(change.oldPath ? [change.oldPath] : []));
          }
        }
        const derived = buildDerived(files, changedPaths, { treePaths });
        const generation = {
          repo: identity,
          sha: targetSha,
          defaultBranch: defaultBranch || head.branch,
          generation: generationNumber(previous),
          indexVersion: INDEX_VERSION,
          indexedAt: new Date().toISOString(),
          reason,
          mode: full ? "full" : "incremental",
          changedPaths: [...new Set(changedPaths)],
          files,
          ...derived,
          counts: { files: Object.keys(files).length, entities: derived.entities.length, edges: derived.edges.length, documents: Object.values(files).filter((file) => file.document).length, drift: derived.drift.length },
        };
        await this.store.publish(identity, generation);
        await this.store.setRepository(identity, { remoteSha: targetSha, defaultBranch: generation.defaultBranch, lastReason: reason });
        return { repo: identity, indexedSha: targetSha, generation: generation.generation, counts: generation.counts, mode: generation.mode, fresh: true };
      } catch (error) {
        await this.store.setRepository(identity, { status: "failed", error: String(error.message).slice(0, 2_000), failedAt: new Date().toISOString() });
        throw error;
      }
    });
  }

  async search({ repo, sha = "", query, limit = 20, maxBytes }) {
    const identity = normalizeRepo(repo);
    const state = this.store.repository(identity);
    const target = sha || state?.indexedSha;
    const generation = await this.store.loadGeneration(identity, target, maxBytes === undefined ? {} : { maxBytes });
    if (!generation) throw Object.assign(new Error(`no index for ${identity}@${target || "current"}`), { statusCode: 404 });
    const results = searchGeneration(generation, query, { limit });
    return { repo: identity, sha: generation.sha, generation: generation.generation, fresh: state?.remoteSha === generation.sha, results };
  }

  async context({ repo, sha = "", query, limit = 12, includeContent = true, maxBytes }) {
    const found = await this.search({ repo, sha, query, limit, maxBytes });
    if (!includeContent) return found;
    const mirror = await this.git.ensureMirror(found.repo);
    const enriched = [];
    const seen = new Set();
    for (const result of found.results) {
      const file = result.file;
      if (!file || seen.has(file)) { enriched.push(result); continue; }
      seen.add(file);
      try {
        const content = await this.git.readFile(mirror, found.sha, file, { maxBuffer: 1024 * 1024 });
        enriched.push({ ...result, content: content.slice(0, 8_000), truncated: content.length > 8_000 });
      } catch { enriched.push(result); }
    }
    return { ...found, results: enriched };
  }

  async indexWorkspace({ repo, baseSha, workspacePath }) {
    const resolved = path.resolve(workspacePath || "");
    if (!resolved.startsWith(`${this.taskRoot}${path.sep}`)) throw Object.assign(new Error("workspace path is outside the task-worktree root"), { statusCode: 403 });
    const metadata = await stat(resolved);
    if (!metadata.isDirectory()) throw new Error("workspace path is not a directory");
    const collect = async (directory, prefix = "") => {
      const output = [];
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if ([".git", "node_modules", "vendor", "dist", "build", ".next", "coverage"].includes(entry.name)) continue;
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
        const absolute = path.join(directory, entry.name);
        if (entry.isDirectory()) output.push(...await collect(absolute, relative));
        else if (entry.isFile()) output.push({ relative, absolute });
      }
      return output;
    };
    const files = {};
    const workspaceFiles = await collect(resolved);
    for (const file of workspaceFiles) {
      if (!indexableFile(file.relative) || (await stat(file.absolute)).size > MAX_FILE_BYTES) continue;
      const content = await readFile(file.absolute, "utf8").catch(() => null);
      if (content !== null && !content.includes("\0")) files[file.relative] = parseFile(file.relative, content);
    }
    let changedPaths = [];
    try {
      const [{ stdout: tracked }, { stdout: untracked }] = await Promise.all([
        this.git.git(["-c", `safe.directory=${resolved}`, "-C", resolved, "diff", "--name-only", "-z", baseSha]),
        this.git.git(["-c", `safe.directory=${resolved}`, "-C", resolved, "ls-files", "--others", "--exclude-standard", "-z"]),
      ]);
      changedPaths = [...new Set([...tracked.split("\0"), ...untracked.split("\0")].filter(Boolean))];
    } catch (error) {
      throw new Error(`cannot compute task overlay against ${baseSha}: ${error.message}`);
    }
    const derived = buildDerived(files, changedPaths, { treePaths: workspaceFiles.map(file => file.relative) });
    return {
      repo: normalizeRepo(repo), baseSha, workspacePath: resolved, indexedAt: new Date().toISOString(),
      changedPaths,
      counts: { files: Object.keys(files).length, entities: derived.entities.length, edges: derived.edges.length, documents: Object.values(files).filter((file) => file.document).length, drift: derived.drift.length },
      drift: derived.drift,
    };
  }
}
