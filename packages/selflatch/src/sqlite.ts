// The list and the watch's memory in one SQLite file, with what Node has built in. Any other database does as well: see Ledger and State, or
// storeOver() of selflatch/store for another SQLite.

import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { Ledger } from "./ledger.ts";
import type { State } from "./state.ts";
import { storeOver, TABLES } from "./store.ts";

/** Put it on a disk that survives a restart, next to the keys' own database. */
export function openStore(path: string, o: { now?: () => number; keepSeconds?: number } = {}): { ledger: Required<Ledger>; state: State; close(): void } {
  const db = new DatabaseSync(path), ready = new Map<string, StatementSync>();
  const prepare = () => {
    // FULL: a power cut mustn't take back what was written before a signature went out
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
    for (const t of TABLES) db.exec(t);
    if (!(db.prepare("PRAGMA table_info(selflatch_signed)").all() as { name: string }[]).some((c) => c.name === "number")) db.exec("ALTER TABLE selflatch_signed ADD COLUMN number INTEGER"); // from before 0.2
  };
  for (let left = 50; ; left--) { // several processes that start at the same moment
    try {
      prepare();
      break;
    } catch (e) {
      if (!left || !/locked|busy|duplicate column/i.test(String((e as Error)?.message))) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 + Math.random() * 100);
    }
  }
  const all = (q: string, ...p: (string | number | null)[]) => {
    let s = ready.get(q);
    if (!s) ready.set(q, (s = db.prepare(q)));
    return s.all(...p) as Record<string, unknown>[];
  };
  return { ...storeOver({ all }, o), close: () => db.close() };
}
