import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

async function readJson(file, fallback) {
  try { return JSON.parse(await readFile(file, "utf8")); } catch (error) {
    if (error.code === "ENOENT") return structuredClone(fallback);
    throw error;
  }
}

async function atomicJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
}

export class IntelligenceStore {
  constructor(root, { retainGenerations = 10 } = {}) {
    this.root = root;
    this.retainGenerations = retainGenerations;
    this.stateFile = path.join(root, "state.json");
    this.state = { version: 2, repositories: {}, sources: {}, events: {}, queue: [], stats: {} };
    this.writeChain = Promise.resolve();
  }

  async load() {
    await mkdir(path.join(this.root, "generations"), { recursive: true });
    this.state = await readJson(this.stateFile, this.state);
    this.state.repositories ||= {};
    this.state.sources ||= {};
    this.state.events ||= {};
    this.state.queue ||= [];
    this.state.stats ||= {};
    for (const event of Object.values(this.state.events)) {
      if (event.status === "running") event.status = "queued";
    }
    this.state.queue = [...new Set([
      ...this.state.queue,
      ...Object.entries(this.state.events).filter(([, event]) => event.status === "queued").map(([id]) => id),
    ])];
    await this.save();
  }

  async save() {
    const snapshot = structuredClone(this.state);
    this.writeChain = this.writeChain.then(() => atomicJson(this.stateFile, snapshot));
    return this.writeChain;
  }

  repository(repo) { return this.state.repositories[repo] || null; }
  source(sourceId) { return this.state.sources[sourceId] || null; }

  async setRepository(repo, patch) {
    this.state.repositories[repo] = { ...(this.state.repositories[repo] || {}), ...patch };
    await this.save();
    return this.state.repositories[repo];
  }

  async enqueue(id, event) {
    if (this.state.events[id]) return { duplicate: true, event: this.state.events[id] };
    this.state.events[id] = { ...event, id, status: "queued", receivedAt: new Date().toISOString(), attempts: 0 };
    this.state.queue.push(id);
    await this.save();
    return { duplicate: false, event: this.state.events[id] };
  }

  async claim() {
    while (this.state.queue.length) {
      const id = this.state.queue.shift();
      const event = this.state.events[id];
      if (!event || event.status !== "queued") continue;
      event.status = "running";
      event.startedAt = new Date().toISOString();
      event.attempts = Number(event.attempts || 0) + 1;
      await this.save();
      return event;
    }
    return null;
  }

  async finishEvent(id, status, detail = {}) {
    const event = this.state.events[id];
    if (!event) return;
    Object.assign(event, detail, { status, finishedAt: new Date().toISOString() });
    await this.save();
  }

  generationFile(repo, sha) {
    return path.join(this.root, "generations", repo.replace("/", "__"), `${sha}.json`);
  }

  sourceFile(sourceId, snapshotId) {
    return path.join(this.root, "sources", sourceId, `${snapshotId}.json`);
  }

  async loadSourceSnapshot(sourceId, snapshotId = "") {
    const target = snapshotId || this.source(sourceId)?.snapshotId;
    if (!target) return null;
    return readJson(this.sourceFile(sourceId, target), null);
  }

  async publishSource(snapshot) {
    const file = this.sourceFile(snapshot.sourceId, snapshot.snapshotId);
    await atomicJson(file, snapshot);
    const previous = this.state.sources[snapshot.sourceId];
    const preservePrevious = !snapshot.complete
      && previous?.status === "current"
      && new Date(previous.expiresAt).getTime() > Date.now();
    const next = {
      sourceId: snapshot.sourceId,
      kind: snapshot.kind,
      environment: snapshot.environment,
      producer: snapshot.producer,
      sourceUrl: snapshot.sourceUrl,
      snapshotId: snapshot.snapshotId,
      checksum: snapshot.checksum,
      capturedAt: snapshot.capturedAt,
      expiresAt: snapshot.expiresAt,
      counts: { facts: snapshot.facts.length, documents: snapshot.documents.length },
      status: snapshot.complete ? "current" : "incomplete",
      error: snapshot.complete ? "" : "collector reported incomplete coverage",
    };
    this.state.sources[snapshot.sourceId] = preservePrevious ? {
      ...previous,
      lastAttemptAt: snapshot.capturedAt,
      lastAttemptStatus: "incomplete",
      lastAttemptSnapshotId: snapshot.snapshotId,
      lastAttemptError: "collector reported incomplete coverage",
    } : next;
    await this.save();
    const directory = path.dirname(file);
    const files = (await readdir(directory)).filter((name) => name.endsWith(".json"));
    if (files.length > this.retainGenerations) {
      const detailed = await Promise.all(files.map(async (name) => ({ name, stat: await import("node:fs/promises").then(({ stat }) => stat(path.join(directory, name))) })));
      detailed.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
      for (const old of detailed.slice(this.retainGenerations)) await rm(path.join(directory, old.name), { force: true });
    }
    return this.state.sources[snapshot.sourceId];
  }

  // maxBytes bounds the per-request parse: a generation file is read into one string and expanded by
  // JSON.parse into an object tree several times its size, so oversized files are refused up front.
  async loadGeneration(repo, sha, { maxBytes = Infinity } = {}) {
    if (!sha) return null;
    const file = this.generationFile(repo, sha);
    if (Number.isFinite(maxBytes)) {
      const size = await stat(file).then((info) => info.size, () => 0);
      if (size > maxBytes) throw Object.assign(new Error(`generation for ${repo} is ${size} bytes, over the ${maxBytes} byte query limit`), { code: "GENERATION_TOO_LARGE", size });
    }
    return readJson(file, null);
  }

  async publish(repo, generation) {
    const file = this.generationFile(repo, generation.sha);
    await atomicJson(file, generation);
    await this.setRepository(repo, {
      indexedSha: generation.sha,
      generation: generation.generation,
      status: "current",
      indexedAt: generation.indexedAt,
      indexVersion: generation.indexVersion,
      error: "",
      counts: generation.counts,
    });
    const directory = path.dirname(file);
    const files = (await readdir(directory)).filter((name) => name.endsWith(".json"));
    if (files.length > this.retainGenerations) {
      const detailed = await Promise.all(files.map(async (name) => ({
        name,
        stat: await import("node:fs/promises").then(({ stat }) => stat(path.join(directory, name))),
      })));
      detailed.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
      for (const old of detailed.slice(this.retainGenerations)) await rm(path.join(directory, old.name), { force: true });
    }
  }
}
