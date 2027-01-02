// The list and the watch's memory in SQL tables, over any SQLite that answers at once: node:sqlite (sqlite.ts), or a Durable Object's own.
// Nothing of Node in here.

import { asPaid, paidAs, type Ledger, type Signed } from "./ledger.ts";
import type { State } from "./state.ts";

/** `all`: the rows; also runs what gives none. */
export type Sql = { all(q: string, ...p: (string | number | null)[]): Record<string, unknown>[] };

const OLD = 3_600; // seconds after which one without a number, from before they were written down (0.1.0), no longer explains anything
const KEEP_SECONDS = 14 * 86_400; // much longer than a signature should be good for, and than a watch should ever be behind

export const TABLES = [
  // what: the nonce or the transaction. paid: "to:value" of an authorization. until: when it is no longer good. number: a transaction's own
  "CREATE TABLE IF NOT EXISTS selflatch_signed (wallet TEXT NOT NULL, what TEXT NOT NULL, at INTEGER NOT NULL, until INTEGER NOT NULL DEFAULT 0, paid TEXT, number INTEGER, PRIMARY KEY (wallet, what)) WITHOUT ROWID",
  "CREATE INDEX IF NOT EXISTS selflatch_signed_at ON selflatch_signed (at)",
  "CREATE TABLE IF NOT EXISTS selflatch_state (space TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (space, key)) WITHOUT ROWID",
];

/** The tables have to be there (TABLES). Each call is one statement, or a few that may be cut off between two. */
export function storeOver(sql: Sql, o: { now?: () => number; keepSeconds?: number } = {}): { ledger: Required<Ledger>; state: State } {
  const now = o.now ?? (() => Math.floor(Date.now() / 1000)), lc = (s: string) => s.toLowerCase();
  const has = (kind: string, wallet: string, what: string) => sql.all("SELECT paid FROM selflatch_signed WHERE wallet = ? AND what = ?", lc(wallet), `${kind}:${lc(what)}`)[0] as { paid: string | null } | undefined;
  const write = (kind: string, wallet: string, what: string, s?: Signed, number?: number) => {
    const key = [lc(wallet), `${kind}:${lc(what)}`] as const, until = Math.min(s?.until ?? 0, Number.MAX_SAFE_INTEGER);
    const added = sql.all("INSERT INTO selflatch_signed (wallet, what, at, until, paid, number) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING 1 AS one", ...key, now(), until, s ? paidAs(s) : null, number ?? null);
    if (added.length || !s) return;
    const before = has(kind, wallet, what)?.paid;
    if (before) sql.all("UPDATE selflatch_signed SET paid = ?, until = MAX(until, ?) WHERE wallet = ? AND what = ?", paidAs(s, before), until, ...key);
  };
  return {
    ledger: {
      signed: (wallet, nonce, s) => write("auth", wallet, nonce, s), sent: (wallet, tx, number) => write("tx", wallet, tx, undefined, number), knowsTx: (wallet, tx) => !!has("tx", wallet, tx),
      knows: (wallet, nonce) => {
        const r = has("auth", wallet, nonce);
        return r?.paid ? asPaid(r.paid) : !!r;
      },
      numbers: (wallet, from, to) => Number(sql.all("SELECT COUNT(DISTINCT CASE WHEN number >= ? AND number < ? THEN number END) + COUNT(CASE WHEN number IS NULL AND at > ? THEN 1 END) AS n FROM selflatch_signed WHERE wallet = ? AND what >= 'tx:' AND what < 'tx;'", from, to, now() - OLD, lc(wallet))[0]!.n),
      prune: (needed = now()) => {
        const before = Math.min(now(), needed) - (o.keepSeconds ?? KEEP_SECONDS);
        // A transaction has no end: one that hung for weeks can still go through, so those are kept longer
        sql.all("DELETE FROM selflatch_signed WHERE at < ? AND until < ? AND (what < 'tx:' OR what >= 'tx;' OR at < ?)", before, before, before - 90 * 86_400);
      },
    },
    state: {
      get: (space, key) => sql.all("SELECT value FROM selflatch_state WHERE space = ? AND key = ?", space, key)[0]?.value as string | undefined,
      set: (space, key, value) => void sql.all("INSERT INTO selflatch_state (space, key, value) VALUES (?, ?, ?) ON CONFLICT (space, key) DO UPDATE SET value = excluded.value", space, key, value),
      delete: (space, key) => void sql.all("DELETE FROM selflatch_state WHERE space = ? AND key = ?", space, key),
      keys: (space) => sql.all("SELECT key FROM selflatch_state WHERE space = ?", space).map((r) => r.key as string),
    },
  };
}
