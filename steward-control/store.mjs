import { chmod, chown, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

function emptyState() {
  return { schemaVersion: 3, tasks: {}, eventIndex: {}, rootIndex: {}, idempotencyIndex: {} };
}

export class TaskStore {
  constructor(filePath, { sharedReadGid = null, chownFile = chown, chmodFile = chmod } = {}) {
    this.filePath = filePath;
    this.sharedReadGid = /^\d+$/.test(String(sharedReadGid ?? "")) ? Number(sharedReadGid) : null;
    this.chownFile = chownFile;
    this.chmodFile = chmodFile;
    this.state = emptyState();
    this.serial = Promise.resolve();
  }

  async grantSharedRead(filePath) {
    if (this.sharedReadGid === null) return;
    await this.chownFile(filePath, typeof process.getuid === "function" ? process.getuid() : 0, this.sharedReadGid);
    await this.chmodFile(filePath, 0o640);
  }

  async load() {
    try {
      await this.grantSharedRead(this.filePath);
      const parsed = JSON.parse(await readFile(this.filePath, "utf8"));
      this.state = {
        ...emptyState(),
        ...parsed,
        schemaVersion: 3,
        tasks: parsed.tasks || {},
        eventIndex: parsed.eventIndex || {},
        rootIndex: parsed.rootIndex || {},
        idempotencyIndex: parsed.idempotencyIndex || {},
      };
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    return this.state;
  }

  get(id) {
    return this.state.tasks[id] || null;
  }

  byEvent(eventId) {
    const taskId = this.state.eventIndex[eventId];
    return taskId ? this.get(taskId) : null;
  }

  byCommandReceipt(eventId) {
    return (
      Object.values(this.state.tasks).find((task) =>
        task.commandReceipts?.some((receipt) => receipt.eventId === eventId),
      ) || null
    );
  }

  byRoot(rootId) {
    const taskId = this.state.rootIndex[rootId];
    return taskId ? this.get(taskId) : null;
  }

  byIdempotency(key) {
    const taskId = this.state.idempotencyIndex[key];
    return taskId ? this.get(taskId) : null;
  }

  list() {
    return Object.values(this.state.tasks).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async transaction(change) {
    const run = async () => {
      const rollback = structuredClone(this.state);
      const snapshot = this.beforeTransaction?.(this.state);
      try {
        const result = await change(this.state);
        await this.beforePersist?.(this.state, snapshot);
        await this.persist();
        return result;
      } catch (error) {
        this.state = rollback;
        throw error;
      }
    };
    this.serial = this.serial.then(run, run);
    return this.serial;
  }

  async persist() {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(this.state, null, 2)}\n`, {
      encoding: "utf8",
      mode: this.sharedReadGid === null ? 0o600 : 0o640,
    });
    await this.grantSharedRead(temporary);
    await rename(temporary, this.filePath);
  }
}
