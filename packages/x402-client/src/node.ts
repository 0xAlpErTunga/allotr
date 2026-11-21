// Node'a özel parçalar (tarayıcıda çalışmaz): defteri JSON dosyasında tutan depo.
// Böylece agent yeniden başlasa da günlük harcaması sıfırlanmaz (yeniden başlatarak limiti atlatamaz).

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { LedgerEntry, LedgerStore } from "./ledger.ts";

export class JsonFileLedgerStore implements LedgerStore {
  readonly path: string;
  constructor(path: string) {
    this.path = path;
  }

  async load(): Promise<LedgerEntry[]> {
    try {
      return JSON.parse(await readFile(this.path, "utf8")) as LedgerEntry[];
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
  }

  // Önce geçici dosyaya yaz, sonra adını değiştir: yazma yarıda kesilirse eski dosya bozulmaz.
  async save(entries: LedgerEntry[]): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    await writeFile(tmp, JSON.stringify(entries, null, 2), { mode: 0o600 });
    await rename(tmp, this.path);
  }
}
