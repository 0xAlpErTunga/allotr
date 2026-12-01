// Node-specific parts (don't run in the browser): stores that keep the ledger and blocklist in a JSON file.
// That way the agent's daily spending isn't reset when it restarts (it can't get around the limit by restarting)
// and it doesn't forget the servers it blocklisted.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { LedgerEntry, LedgerStore } from "./ledger.ts";
import type { BlockRecord, BlocklistStore } from "./blocklist.ts";

export class JsonFileStore<T> {
  readonly path: string;
  constructor(path: string) {
    this.path = path;
  }

  async load(): Promise<T[]> {
    try {
      return JSON.parse(await readFile(this.path, "utf8")) as T[];
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
  }

  // Write to a temporary file first, then rename: if the write is interrupted, the old file isn't corrupted.
  async save(entries: T[]): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    await writeFile(tmp, JSON.stringify(entries, null, 2), { mode: 0o600 });
    await rename(tmp, this.path);
  }
}

export class JsonFileLedgerStore extends JsonFileStore<LedgerEntry> implements LedgerStore {}
export class JsonFileBlocklistStore extends JsonFileStore<BlockRecord> implements BlocklistStore {}
