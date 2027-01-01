// The list and the watch's memory in one SQLite file, with what Node has built in. Any other database does as well: see Ledger and State.

import { DatabaseSync } from "node:sqlite";
import { asPaid, paidAs, type Ledger, type Signed } from "./ledger.ts";
import type { State } from "./state.ts";

const KEEP_SECONDS = 14 * 86_400; // much longer than a signature should be good for, and than a watch should ever be behind

/** Put it on a disk that survives a restart, next to the keys' own database. */
export function openStore(path: string, o: { now?: () => number; keepSeconds?: number } = {}): { ledger: Required<Ledger>; state: State; close(): void } {
  const now = o.now ?? (() => Math.floor(Date.now() / 1000)), db = new DatabaseSync(path);
  // FULL: a power cut mustn't take back what was written before a signature went out
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;
CREATE TABLE IF NOT EXISTS selflatch_signed (wallet TEXT NOT NULL, what TEXT NOT NULL, at INTEGER NOT NULL, until INTEGER NOT NULL DEFAULT 0, paid TEXT, PRIMARY KEY (wallet, what)) WITHOUT ROWID;
-- what: the nonce or the transaction. paid: "to:value" of an authorization. until: when it is no longer good
CREATE INDEX IF NOT EXISTS selflatch_signed_at ON selflatch_signed (at);
CREATE TABLE IF NOT EXISTS selflatch_state (space TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (space, key)) WITHOUT ROWID;`);
  const add = db.prepare("INSERT OR IGNORE INTO selflatch_signed (wallet, what, at, until, paid) VALUES (?, ?, ?, ?, ?)"), find = db.prepare("SELECT paid FROM selflatch_signed WHERE wallet = ? AND what = ?");
  const more = db.prepare("UPDATE selflatch_signed SET paid = ?, until = MAX(until, ?) WHERE wallet = ? AND what = ?");
  const write = (kind: string) => (wallet: string, what: string, s?: Signed) => {
    const key = [wallet.toLowerCase(), `${kind}:${what.toLowerCase()}`] as const, until = Math.min(s?.until ?? 0, Number.MAX_SAFE_INTEGER);
    if (add.run(...key, now(), until, s ? paidAs(s) : null).changes || !s) return;
    const before = has(kind, wallet, what)?.paid;
    if (before) more.run(paidAs(s, before), until, ...key);
  };
  const has = (kind: string, wallet: string, what: string) => find.get(wallet.toLowerCase(), `${kind}:${what.toLowerCase()}`) as { paid: string | null } | undefined;
  return {
    ledger: {
      signed: write("auth"), sent: write("tx"), knowsTx: (wallet, tx) => !!has("tx", wallet, tx),
      knows: (wallet, nonce) => {
        const r = has("auth", wallet, nonce);
        return r?.paid ? asPaid(r.paid) : !!r;
      },
      prune: (needed = now()) => void db.prepare("DELETE FROM selflatch_signed WHERE at < ?1 AND until < ?1").run(Math.min(now(), needed) - (o.keepSeconds ?? KEEP_SECONDS)),
    },
    state: {
      get: (space, key) => (db.prepare("SELECT value FROM selflatch_state WHERE space = ? AND key = ?").get(space, key) as { value: string } | undefined)?.value,
      set: (space, key, value) => void db.prepare("INSERT INTO selflatch_state (space, key, value) VALUES (?, ?, ?) ON CONFLICT (space, key) DO UPDATE SET value = excluded.value").run(space, key, value),
      delete: (space, key) => void db.prepare("DELETE FROM selflatch_state WHERE space = ? AND key = ?").run(space, key),
      keys: (space) => (db.prepare("SELECT key FROM selflatch_state WHERE space = ?").all(space) as { key: string }[]).map((r) => r.key),
    },
    close: () => db.close(),
  };
}
