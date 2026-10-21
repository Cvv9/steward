import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { isSha, normalizeRepo, redact, safeIdentifier } from "./security.mjs";

const execFileAsync = promisify(execFile);

export class GitMirrorManager {
  constructor({ root, token = "" }) {
    this.root = root;
    this.token = token;
  }

  mirrorPath(repo) { return path.join(this.root, `${safeIdentifier(repo.replace("/", "__"))}.git`); }
  remoteUrl(repo) { return `https://github.com/${normalizeRepo(repo)}.git`; }
  validateRemote(remote, repo) { return normalizeRepo(remote) === normalizeRepo(repo); }

  authArgs() {
    if (!this.token) return [];
    const value = Buffer.from(`x-access-token:${this.token}`).toString("base64");
    return ["-c", `http.extraHeader=AUTHORIZATION: basic ${value}`];
  }

  async git(args, options = {}) {
    try {
      return await execFileAsync("git", args, { timeout: 180_000, maxBuffer: 16 * 1024 * 1024, ...options });
    } catch (error) {
      throw new Error(redact(error?.stderr || error?.message || error, [this.token]));
    }
  }

  async ensureMirror(repo) {
    const normalized = normalizeRepo(repo);
    if (!normalized) throw new Error("invalid repository identity");
    await mkdir(this.root, { recursive: true });
    const mirror = this.mirrorPath(normalized);
    try {
      await this.git(["-C", mirror, "rev-parse", "--is-bare-repository"]);
      const { stdout } = await this.git(["-C", mirror, "config", "--get", "remote.origin.url"]);
      if (!this.validateRemote(stdout.trim(), normalized)) throw new Error("mirror remote identity mismatch");
    } catch (error) {
      if (!String(error.message).includes("not a git repository") && !String(error.message).includes("cannot change to")) throw error;
      await this.git([...this.authArgs(), "clone", "--mirror", this.remoteUrl(normalized), mirror]);
    }
    return mirror;
  }

  async fetch(repo) {
    const mirror = await this.ensureMirror(repo);
    await this.git([...this.authArgs(), "-C", mirror, "fetch", "--prune", "origin", "+refs/heads/*:refs/heads/*"]);
    return mirror;
  }

  async hasCommit(mirror, sha) {
    if (!isSha(sha)) return false;
    try { await this.git(["-C", mirror, "cat-file", "-e", `${sha}^{commit}`]); return true; } catch { return false; }
  }

  async defaultHead(repo, defaultBranch = "") {
    const mirror = await this.fetch(repo);
    if (defaultBranch) {
      try {
        const { stdout } = await this.git(["-C", mirror, "rev-parse", `refs/heads/${defaultBranch}`]);
        return { mirror, branch: defaultBranch, sha: stdout.trim() };
      } catch {
        // A repository can rename its default branch. Fall through to the
        // mirror's freshly fetched symbolic HEAD instead of pinning stale config.
      }
    }
    try {
      const { stdout } = await this.git([...this.authArgs(), "-C", mirror, "ls-remote", "--symref", "origin", "HEAD"]);
      const symbolic = stdout.split(/\r?\n/).find((line) => line.startsWith("ref:"));
      const match = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/.exec(symbolic || "");
      if (match) {
        const branch = match[1];
        const { stdout: sha } = await this.git(["-C", mirror, "rev-parse", "--verify", `refs/heads/${branch}`]);
        return { mirror, branch, sha: sha.trim() };
      }
    } catch {
      // Fall back to the mirror's local symbolic HEAD for non-network remotes.
    }
    const { stdout } = await this.git(["-C", mirror, "symbolic-ref", "--short", "HEAD"]);
    const branch = stdout.trim().replace(/^refs\/heads\//, "");
    const { stdout: sha } = await this.git(["-C", mirror, "rev-parse", "--verify", "HEAD"]);
    return { mirror, branch, sha: sha.trim() };
  }

  async listFiles(mirror, sha) {
    const { stdout } = await this.git(["-C", mirror, "ls-tree", "-r", "--name-only", "-z", sha]);
    return stdout.split("\0").filter(Boolean);
  }

  async diffFiles(mirror, before, after) {
    const { stdout } = await this.git(["-C", mirror, "diff", "--name-status", "-z", "-M", before, after]);
    const fields = stdout.split("\0").filter(Boolean);
    const changes = [];
    for (let index = 0; index < fields.length;) {
      const status = fields[index++];
      if (status.startsWith("R") || status.startsWith("C")) changes.push({ status: status[0], oldPath: fields[index++], path: fields[index++] });
      else changes.push({ status: status[0], path: fields[index++] });
    }
    return changes;
  }

  async fileSize(mirror, sha, file) {
    const { stdout } = await this.git(["-C", mirror, "cat-file", "-s", `${sha}:${file}`]);
    return Number(stdout.trim());
  }

  async readFile(mirror, sha, file, { maxBuffer = 2 * 1024 * 1024 } = {}) {
    const { stdout } = await this.git(["-C", mirror, "show", `${sha}:${file}`], { encoding: "buffer", maxBuffer });
    const buffer = Buffer.from(stdout);
    if (buffer.includes(0)) throw new Error("binary file");
    return buffer.toString("utf8");
  }
}
