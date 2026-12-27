// SQLite implementation of SettlementStore. Node's own node:sqlite module; no extra dependency.
// Records stay in the file even if the service restarts, so half-finished settlements aren't forgotten.

import { DatabaseSync } from "node:sqlite";
import type { Address, Hex } from "viem";
import { bindDatabaseNetwork, type NetworkInfo } from "@allotrxyz/shared";
import type { RevertedSettlement, SettlementRecord, SettlementStatus, SettlementStore } from "./ports.ts";
import type { RevertStore } from "./reverts.ts";

type Row = {
  key: string; network: string; payer: string; pay_to: string; asset: string; amount: string;
  status: string; tx_hash: string | null; error_reason: string | null; error_message: string | null; owner: string | null; updated_s: number | null;
};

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
      CREATE INDEX IF NOT EXISTS settlement_reverts_at ON settlement_reverts (at);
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

  async get(key: string): Promise<SettlementRecord | undefined> {
    const row = this.#db.prepare("SELECT *, CAST(strftime('%s', updated_at) AS INTEGER) AS updated_s FROM settlements WHERE key = ?").get(key) as Row | undefined;
    return row ? fromRow(row) : undefined;
  }

  // Atomic claim with a single SQL statement: insert the row if missing; if present, overwrite ONLY if it's "failed".
  // A failed check never moved money, so its nonce may come back with new terms: the row takes the NEW terms (reconcile and
  // the receipt check compare against them).
  // Even if two requests arrive at once, SQLite serializes them and only one gets the "changed" result.
  async claim(r: SettlementRecord): Promise<boolean> {
    const result = this.#db
      .prepare(`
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
    const result = this.#db.prepare(`UPDATE settlements SET ${sets.join(", ")}, updated_at = datetime('now') WHERE ${where}`).run(...values, ...args);
    return Number(result.changes) === 1;
  }

  addRevert(r: RevertedSettlement, at: number): boolean {
    const result = this.#db
      .prepare("INSERT OR IGNORE INTO settlement_reverts (tx_hash, payer, owner, gas_wei, at) VALUES (?, ?, ?, ?, ?)")
      .run(r.txHash.toLowerCase(), r.payer, r.owner ?? null, r.gasCostWei.toString(), at);
    return Number(result.changes) === 1;
  }

  revertsSince(at: number): RevertedSettlement[] {
    const rows = this.#db.prepare("SELECT * FROM settlement_reverts WHERE at > ? ORDER BY at").all(at) as { tx_hash: string; payer: string; owner: string | null; gas_wei: string }[];
    return rows.map((r) => ({ txHash: r.tx_hash as Hex, payer: r.payer as Address, ...(r.owner !== null && { owner: r.owner }), gasCostWei: BigInt(r.gas_wei) }));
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
