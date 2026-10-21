import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, chmod, mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  RepositoryPreflight,
  registeredRepositories,
  selectRepositories,
} from "./repo-preflight.mjs";

const exec = promisify(execFile);

async function git(args, options = {}) {
  return exec("git", args, { timeout: 30_000, ...options });
}

async function commit(repo, message, file, content) {
  await writeFile(path.join(repo, file), content);
  await git(["-C", repo, "add", file]);
  await git([
    "-C", repo,
    "-c", "user.name=Steward Test",
    "-c", "user.email=steward-test@example.invalid",
    "commit", "-m", message,
  ]);
}

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "steward-preflight-"));
  const origin = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  const projectRoot = path.join(root, "projects", "repos");
  const source = path.join(projectRoot, "acme", "Demo App".toLowerCase().replaceAll(" ", "-"), "app");
  const worktreeRoot = path.join(root, "projects", "task-worktrees");
  const registryPath = path.join(root, "projects", "projects.json");
  await git(["init", "--bare", origin]);
  await git(["init", "-b", "main", seed]);
  await commit(seed, "initial", "version.txt", "one\n");
  await git(["-C", seed, "remote", "add", "origin", origin]);
  await git(["-C", seed, "push", "-u", "origin", "main"]);
  await git(["--git-dir", origin, "symbolic-ref", "HEAD", "refs/heads/main"]);
  await mkdir(path.dirname(source), { recursive: true });
  await git(["clone", origin, source]);
  await mkdir(path.dirname(registryPath), { recursive: true });
  await writeFile(registryPath, JSON.stringify([{
    id: "demo",
    name: "Demo App",
    organizations: ["Acme"],
    repos: { app: "Acme/Demo" },
  }]));
  return {
    root,
    origin,
    seed,
    source,
    registryPath,
    projectRoot,
    worktreeRoot,
    close: () => rm(root, { recursive: true, force: true }),
  };
}

async function present(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

async function preparedTask(preflight, id) {
  const task = { id, instruction: "Fix Acme/Demo", repositories: ["Acme/Demo"] };
  task.workspace = await preflight.prepare(task);
  return task;
}

test("selects repositories from structured hints and project names", () => {
  const entries = registeredRepositories([{
    name: "Demo App",
    organizations: ["Acme"],
    repos: { app: "Acme/Demo", docs: "Acme/Docs" },
  }], "/workspace/projects/repos");
  assert.deepEqual(
    selectRepositories({ repositories: ["Acme/Demo"], instruction: "fix it" }, entries)
      .map((entry) => entry.repo),
    ["Acme/Demo"],
  );
  assert.deepEqual(
    selectRepositories({ instruction: "Please fix Demo App" }, entries)
      .map((entry) => entry.repo),
    ["Acme/Demo", "Acme/Docs"],
  );
});

test("fetches latest remote state into an isolated worktree without touching a dirty shared checkout", async () => {
  const fx = await fixture();
  try {
    await writeFile(path.join(fx.source, "local-uncommitted.txt"), "keep me\n");
    await commit(fx.seed, "remote update", "version.txt", "two\n");
    await git(["-C", fx.seed, "push", "origin", "main"]);
    const { stdout: expectedOutput } = await git(["-C", fx.seed, "rev-parse", "HEAD"]);
    const expected = expectedOutput.trim();
    const preflight = new RepositoryPreflight({
      registryPath: fx.registryPath,
      projectRoot: fx.projectRoot,
      worktreeRoot: fx.worktreeRoot,
      validateRemote: () => true,
    });
    const workspace = await preflight.prepare({
      id: "STW-TEST-0001",
      instruction: "Fix Acme/Demo",
      repositories: ["Acme/Demo"],
    });
    assert.equal(workspace.status, "prepared");
    assert.equal(workspace.repositories.length, 1);
    assert.equal(workspace.repositories[0].baseSha, expected);
    assert.equal(
      (await git(["-C", workspace.repositories[0].path, "rev-parse", "--is-inside-work-tree"])).stdout.trim(),
      "true",
    );
    assert.equal(
      (await git(["-C", workspace.repositories[0].path, "config", "--get", "remote.origin.url"])).stdout.trim(),
      fx.origin,
    );
    assert.equal(
      (await stat(path.join(workspace.repositories[0].path, ".git"))).isDirectory(),
      true,
    );
    assert.equal(
      (await readFile(path.join(workspace.repositories[0].path, "version.txt"), "utf8")).trim(),
      "two",
    );
    assert.equal(
      (await readFile(path.join(fx.source, "local-uncommitted.txt"), "utf8")).trim(),
      "keep me",
    );
    const { stdout: sourceHead } = await git(["-C", fx.source, "rev-parse", "HEAD"]);
    assert.notEqual(sourceHead.trim(), expected);
  } finally {
    await fx.close();
  }
});

test("returns a non-editable workspace when no registered repository matches", async () => {
  const fx = await fixture();
  try {
    const preflight = new RepositoryPreflight({
      registryPath: fx.registryPath,
      projectRoot: fx.projectRoot,
      worktreeRoot: fx.worktreeRoot,
      validateRemote: () => true,
    });
    const workspace = await preflight.prepare({
      id: "STW-TEST-0002",
      instruction: "Check the service health endpoint",
    });
    assert.equal(workspace.status, "not_selected");
    assert.deepEqual(workspace.repositories, []);
    assert.match(workspace.reason, /edits are prohibited/i);
  } finally {
    await fx.close();
  }
});

test("a triage worktree is proven clean, and any write to it is reported", async () => {
  const fx = await fixture();
  try {
    const preflight = new RepositoryPreflight({
      registryPath: fx.registryPath,
      projectRoot: fx.projectRoot,
      worktreeRoot: fx.worktreeRoot,
      validateRemote: () => true,
    });
    const task = {
      id: "STW-TEST-0004",
      instruction: "Fix Acme/Demo",
      repositories: ["Acme/Demo"],
    };
    task.workspace = await preflight.prepare(task);
    assert.deepEqual(await preflight.dirtyWorktrees(task), [], "a read-only run leaves nothing behind");

    // A model slip: one file written during a supposedly read-only run.
    await writeFile(path.join(task.workspace.repositories[0].path, "scratch.txt"), "written during triage\n");
    const dirty = await preflight.dirtyWorktrees(task);
    assert.equal(dirty.length, 1);
    assert.equal(dirty[0].repo, "Acme/Demo");
    assert.match(dirty[0].changes, /\?\? scratch\.txt/);

    // No prepared clone means nothing to inspect, not an error.
    assert.deepEqual(await preflight.dirtyWorktrees({ workspace: { status: "not_selected" } }), []);
  } finally {
    await fx.close();
  }
});

test("the approval diff is the real change against the attested base, and is bounded", async () => {
  const fx = await fixture();
  try {
    const preflight = new RepositoryPreflight({
      registryPath: fx.registryPath,
      projectRoot: fx.projectRoot,
      worktreeRoot: fx.worktreeRoot,
      validateRemote: () => true,
    });
    const task = {
      id: "STW-TEST-0005",
      instruction: "Fix Acme/Demo",
      repositories: ["Acme/Demo"],
    };
    task.workspace = await preflight.prepare(task);
    const worktree = task.workspace.repositories[0].path;
    assert.match(await preflight.worktreeDiff(task), /no tracked changes/);

    // Committed work still counts: the diff is taken against the base SHA.
    await commit(worktree, "fix the retry helper", "version.txt", "two\n");
    await writeFile(path.join(worktree, "notes.txt"), "uncommitted too\n");
    const diff = await preflight.worktreeDiff(task);
    assert.match(diff, /Acme\/Demo \(vs [0-9a-f]{12}\)/);
    assert.match(diff, /version\.txt \|/);
    assert.match(diff, /^\+two$/m);
    assert.doesNotMatch(diff, /truncated/);
    // A brand new file has no diff of its own; it must still be visible.
    assert.match(diff, /Untracked, not in the diff above: notes\.txt/);

    const bounded = await preflight.worktreeDiff(task, 40);
    assert.ok(bounded.length < diff.length, "a large diff cannot flood the Buzz message");
    assert.match(bounded, /\[diff truncated: \d+ more characters\]/);
    assert.match(bounded, /version\.txt \|/, "the stat survives truncation of the patch");
  } finally {
    await fx.close();
  }
});

test("approval freshness verification detects a remote update after task preparation", async () => {
  const fx = await fixture();
  try {
    const preflight = new RepositoryPreflight({
      registryPath: fx.registryPath,
      projectRoot: fx.projectRoot,
      worktreeRoot: fx.worktreeRoot,
      validateRemote: () => true,
    });
    const task = {
      id: "STW-TEST-0003",
      instruction: "Fix Acme/Demo",
      repositories: ["Acme/Demo"],
    };
    task.workspace = await preflight.prepare(task);
    assert.equal((await preflight.verify(task)).fresh, true);

    await commit(fx.seed, "remote moved", "version.txt", "new remote state\n");
    await git(["-C", fx.seed, "push", "origin", "main"]);
    const verification = await preflight.verify(task);
    assert.equal(verification.fresh, false);
    assert.notEqual(
      verification.repositories[0].currentSha,
      verification.repositories[0].baseSha,
    );
  } finally {
    await fx.close();
  }
});

test("the credentialed controller commits and pushes an approved worktree", async () => {
  const fx = await fixture();
  try {
    const preflight = new RepositoryPreflight({
      registryPath: fx.registryPath,
      projectRoot: fx.projectRoot,
      worktreeRoot: fx.worktreeRoot,
      validateRemote: () => true,
    });
    const task = {
      id: "STW-20260803-AABBCCDD",
      instruction: "Fix Acme/Demo documentation",
      repositories: ["Acme/Demo"],
    };
    task.workspace = await preflight.prepare(task);
    await writeFile(path.join(task.workspace.repositories[0].path, "README.md"), "# Corrected docs\n");
    task.approval = { contentDigest: await preflight.publicationDigest(task) };
    const [published] = await preflight.publish(task);
    assert.equal(published.repo, "Acme/Demo");
    assert.match(published.commitSha, /^[0-9a-f]{40}$/);
    assert.equal(published.pullRequestUrl, "");
    const { stdout } = await git(["--git-dir", fx.origin, "rev-parse", `refs/heads/${published.branch}`]);
    assert.equal(stdout.trim(), published.commitSha);
  } finally {
    await fx.close();
  }
});

test("finished task clones are removed and unfinished task clones are kept", async () => {
  const fx = await fixture();
  try {
    const preflight = new RepositoryPreflight({
      registryPath: fx.registryPath,
      projectRoot: fx.projectRoot,
      worktreeRoot: fx.worktreeRoot,
      validateRemote: () => true,
    });
    const finished = await preparedTask(preflight, "STW-TEST-0101");
    const unfinished = await preparedTask(preflight, "STW-TEST-0102");

    const result = await preflight.pruneWorktrees({
      finishedTaskIds: [finished.id],
      retainTaskIds: [unfinished.id],
      maxAgeMs: WEEK_MS,
    });

    assert.deepEqual(result.removed, [finished.workspace.repositories[0].path]);
    assert.deepEqual(result.skipped, []);
    assert.equal(await present(path.join(fx.worktreeRoot, "stw-test-0101")), false, "the empty task directory goes too");
    assert.equal(await present(unfinished.workspace.repositories[0].path), true);
    // The shared checkout the clone came from is never touched.
    assert.equal(await present(path.join(fx.source, ".git")), true);
  } finally {
    await fx.close();
  }
});

test("a clone with no task record is removed only once it is older than the max age", async () => {
  const fx = await fixture();
  try {
    const preflight = new RepositoryPreflight({
      registryPath: fx.registryPath,
      projectRoot: fx.projectRoot,
      worktreeRoot: fx.worktreeRoot,
      validateRemote: () => true,
    });
    const stale = await preparedTask(preflight, "STW-TEST-0103");
    const fresh = await preparedTask(preflight, "STW-TEST-0104");
    const old = new Date(Date.now() - 2 * WEEK_MS);
    await utimes(path.join(fx.worktreeRoot, "stw-test-0103"), old, old);

    // Neither task is known: one lost its record, the other may still be
    // mid-preparation, which is exactly why a recent directory is left alone.
    const result = await preflight.pruneWorktrees({ finishedTaskIds: [], retainTaskIds: [], maxAgeMs: WEEK_MS });

    assert.deepEqual(result.removed, [stale.workspace.repositories[0].path]);
    assert.equal(await present(fresh.workspace.repositories[0].path), true);
  } finally {
    await fx.close();
  }
});

test("a clone holding work that exists nowhere else is never removed", async () => {
  const fx = await fixture();
  try {
    const preflight = new RepositoryPreflight({
      registryPath: fx.registryPath,
      projectRoot: fx.projectRoot,
      worktreeRoot: fx.worktreeRoot,
      validateRemote: () => true,
    });
    const dirty = await preparedTask(preflight, "STW-TEST-0105");
    await writeFile(path.join(dirty.workspace.repositories[0].path, "notes.txt"), "not committed\n");
    const unpushed = await preparedTask(preflight, "STW-TEST-0106");
    await commit(unpushed.workspace.repositories[0].path, "local only", "version.txt", "local\n");
    const stashed = await preparedTask(preflight, "STW-TEST-0107");
    await writeFile(path.join(stashed.workspace.repositories[0].path, "version.txt"), "stashed\n");
    await git([
      "-C", stashed.workspace.repositories[0].path,
      "-c", "user.name=Steward Test",
      "-c", "user.email=steward-test@example.invalid",
      "stash",
    ]);
    const notGit = path.join(fx.worktreeRoot, "stw-test-0108", "copied-files");
    await mkdir(notGit, { recursive: true });
    await writeFile(path.join(notGit, "draft.md"), "a plain copy, not a clone\n");
    const tagged = await preparedTask(preflight, "STW-TEST-0110");
    await commit(tagged.workspace.repositories[0].path, "release fix", "version.txt", "release\n");
    await git(["-C", tagged.workspace.repositories[0].path, "tag", "v9.9.9"]);

    const tasks = [dirty, unpushed, stashed, tagged].map((task) => task.id).concat("STW-TEST-0108");
    const result = await preflight.pruneWorktrees({ finishedTaskIds: tasks, retainTaskIds: [], maxAgeMs: WEEK_MS });

    assert.deepEqual(result.removed, []);
    const reasons = Object.fromEntries(result.skipped.map((entry) => [path.basename(path.dirname(entry.path)), entry.reason]));
    assert.match(reasons["stw-test-0105"], /uncommitted/);
    assert.match(reasons["stw-test-0106"], /1 commit/);
    assert.match(reasons["stw-test-0107"], /commit/, "a stash is local-only work too");
    assert.match(reasons["stw-test-0108"], /not a git checkout/);
    assert.match(reasons["stw-test-0110"], /1 commit/, "a local tag does not make a commit pushed");
    for (const task of [dirty, unpushed, stashed, tagged]) {
      assert.equal(await present(task.workspace.repositories[0].path), true);
    }
    assert.equal(await present(path.join(notGit, "draft.md")), true);
  } finally {
    await fx.close();
  }
});

test("a published task clone is removed because its commit is on the remote", async () => {
  const fx = await fixture();
  try {
    const preflight = new RepositoryPreflight({
      registryPath: fx.registryPath,
      projectRoot: fx.projectRoot,
      worktreeRoot: fx.worktreeRoot,
      validateRemote: () => true,
    });
    const task = await preparedTask(preflight, "STW-TEST-0109");
    await writeFile(path.join(task.workspace.repositories[0].path, "README.md"), "# Corrected docs\n");
    task.approval = { contentDigest: await preflight.publicationDigest(task) };
    await preflight.publish(task);

    const result = await preflight.pruneWorktrees({ finishedTaskIds: [task.id], retainTaskIds: [], maxAgeMs: WEEK_MS });

    assert.deepEqual(result.removed, [task.workspace.repositories[0].path]);
  } finally {
    await fx.close();
  }
});

test("pruning an absent worktree root is a no-op", async () => {
  const preflight = new RepositoryPreflight({ worktreeRoot: path.join(os.tmpdir(), "steward-no-such-root", "task-worktrees") });
  assert.deepEqual(
    await preflight.pruneWorktrees({ finishedTaskIds: ["STW-X"], retainTaskIds: [], maxAgeMs: WEEK_MS }),
    { removed: [], skipped: [] },
  );
});

test("the sweep never runs hooks planted in a task clone's git config", async () => {
  const fx = await fixture();
  try {
    const preflight = new RepositoryPreflight({
      registryPath: fx.registryPath,
      projectRoot: fx.projectRoot,
      worktreeRoot: fx.worktreeRoot,
      validateRemote: () => true,
    });
    const task = await preparedTask(preflight, "STW-TEST-0111");
    const clone = task.workspace.repositories[0].path;
    // The clone belongs to the Hermes sandbox, so its .git/config is untrusted.
    const marker = path.join(fx.root, "hook-ran");
    const hook = path.join(fx.root, "fsmonitor-hook.sh");
    await writeFile(hook, `#!/bin/sh\necho ran > "${marker.replaceAll("\\", "/")}"\nexit 1\n`);
    await chmod(hook, 0o755);
    await git(["-C", clone, "config", "core.fsmonitor", hook.replaceAll("\\", "/")]);

    const result = await preflight.pruneWorktrees({ finishedTaskIds: [task.id], retainTaskIds: [], maxAgeMs: WEEK_MS });

    assert.equal(await present(marker), false, "a planted fsmonitor hook must not run");
    assert.deepEqual(result.removed, [clone]);
  } finally {
    await fx.close();
  }
});

test("clone checks run as the sandbox identity without controller secrets", async () => {
  const fx = await fixture();
  try {
    const setup = new RepositoryPreflight({
      registryPath: fx.registryPath,
      projectRoot: fx.projectRoot,
      worktreeRoot: fx.worktreeRoot,
      validateRemote: () => true,
    });
    const task = await preparedTask(setup, "STW-TEST-0112");
    const calls = [];
    const preflight = new RepositoryPreflight({
      worktreeRoot: fx.worktreeRoot,
      workspaceUid: "10000",
      workspaceGid: "10000",
      runGit: async (args, options = {}) => {
        calls.push({ args, options });
        return { stdout: args.includes("rev-list") ? "0\n" : "", stderr: "" };
      },
    });

    await preflight.pruneWorktrees({ finishedTaskIds: [task.id], retainTaskIds: [], maxAgeMs: WEEK_MS });

    assert.equal(calls.length, 2);
    for (const { args, options } of calls) {
      assert.equal(options.uid, 10000);
      assert.equal(options.gid, 10000);
      assert.deepEqual(Object.keys(options.env).filter((key) => !["PATH", "HOME"].includes(key)), []);
      assert.ok(args.includes("--no-optional-locks"), "a check must not rewrite the clone's index");
      assert.ok(args.includes("core.fsmonitor=false"));
    }
  } finally {
    await fx.close();
  }
});

test("an unreadable unpushed-commit count keeps the clone", async () => {
  const fx = await fixture();
  try {
    const setup = new RepositoryPreflight({
      registryPath: fx.registryPath,
      projectRoot: fx.projectRoot,
      worktreeRoot: fx.worktreeRoot,
      validateRemote: () => true,
    });
    const task = await preparedTask(setup, "STW-TEST-0113");
    const preflight = new RepositoryPreflight({
      worktreeRoot: fx.worktreeRoot,
      runGit: async (args) => ({ stdout: args.includes("rev-list") ? "" : "", stderr: "" }),
    });

    const result = await preflight.pruneWorktrees({ finishedTaskIds: [task.id], retainTaskIds: [], maxAgeMs: WEEK_MS });

    assert.deepEqual(result.removed, []);
    assert.equal(result.skipped.length, 1);
    assert.equal(await present(task.workspace.repositories[0].path), true);
  } finally {
    await fx.close();
  }
});

test("one clone that cannot be checked does not stop the rest of the sweep", async () => {
  const fx = await fixture();
  try {
    const options = {
      registryPath: fx.registryPath,
      projectRoot: fx.projectRoot,
      worktreeRoot: fx.worktreeRoot,
      validateRemote: () => true,
    };
    const setup = new RepositoryPreflight(options);
    const broken = await preparedTask(setup, "STW-TEST-0114");
    const healthy = await preparedTask(setup, "STW-TEST-0115");
    class FlakyPreflight extends RepositoryPreflight {
      async unsafeToRemove(clonePath) {
        if (clonePath.includes("stw-test-0114")) throw new Error("EBUSY: resource busy");
        return super.unsafeToRemove(clonePath);
      }
    }

    const result = await new FlakyPreflight(options).pruneWorktrees({
      finishedTaskIds: [broken.id, healthy.id],
      retainTaskIds: [],
      maxAgeMs: WEEK_MS,
    });

    assert.deepEqual(result.removed, [healthy.workspace.repositories[0].path]);
    assert.equal(result.skipped.length, 1);
    assert.match(result.skipped[0].reason, /EBUSY/);
  } finally {
    await fx.close();
  }
});

test('approval content digest detects edits beyond previews and inside untracked files', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'steward-approval-tree-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await git(['init', dir]);
  await commit(dir, 'base', 'README.md', 'base\n');
  const { stdout } = await git(['-C', dir, 'rev-parse', 'HEAD']);
  const task = { workspace: { status: 'prepared', repositories: [{ repo: 'Org/Repo', path: dir, baseSha: stdout.trim() }] } };
  const preflight = new RepositoryPreflight({});
  await writeFile(path.join(dir, 'README.md'), 'A'.repeat(12000) + 'one');
  await writeFile(path.join(dir, 'new.md'), 'one');
  const first = await preflight.publicationDigest(task);
  await writeFile(path.join(dir, 'README.md'), 'A'.repeat(12000) + 'two');
  const second = await preflight.publicationDigest(task);
  assert.notEqual(first, second);
  await writeFile(path.join(dir, 'new.md'), 'two');
  assert.notEqual(second, await preflight.publicationDigest(task));
});
