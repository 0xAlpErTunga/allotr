// Node'a özel parçalar (tarayıcıda çalışmaz): defteri ve kara listeyi JSON dosyasında tutan depolar.
// Böylece agent yeniden başlasa da günlük harcaması sıfırlanmaz (yeniden başlatarak limiti atlatamaz)
// ve kara listeye aldığı sunucuları unutmaz.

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

  // Önce geçici dosyaya yaz, sonra adını değiştir: yazma yarıda kesilirse eski dosya bozulmaz.
  async save(entries: T[]): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    await writeFile(tmp, JSON.stringify(entries, null, 2), { mode: 0o600 });
    await rename(tmp, this.path);
  }
}

export class JsonFileLedgerStore extends JsonFileStore<LedgerEntry> implements LedgerStore {}
export class JsonFileBlocklistStore extends JsonFileStore<BlockRecord> implements BlocklistStore {}
