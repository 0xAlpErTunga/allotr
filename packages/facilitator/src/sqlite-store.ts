// SQLite implementation of SettlementStore. Node's own node:sqlite module; no extra dependency.
// Records stay in the file even if the service restarts, so half-finished settlements aren't forgotten.

import { paidBefore, type LossHistory } from "./loss-budget.ts";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { Address, Hex } from "viem";
import { bindDatabaseNetwork, type NetworkInfo } from "@allotrxyz/shared";
import type { RevertedSettlement, SettlementRecord, SettlementStatus, SettlementStore } from "./ports.ts";
import type { RevertStore } from "./reverts.ts";

type Row = {
  key: string; network: string; payer: string; pay_to: string; asset: string; amount: string;
  status: string; tx_hash: string | null; error_reason: string | null; error_message: string | null; owner: string | null; updated_s: number | null;
};

/** The key of a payment we send ourselves: "payer:nonce" (one through Circle Gateway begins with "gateway:"). */
const SENT_BY_US = /^0x[0-9a-f]{40}:/;

export class SqliteSettlementStore implements SettlementStore, RevertStore {
  #db: DatabaseSync;

  /** `network`: ties the file to one network (a settlements file is never reused on another chain). */
  constructor(path: string, opts: { network?: NetworkInfo } = {}) {
    this.#db = new DatabaseSync(path);
    try {
      this.#init(path, opts.network);
    } catch (e) {
      this.#db.close(); // a refused database must not stay open (on Windows an open file can't be deleted or replaced)
      throw e;
    }
  }

  #init(path: string, network?: NetworkInfo) {
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;               -- a transaction's hash is on the disk before the transaction is sent
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS settlements (
        key           TEXT PRIMARY KEY,          -- payer:nonce (one check = one row)
        network       TEXT NOT NULL,
        payer         TEXT NOT NULL,
        pay_to        TEXT NOT NULL,
        asset         TEXT NOT NULL,
        amount        TEXT NOT NULL,
        status        TEXT NOT NULL,             -- submitting | pending | success | failed
        tx_hash       TEXT,
        error_reason  TEXT,
        error_message TEXT,
        created_at    TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS settlement_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      -- Transactions that reverted and what they cost us. An earlier version of this code doesn't know the table and leaves it alone.
      CREATE TABLE IF NOT EXISTS settlement_reverts (
        tx_hash  TEXT PRIMARY KEY,
        payer    TEXT NOT NULL,
        owner    TEXT,                           -- who handed the check in (as in settlements.owner)
        gas_wei  TEXT NOT NULL,
        at       INTEGER NOT NULL                -- unix seconds, when it was recorded
      );
      -- Those of them that weren't their payer's doing: somebody else's transaction had paid the seller with the same check. On its own, because
      -- it can be learned before the revert itself is written down (and an earlier version leaves it alone).
      CREATE TABLE IF NOT EXISTS settlement_outside (tx_hash TEXT PRIMARY KEY);
      CREATE INDEX IF NOT EXISTS settlements_unsent ON settlements (updated_at) WHERE status = 'failed' AND tx_hash IS NULL;
      CREATE INDEX IF NOT EXISTS settlement_reverts_at ON settlement_reverts (at);
      CREATE INDEX IF NOT EXISTS settlement_reverts_payer ON settlement_reverts (payer COLLATE NOCASE);
    `);
    // Who handed the check in. Rows from before have none; an earlier version of this code doesn't read or write the column.
    if (!(this.#db.prepare("PRAGMA table_info(settlements)").all() as { name: string }[]).some((c) => c.name === "owner"))
      this.#db.exec("ALTER TABLE settlements ADD COLUMN owner TEXT");
    if (network) {
      const meta = this.#db.prepare("SELECT value FROM settlement_meta WHERE key = 'network'").get() as { value: string } | undefined;
      bindDatabaseNetwork({
        stored: meta?.value, current: network, what: `The settlements database (${path})`,
        hasData: !!this.#db.prepare("SELECT 1 FROM settlements LIMIT 1").get(),
        save: (k) => this.#db.prepare("INSERT INTO settlement_meta (key, value) VALUES ('network', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(k),
      });
    }
  }

  // Each statement is prepared once and kept: the same few run for every payment, and reading their text again cost more than some of them.
  #kept = new Map<string, StatementSync>();
  #sql(text: string): StatementSync {
    let s = this.#kept.get(text);
    if (!s) this.#kept.set(text, (s = this.#db.prepare(text)));
    return s;
  }

  /**
   * A write that needn't be on the disk before we go on: a power cut may take it back, a crash of the process can't. Only for steps whose
   * loss changes nothing (see where it is used). The next ordinary write puts it on the disk too, in order: what is lost is always the end.
   */
  #light<T>(write: () => T): T {
    this.#db.exec("PRAGMA synchronous = NORMAL");
    try {
      return write();
    } finally {
      this.#db.exec("PRAGMA synchronous = FULL");
    }
  }

  async get(key: string): Promise<SettlementRecord | undefined> {
    const row = this.#sql("SELECT *, CAST(strftime('%s', updated_at) AS INTEGER) AS updated_s FROM settlements WHERE key = ?").get(key) as Row | undefined;
    return row ? fromRow(row) : undefined;
  }

  // Atomic claim with a single SQL statement: insert the row if missing; if present, overwrite ONLY if it's "failed".
  // A failed check never moved money, so its nonce may come back with new terms: the row takes the NEW terms (reconcile and
  // the receipt check compare against them).
  // Even if two requests arrive at once, SQLite serializes them and only one gets the "changed" result.
  async claim(r: SettlementRecord): Promise<boolean> {
    // Light: nothing has been sent for this claim yet, and saving the hash (always before sending) puts the claim on the disk with it.
    // Not for a Circle Gateway payment: it has no hash to save first, the claim is all we would know about it.
    const onChain = SENT_BY_US.test(r.key);
    const write = () => this.#sql(`
        INSERT INTO settlements (key, network, payer, pay_to, asset, amount, status, owner)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          network = excluded.network, payer = excluded.payer, pay_to = excluded.pay_to, asset = excluded.asset,
          amount = excluded.amount, owner = excluded.owner,
          status = excluded.status, tx_hash = NULL, error_reason = NULL, error_message = NULL,
          updated_at = datetime('now')
        WHERE settlements.status = 'failed'
      `)
      .run(r.key, r.network, r.payer, r.payTo, r.asset, r.amount, r.status, r.owner ?? null);
    const result = onChain ? this.#light(write) : write();
    return Number(result.changes) === 1;
  }

  async update(key: string, patch: Partial<Omit<SettlementRecord, "key">>): Promise<void> {
    this.#write(key, patch);
  }

  // Single UPDATE … WHERE status = ?: SQLite serializes concurrent writers, so only one request sees "changed".
  async transition(key: string, from: SettlementStatus, patch: Partial<Omit<SettlementRecord, "key">>, owner?: string, txHash?: string): Promise<boolean> {
    return this.#write(key, patch, from, owner, txHash);
  }

  #write(key: string, patch: Partial<Omit<SettlementRecord, "key">>, from?: SettlementStatus, owner?: string, txHash?: string): boolean {
    const columns: Record<string, string> = {
      status: "status", txHash: "tx_hash", errorReason: "error_reason", errorMessage: "error_message",
    };
    const sets: string[] = [];
    const values: (string | null)[] = [];
    for (const [field, column] of Object.entries(columns)) {
      if (field in patch) {
        sets.push(`${column} = ?`);
        values.push((patch as Record<string, string | undefined>)[field] ?? null);
      }
    }
    if (!sets.length) return false;
    // A failed check belongs to nobody (also for an earlier version, whose next claim would leave the column as it is)
    if (patch.status === "failed") sets.push("owner = NULL");
    const where = `key = ?${from ? " AND status = ?" : ""}${owner !== undefined ? " AND (owner IS NULL OR owner = ?)" : ""}${txHash !== undefined ? " AND tx_hash = ?" : ""}`;
    const args = [key, ...(from ? [from] : []), ...(owner !== undefined ? [owner] : []), ...(txHash !== undefined ? [txHash] : [])];
    const write = () => this.#sql(`UPDATE settlements SET ${sets.join(", ")}, updated_at = datetime('now') WHERE ${where}`).run(...values, ...args);
    // Light: "pending" only says that the chain is being asked now. Lost, the record says "submitting" with the hash saved before sending, as if
    // the process had ended right before this write, and the chain is asked again. The hash itself and every final state are ordinary writes.
    const result = from === "submitting" && patch.status === "pending" && patch.txHash && !patch.errorMessage ? this.#light(write) : write();
    return Number(result.changes) === 1;
  }

  addRevert(r: RevertedSettlement, at: number): boolean {
    const result = this.#sql("INSERT OR IGNORE INTO settlement_reverts (tx_hash, payer, owner, gas_wei, at) VALUES (?, ?, ?, ?, ?)")
      .run(r.txHash.toLowerCase(), r.payer, r.owner ?? null, r.gasCostWei.toString(), at);
    return Number(result.changes) === 1;
  }

  /** This reverted transaction wasn't its payer's doing. */
  addOutside(txHash: string): void {
    this.#sql("INSERT OR IGNORE INTO settlement_outside (tx_hash) VALUES (?)").run(txHash.toLowerCase());
  }

  revertsSince(at: number): RevertedSettlement[] {
    const rows = this.#sql("SELECT * FROM settlement_reverts WHERE at > ? ORDER BY at").all(at) as { tx_hash: string; payer: string; owner: string | null; gas_wei: string }[];
    return rows.map((r) => ({ txHash: r.tx_hash as Hex, payer: r.payer as Address, ...(r.owner !== null && { owner: r.owner }), gasCostWei: BigInt(r.gas_wei) }));
  }

  /**
   * Forgets payments that failed without anything being sent, last touched before `before` (unix seconds): their check may be handed in again
   * either way, so nothing is lost with them. How many; at most `most`, so that nothing waits long.
   */
  pruneUnsent(before: number, most = 20_000): number {
    const result = this.#sql("DELETE FROM settlements WHERE key IN (SELECT key FROM settlements WHERE status = 'failed' AND tx_hash IS NULL AND updated_at < datetime(?, 'unixepoch') LIMIT ?)")
      .run(before, most);
    return Number(result.changes);
  }

  /**
   * How many of this payer's payments we sent went through, and how many failed on the chain (at most 1000 each). `outside`: how many of the
   * failed ones weren't the payer's doing; `lastReverted`: when the last of the others failed.
   */
  payments(payer: string): { paid: number; reverted: number; outside?: number; lastReverted?: number } {
    const p = payer.toLowerCase();
    // Keys are "payer:nonce" and ";" follows ":", so this reads only this payer's rows. A Circle Gateway payment has no transaction of ours.
    const paid = this.#sql("SELECT COUNT(*) AS n FROM (SELECT 1 FROM settlements WHERE key >= ? AND key < ? AND status = 'success' AND tx_hash LIKE '0x%' LIMIT 1000)").get(`${p}:`, `${p};`) as { n: number };
    const reverted = this.#sql(`
      SELECT COUNT(*) AS n, COUNT(outside) AS outside, MAX(CASE WHEN outside IS NULL THEN at END) AS last FROM (
        SELECT r.at AS at, o.tx_hash AS outside FROM settlement_reverts r LEFT JOIN settlement_outside o ON o.tx_hash = r.tx_hash
        WHERE r.payer = ? COLLATE NOCASE ORDER BY r.at DESC LIMIT 1000)
    `).get(p) as { n: number; outside: number; last: number | null };
    const outside = Number(reverted.outside);
    return { paid: Number(paid.n), reverted: Number(reverted.n), ...(outside > 0 && { outside }), ...(reverted.last !== null && { lastReverted: reverted.last * 1000 }) };
  }

  /** Since `at` (unix seconds), by who handed them in: payments we sent that went through, and what those that failed cost (`lately`: since when "lately" is; without known buyers). For the loss budget. */
  shopsSince(at: number, lately: number): LossHistory {
    const all = new Map<string, LossHistory[number]>();
    const of = (owner: string) => all.get(owner) ?? all.set(owner, { owner, paid: 0, lostWei: 0n, latelyWei: 0n }).get(owner)!;
    const paid = this.#sql("SELECT owner, COUNT(*) AS n FROM settlements WHERE status = 'success' AND owner IS NOT NULL AND tx_hash LIKE '0x%' AND updated_at > datetime(?, 'unixepoch') GROUP BY owner").all(at) as { owner: string; n: number }[];
    for (const r of paid) of(r.owner).paid = Number(r.n);
    for (const r of this.revertsSince(at)) of(r.owner ?? "").lostWei += r.gasCostWei;
    const known = new Map<string, boolean>(); // see LossBudget.spend
    const isKnown = (payer: string) => {
      if (!known.has(payer)) known.set(payer, paidBefore(this.payments(payer)));
      return known.get(payer)!;
    };
    for (const r of this.revertsSince(lately)) if (!isKnown(r.payer.toLowerCase())) of(r.owner ?? "").latelyWei += r.gasCostWei;
    return [...all.values()];
  }

  close() {
    this.#db.close();
  }
}

function fromRow(row: Row): SettlementRecord {
  return {
    key: row.key,
    network: row.network,
    payer: row.payer as SettlementRecord["payer"],
    payTo: row.pay_to as SettlementRecord["payTo"],
    asset: row.asset as SettlementRecord["asset"],
    amount: row.amount,
    status: row.status as SettlementRecord["status"],
    txHash: (row.tx_hash ?? undefined) as SettlementRecord["txHash"],
    errorReason: row.error_reason ?? undefined,
    errorMessage: row.error_message ?? undefined,
    ...(row.owner !== null && { owner: row.owner }),
    ...(row.updated_s !== null && { updatedAt: row.updated_s }),
  };
}
