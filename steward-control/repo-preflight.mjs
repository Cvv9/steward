import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { access, mkdir, readdir, readFile, rm, rmdir, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// A task directory with no task record is only treated as abandoned after this
// long, so a task that is being prepared right now is never swept.
const ORPHAN_WORKTREE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function slugify(value, limit = 80) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/['"]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, limit);
}

// Preparation and the clone sweep must agree on this name exactly, or a live
// task's clones would look abandoned to the sweep.
function taskDirName(taskId) {
  return slugify(taskId, 50);
}

function errorText(error) {
  return String(error?.message || error).slice(0, 200);
}

function normalizeRepo(value) {
  return String(value || "")
    .trim()
    .replace(/^git@github\.com:/i, "")
    .replace(/^https?:\/\/(?:[^/@]+@)?github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/^github\.com\//i, "")
    .toLowerCase();
}

function numericOwner(value) {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function projectDir(root, project) {
  const organization = slugify(
    project.organization
      || (Array.isArray(project.organizations) ? project.organizations.join("-") : ""),
  );
  const projectName = slugify(project.name || project.id);
  return organization ? path.join(root, organization, projectName) : path.join(root, projectName);
}

function authArgs(token) {
  if (!token) return [];
  const encoded = Buffer.from(`x-access-token:${token}`).toString("base64");
  return ["-c", `http.https://github.com/.extraheader=Authorization: Basic ${encoded}`];
}

function redact(value, token) {
  let output = String(value || "");
  if (token) {
    output = output.replaceAll(token, "***");
    output = output.replaceAll(Buffer.from(`x-access-token:${token}`).toString("base64"), "***");
  }
  return output;
}

async function exists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

function repositoryHints(task) {
  const hints = new Set();
  for (const value of task.repositories || []) {
    if (value) hints.add(normalizeRepo(value));
  }
  for (const value of task.alert?.repositories || []) {
    if (value) hints.add(normalizeRepo(value));
  }
  return hints;
}

export function registeredRepositories(projects, root) {
  const entries = [];
  for (const project of Array.isArray(projects) ? projects : []) {
    for (const [label, repo] of Object.entries(project.repos || {})) {
      const identity = normalizeRepo(repo);
      if (!identity || !identity.includes("/")) continue;
      entries.push({
        projectId: project.id || project.name || "",
        project: project.name || project.id || "",
        label,
        repo: String(repo),
        identity,
        sourcePath: path.join(projectDir(root, project), slugify(label)),
      });
    }
  }
  return entries;
}

export function selectRepositories(task, entries) {
  const hints = repositoryHints(task);
  const instruction = String(task.instruction || "").toLowerCase();
  if (hints.size) {
    return [...new Map(
      entries.filter((entry) => hints.has(entry.identity)).map((entry) => [entry.identity, entry]),
    ).values()];
  }
  const explicitMatches = entries.filter((entry) => {
    const [, name] = entry.identity.split("/");
    const fullIdentityMatch = [
      entry.identity,
      `github.com/${entry.identity}`,
      String(entry.repo).toLowerCase(),
    ].some((candidate) => candidate && instruction.includes(candidate));
    if (fullIdentityMatch) return true;
    const repoName = name && name.length >= 5 && new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(instruction);
    return Boolean(repoName);
  });
  if (explicitMatches.length) {
    return [...new Map(explicitMatches.map((entry) => [entry.identity, entry])).values()];
  }
  const selected = entries.filter((entry) => {
    const projectName = String(entry.project || "").trim();
    return projectName.length >= 5 && instruction.includes(projectName.toLowerCase());
  });
  return [...new Map(selected.map((entry) => [entry.identity, entry])).values()];
}

export class RepositoryPreflight {
  constructor({
    registryPath = "/workspace/projects/projects.json",
    projectRoot = "/workspace/projects/repos",
    worktreeRoot = "/workspace/projects/task-worktrees",
    githubToken = "",
    workspaceUid = null,
    workspaceGid = null,
    runGit,
    validateRemote,
    setOwnership,
    fetchImpl = fetch,
  } = {}) {
    this.registryPath = registryPath;
    this.projectRoot = projectRoot;
    this.worktreeRoot = worktreeRoot;
    this.githubToken = githubToken;
    this.workspaceUid = numericOwner(workspaceUid);
    this.workspaceGid = numericOwner(workspaceGid);
    this.runGit = runGit || this.defaultRunGit.bind(this);
    this.validateRemote = validateRemote || ((remote, identity) => normalizeRepo(remote) === identity);
    this.setOwnership = setOwnership || this.defaultSetOwnership.bind(this);
    this.fetch = fetchImpl;
    this.locks = new Map();
  }

  async defaultRunGit(args, options = {}) {
    try {
      return await execFileAsync("git", args, { timeout: 180_000, ...options });
    } catch (error) {
      throw new Error(redact(error?.stderr || error?.message || error, this.githubToken));
    }
  }

  async git(args, options) {
    return this.runGit(args, options);
  }

  async gitAt(repoPath, args, { authenticated = false } = {}) {
    return this.git([
      ...(authenticated ? authArgs(this.githubToken) : []),
      "-c", `safe.directory=${repoPath}`,
      "-C", repoPath,
      ...args,
    ]);
  }

  async defaultSetOwnership(target) {
    if (this.workspaceUid === null || this.workspaceGid === null) return;
    const root = path.resolve(this.worktreeRoot);
    const resolved = path.resolve(target);
    if (resolved === root || !resolved.startsWith(`${root}${path.sep}`)) {
      throw new Error(`refusing to change ownership outside the task-worktree root: ${resolved}`);
    }
    await execFileAsync("chown", [
      "-R",
      `${this.workspaceUid}:${this.workspaceGid}`,
      resolved,
    ], { timeout: 180_000 });
  }

  async withLock(key, operation) {
    const previous = this.locks.get(key) || Promise.resolve();
    const current = previous.catch(() => {}).then(operation);
    this.locks.set(key, current);
    try {
      return await current;
    } finally {
      if (this.locks.get(key) === current) this.locks.delete(key);
    }
  }

  async loadRegistry() {
    return JSON.parse(await readFile(this.registryPath, "utf8"));
  }

  async defaultRemoteRef(sourcePath) {
    try {
      const { stdout } = await this.gitAt(sourcePath, [
        "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD",
      ]);
      const ref = stdout.trim();
      if (ref.startsWith("origin/")) return ref;
    } catch {
      // Older clones may not have origin/HEAD. Prefer conventional branches.
    }
    for (const ref of ["origin/main", "origin/master"]) {
      try {
        await this.gitAt(sourcePath, ["rev-parse", "--verify", ref]);
        return ref;
      } catch {
        // Try the next conventional default.
      }
    }
    throw new Error(`cannot determine the default remote branch for ${sourcePath}`);
  }

  async prepareRepository(task, entry) {
    return this.withLock(entry.sourcePath, async () => {
      if (!(await exists(path.join(entry.sourcePath, ".git")))) {
        throw new Error(`registered checkout is missing: ${entry.sourcePath}`);
      }
      const { stdout: originOutput } = await this.gitAt(
        entry.sourcePath,
        ["config", "--get", "remote.origin.url"],
      );
      if (!this.validateRemote(originOutput.trim(), entry.identity)) {
        throw new Error(
          `registered checkout remote mismatch for ${entry.repo}; expected ${entry.identity}`,
        );
      }

      await this.gitAt(entry.sourcePath, ["fetch", "--prune", "origin"], { authenticated: true });
      const remoteRef = await this.defaultRemoteRef(entry.sourcePath);
      const { stdout: shaOutput } = await this.gitAt(
        entry.sourcePath,
        ["rev-parse", "--verify", remoteRef],
      );
      const baseSha = shaOutput.trim();
      const repoSlug = slugify(entry.identity, 60);
      const taskSlug = taskDirName(task.id);
      const worktreePath = path.join(this.worktreeRoot, taskSlug, repoSlug);
      const branch = `steward/${taskSlug}/${repoSlug}`.slice(0, 180);

      if (await exists(path.join(worktreePath, ".git"))) {
        const { stdout: existingOrigin } = await this.gitAt(
          worktreePath,
          ["config", "--get", "remote.origin.url"],
        );
        if (!this.validateRemote(existingOrigin.trim(), entry.identity)) {
          throw new Error(`existing task worktree remote mismatch: ${worktreePath}`);
        }
      } else {
        await mkdir(path.dirname(worktreePath), { recursive: true });
        // A linked git worktree keeps its writable index/object metadata under
        // the shared checkout, which is deliberately root-owned. Create a
        // no-hardlink task clone instead: it has private Git metadata, stays at
        // the exact fetched SHA, and can be handed safely to the Hermes user.
        await this.git([
          ...authArgs(this.githubToken),
          "clone", "--no-hardlinks", "--no-checkout", originOutput.trim(), worktreePath,
        ]);
        await this.gitAt(worktreePath, ["remote", "set-url", "origin", originOutput.trim()]);
        await this.gitAt(worktreePath, ["checkout", "-b", branch, baseSha]);
      }

      const { stdout: headOutput } = await this.gitAt(worktreePath, ["rev-parse", "HEAD"]);
      const head = headOutput.trim();
      if (head !== baseSha) {
        throw new Error(
          `task worktree ${worktreePath} is not at latest ${remoteRef}; expected ${baseSha}, found ${head}`,
        );
      }
      await this.setOwnership(worktreePath);
      return {
        repo: entry.repo,
        projectId: entry.projectId,
        project: entry.project,
        label: entry.label,
        sourcePath: entry.sourcePath,
        path: worktreePath,
        branch,
        remoteRef,
        baseSha,
        preparedAt: new Date().toISOString(),
      };
    });
  }

  async prepare(task) {
    if (task.workspace?.status === "prepared") return task.workspace;
    const projects = await this.loadRegistry();
    const entries = registeredRepositories(projects, this.projectRoot);
    const selected = selectRepositories(task, entries);
    if (!selected.length) {
      return {
        status: "not_selected",
        reason: "No registered repository was identified. Repository edits are prohibited until a target repository is specified.",
        availableRepositories: entries.map((entry) => entry.repo),
        repositories: [],
      };
    }
    const repositories = [];
    for (const entry of selected) repositories.push(await this.prepareRepository(task, entry));
    return {
      status: "prepared",
      preparationId: crypto.randomUUID(),
      repositories,
    };
  }

  // The triage contract asks the agent to leave every worktree untouched. This
  // proves it instead of trusting it: one `git status --porcelain` per prepared
  // clone, and anything reported here fails the task.
  async dirtyWorktrees(task) {
    const workspace = task?.workspace;
    if (workspace?.status !== "prepared") return [];
    const dirty = [];
    for (const repository of workspace.repositories || []) {
      const { stdout } = await this.gitAt(repository.path, ["status", "--porcelain"]);
      const changes = stdout.trim();
      if (changes) dirty.push({ repo: repository.repo, path: repository.path, changes: changes.slice(0, 2_000) });
    }
    return dirty;
  }

  // What a human approves before a push is the change itself, not the agent's
  // description of it. The diff is taken against the attested base SHA so
  // committed, staged, and unstaged work all show up, and it is bounded so a
  // large change cannot flood or break the Buzz message.
  async worktreeDiff(task, budget = 3_000) {
    const workspace = task?.workspace;
    if (workspace?.status !== "prepared") return "";
    const sections = [];
    let remaining = budget;
    for (const repository of workspace.repositories || []) {
      const { stdout: stat } = await this.gitAt(repository.path, ["diff", "--stat", repository.baseSha]);
      const { stdout: patch } = await this.gitAt(repository.path, ["diff", repository.baseSha]);
      // A new file the agent never committed has no diff, so it would otherwise
      // be invisible at the very gate that is supposed to show the whole change.
      const { stdout: status } = await this.gitAt(repository.path, ["status", "--porcelain"]);
      const untracked = status
        .split("\n")
        .filter((line) => line.startsWith("??"))
        .map((line) => line.slice(2).trim())
        .join(", ")
        .slice(0, 500);
      const files = stat.trim();
      const body = patch.trimEnd();
      const excerpt = body.slice(0, Math.max(remaining, 0));
      remaining -= excerpt.length;
      sections.push([
        `${repository.repo} (vs ${repository.baseSha.slice(0, 12)})`,
        files.length > 1_000 ? `${files.slice(0, 1_000)}\n[file list truncated]` : (files || "no tracked changes"),
        untracked ? `Untracked, not in the diff above: ${untracked}` : "",
        excerpt ? `\`\`\`diff\n${excerpt}\n\`\`\`` : "",
        body.length > excerpt.length ? `[diff truncated: ${body.length - excerpt.length} more characters]` : "",
      ].filter(Boolean).join("\n"));
    }
    return sections.join("\n\n");
  }

  // Hash Git's complete prospective tree, including untracked contents and modes.
  // Staging is reversible; no commit or external write occurs here.
  async publicationDigest(task) {
    if (task?.workspace?.status !== 'prepared') return '';
    const trees = [];
    for (const repository of task.workspace.repositories || []) {
      await this.gitAt(repository.path, ['add', '--all']);
      const { stdout } = await this.gitAt(repository.path, ['write-tree']);
      const tree = stdout.trim();
      if (!/^[a-f0-9]{40,64}$/.test(tree)) throw new Error('Prepared Git tree could not be attested');
      trees.push([repository.repo, repository.baseSha, tree]);
    }
    return crypto.createHash('sha256').update(JSON.stringify(trees)).digest('hex');
  }

  async worktreeChangedFiles(task) {
    const workspace = task?.workspace;
    if (workspace?.status !== "prepared") return [];
    const changed = [];
    for (const repository of workspace.repositories || []) {
      const [{ stdout: tracked }, { stdout: untracked }] = await Promise.all([
        this.gitAt(repository.path, ["diff", "--name-only", "-z", repository.baseSha]),
        this.gitAt(repository.path, ["ls-files", "--others", "--exclude-standard", "-z"]),
      ]);
      for (const file of `${tracked}${untracked}`.split("\0").filter(Boolean)) changed.push({ repo: repository.repo, file });
    }
    return changed;
  }

  // Task clones are never reused once a task is finished, and nothing else
  // frees them: by 2026-09-25 they held 16 GB of a host that had already died
  // at 100% disk. A clone is deleted only when everything in it also exists
  // on the remote, so an edit, an unpushed commit, or a stash waits for a human.
  async pruneWorktrees({
    finishedTaskIds = [],
    retainTaskIds = [],
    maxAgeMs = ORPHAN_WORKTREE_MAX_AGE_MS,
    now = Date.now(),
  } = {}) {
    const finished = new Set(finishedTaskIds.map(taskDirName));
    const retain = new Set(retainTaskIds.map(taskDirName));
    const removed = [];
    const skipped = [];
    let taskDirs;
    try {
      taskDirs = await readdir(this.worktreeRoot, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") return { removed, skipped };
      throw error;
    }
    // One entry that cannot be checked or removed is reported and passed over;
    // it must not stop every entry after it on every later sweep.
    for (const taskDir of taskDirs) {
      if (!taskDir.isDirectory() || retain.has(taskDir.name)) continue;
      const taskPath = path.join(this.worktreeRoot, taskDir.name);
      try {
        if (!finished.has(taskDir.name) && now - (await stat(taskPath)).mtimeMs < maxAgeMs) continue;
        for (const clone of await readdir(taskPath, { withFileTypes: true })) {
          if (!clone.isDirectory()) continue;
          const clonePath = path.join(taskPath, clone.name);
          try {
            const reason = await this.unsafeToRemove(clonePath);
            if (reason) {
              skipped.push({ path: clonePath, reason });
              continue;
            }
            await rm(clonePath, { recursive: true, force: true });
            removed.push(clonePath);
          } catch (error) {
            skipped.push({ path: clonePath, reason: `removal failed: ${errorText(error)}` });
          }
        }
        // Fails while anything is left in it, which is the point: a kept clone
        // keeps its task directory.
        await rmdir(taskPath).catch(() => {});
      } catch (error) {
        skipped.push({ path: taskPath, reason: `task directory unreadable: ${errorText(error)}` });
      }
    }
    return { removed, skipped };
  }

  async unsafeToRemove(clonePath) {
    if (!(await exists(path.join(clonePath, ".git")))) return "not a git checkout";
    try {
      const { stdout: status } = await this.inspectClone(clonePath, ["status", "--porcelain"]);
      if (status.trim()) return "uncommitted changes";
      // --all is HEAD, every local branch, and the stash. Tags stay out: a
      // clone fetches remote tags that need not sit on a remote branch, and a
      // local tag must not make an unpushed commit look pushed.
      const { stdout: count } = await this.inspectClone(
        clonePath,
        ["rev-list", "--count", "--exclude=refs/tags/*", "--all", "--not", "--remotes"],
      );
      // Anything but an exact 0 keeps the clone.
      if (count.trim() !== "0") return `${count.trim() || "an unknown number of"} commit(s) not on any remote`;
    } catch (error) {
      return `git check failed: ${errorText(error)}`;
    }
    return "";
  }

  // The clone belongs to the Hermes sandbox, so its .git/config is untrusted:
  // `git status` runs fsmonitor hooks and clean filters named there. The checks
  // therefore run as the sandbox identity, with none of the controller's
  // secrets in the environment, fsmonitor off, and no index rewrite.
  async inspectClone(clonePath, args) {
    const identity = this.workspaceUid === null || this.workspaceGid === null
      ? {}
      : { uid: this.workspaceUid, gid: this.workspaceGid };
    return this.git([
      "--no-optional-locks",
      "-c", "core.fsmonitor=false",
      "-c", `safe.directory=${clonePath}`,
      "-C", clonePath,
      ...args,
    ], {
      ...identity,
      env: { PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin", HOME: "/nonexistent" },
    });
  }

  async verify(task) {
    const workspace = task?.workspace;
    if (workspace?.status !== "prepared") {
      return { fresh: true, repositories: [], checkedAt: new Date().toISOString() };
    }
    const registry = registeredRepositories(await this.loadRegistry(), this.projectRoot);
    const byIdentity = new Map(registry.map((entry) => [entry.identity, entry]));
    const checks = [];
    for (const repository of workspace.repositories || []) {
      const entry = byIdentity.get(normalizeRepo(repository.repo));
      if (!entry) throw new Error(`prepared repository is no longer registered: ${repository.repo}`);
      const check = await this.withLock(entry.sourcePath, async () => {
        await this.gitAt(entry.sourcePath, ["fetch", "--prune", "origin"], { authenticated: true });
        const remoteRef = repository.remoteRef || await this.defaultRemoteRef(entry.sourcePath);
        const { stdout } = await this.gitAt(entry.sourcePath, ["rev-parse", "--verify", remoteRef]);
        const currentSha = stdout.trim();
        return {
          repo: repository.repo,
          remoteRef,
          baseSha: repository.baseSha,
          currentSha,
          fresh: currentSha === repository.baseSha,
        };
      });
      checks.push(check);
    }
    return {
      fresh: checks.every((check) => check.fresh),
      repositories: checks,
      checkedAt: new Date().toISOString(),
    };
  }

  async publish(task) {
    const workspace = task?.workspace;
    if (workspace?.status !== "prepared") throw new Error("no prepared workspace is available to publish");
    if (!task.approval?.contentDigest || await this.publicationDigest(task) !== task.approval.contentDigest) {
      throw new Error('Prepared publication content changed; a fresh approval is required');
    }
    const published = [];
    for (const repository of workspace.repositories || []) {
      await this.gitAt(repository.path, ["add", "--all"]);
      const { stdout: staged } = await this.gitAt(repository.path, ["status", "--porcelain"]);
      if (staged.trim()) {
        await this.gitAt(repository.path, [
          "-c", "user.name=Steward",
          "-c", "user.email=steward-work-manager@users.noreply.github.com",
          "commit", "-m", `docs: resolve drift (${task.id})`,
        ]);
      }
      const { stdout: headOutput } = await this.gitAt(repository.path, ["rev-parse", "HEAD"]);
      const commitSha = headOutput.trim();
      if (commitSha === repository.baseSha) throw new Error(`approved task ${task.id} has no commit to publish for ${repository.repo}`);
      if (await this.publicationDigest(task) !== task.approval.contentDigest) throw new Error('Publication tree changed before push; nothing was sent');
      await this.gitAt(repository.path, ["push", "origin", `HEAD:refs/heads/${repository.branch}`], { authenticated: true });

      let pullRequestUrl = "";
      const identity = normalizeRepo(repository.repo);
      if (this.githubToken && identity?.includes("/")) {
        const [owner] = identity.split("/");
        const base = String(repository.remoteRef || "origin/main").replace(/^origin\//, "");
        const response = await this.fetch(`https://api.github.com/repos/${identity}/pulls`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${this.githubToken}`,
            accept: "application/vnd.github+json",
            "content-type": "application/json",
            "x-github-api-version": "2022-11-28",
            "user-agent": "steward-work-manager",
          },
          body: JSON.stringify({
            title: `docs: resolve documentation drift (${task.id})`,
            head: `${owner}:${repository.branch}`,
            base,
            body: `Documentation-only remediation prepared and approved through Steward task ${task.id}.`,
          }),
          signal: AbortSignal.timeout(30_000),
        });
        const payload = await response.json().catch(() => ({}));
        if (response.ok) pullRequestUrl = String(payload.html_url || "");
        else if (response.status !== 422) throw new Error(`GitHub pull request creation failed (${response.status}): ${redact(payload.message || "unknown error", this.githubToken)}`);
      }
      published.push({ repo: repository.repo, branch: repository.branch, commitSha, pullRequestUrl });
    }
    return published;
  }
}
