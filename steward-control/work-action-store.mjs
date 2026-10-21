import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

function emptyState() {
  return { schemaVersion: 1, receipts: {} };
}

export class WorkActionStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.state = emptyState();
    this.serial = Promise.resolve();
  }

  async load() {
    try {
      const parsed = JSON.parse(await readFile(this.filePath, "utf8"));
      this.state = {
        ...emptyState(),
        ...parsed,
        schemaVersion: 1,
        receipts: parsed.receipts || {},
      };
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    return this.state;
  }

  get(actionId) {
    return this.state.receipts[actionId] || null;
  }

  list() {
    return Object.values(this.state.receipts).sort((left, right) =>
      String(right.updatedAt || right.requestedAt || "").localeCompare(
        String(left.updatedAt || left.requestedAt || ""),
      ),
    );
  }

  async transaction(change) {
    const run = async () => {
      const result = await change(this.state);
      await this.persist();
      return result;
    };
    this.serial = this.serial.then(run, run);
    return this.serial;
  }

  async persist() {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(this.state, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(temporary, this.filePath);
  }
}
