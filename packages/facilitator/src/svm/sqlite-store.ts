// SQLite implementation of SvmSettlementStore. Its own tables, so it can live in the same file as the EVM settlements: there
// addresses are normalized, here their exact case is part of them.

import { DatabaseSync } from "node:sqlite";
import { SVM_ERR, type SolAddress, type SvmNetworkInfo } from "@allotrxyz/shared";
import type { SvmSent, SvmSettlementRecord, SvmSettlementStore, SvmStatus, SvmTerms } from "./ports.ts";

type Row = {
  key: string; network: string; payer: string; pay_to: string; asset: string; amount: string; status: string; claim: number;
  signature: string | null; raw_transaction: string | null; signed_at_slot: number | null; expires_at_height: number | null; error_reason: string | null; error_message: string | null; updated_at: number;
};

export class SqliteSvmSettlementStore implements SvmSettlementStore {
  #db: DatabaseSync;
  readonly #now: () => number;

  /** The file is tied to one Solana network: test and real settlements never share it. */
  constructor(path: string, opts: { network: Pick<SvmNetworkInfo, "key">; now?: () => number }) {
    this.#now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.#db = new DatabaseSync(path);
    try {
      this.#init(path, opts.network.key);
    } catch (e) {
      this.#db.close();
      throw e;
    }
  }

  #init(path: string, network: string) {
    // synchronous = FULL: a record must survive a power cut before its transaction is broadcast (WAL's usual NORMAL may lose the
    // last commits).
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS svm_settlements (
        key               TEXT PRIMARY KEY,   -- svm:<network>:<sha-256 of the message>
        network           TEXT NOT NULL,
        payer             TEXT NOT NULL,      -- addresses exactly as written: case matters
        pay_to            TEXT NOT NULL,
        asset             TEXT NOT NULL,
        amount            TEXT NOT NULL,
        status            TEXT NOT NULL,      -- submitting | pending | landed | success | failed
        claim             INTEGER NOT NULL,
        signature         TEXT,               -- these four are written before the first broadcast
        raw_transaction   TEXT,
        signed_at_slot    INTEGER,
        expires_at_height INTEGER,
        error_reason      TEXT,
        error_message     TEXT,
        created_at        INTEGER NOT NULL,
        updated_at        INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS svm_settlements_open ON svm_settlements (payer) WHERE status IN ('submitting', 'pending');
      CREATE INDEX IF NOT EXISTS svm_settlements_failed ON svm_settlements (payer, updated_at) WHERE status = 'failed';
      CREATE TABLE IF NOT EXISTS svm_settlement_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT OR IGNORE INTO svm_settlement_meta VALUES ('claims', '0');
    `);
    this.#db.prepare("INSERT OR IGNORE INTO svm_settlement_meta VALUES ('network', ?)").run(network);
    const { value } = this.#db.prepare("SELECT value FROM svm_settlement_meta WHERE key = 'network'").get() as { value: string };
    if (value !== network) throw new Error(`The Solana settlements in ${path} belong to the "${value}" network, but this service runs on "${network}". Use another file.`);
  }

  async get(key: string) {
    const row = this.#db.prepare("SELECT * FROM svm_settlements WHERE key = ?").get(key) as Row | undefined;
    return row && fromRow(row);
  }

  async claim(t: SvmTerms, staleSeconds: number) {
    // One transaction: the counter and the row move together, and two processes can't get the same number.
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const { claim } = this.#db.prepare("UPDATE svm_settlement_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'claims' RETURNING CAST(value AS INTEGER) AS claim").get() as { claim: number };
      const now = this.#now();
      const r = this.#db
        .prepare(`
          INSERT INTO svm_settlements (key, network, payer, pay_to, asset, amount, status, claim, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 'submitting', ?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET claim = excluded.claim, updated_at = excluded.updated_at
          WHERE svm_settlements.status = 'submitting' AND svm_settlements.updated_at <= ?
        `)
        .run(t.key, t.network, t.payer, t.payTo, t.asset, t.amount, claim, now, now, now - staleSeconds);
      this.#db.exec("COMMIT");
      return Number(r.changes) === 1 ? claim : null;
    } catch (e) {
      this.#db.exec("ROLLBACK");
      throw e;
    }
  }

  async release(key: string, claim: number) {
    this.#db.prepare("DELETE FROM svm_settlements WHERE key = ? AND claim = ? AND status = 'submitting'").run(key, claim);
  }

  async sent(key: string, claim: number, s: SvmSent) {
    const r = this.#db
      .prepare("UPDATE svm_settlements SET status = 'pending', signature = ?, raw_transaction = ?, signed_at_slot = ?, expires_at_height = ?, updated_at = ? WHERE key = ? AND claim = ? AND status = 'submitting'")
      .run(s.signature, s.rawTransaction, s.signedAtSlot, s.expiresAtHeight, this.#now(), key, claim);
    return Number(r.changes) === 1;
  }

  async transition(key: string, from: SvmStatus, to: { status: SvmStatus; errorReason?: string; errorMessage?: string }) {
    const r = this.#db
      .prepare("UPDATE svm_settlements SET status = ?, error_reason = ?, error_message = ?, updated_at = ? WHERE key = ? AND status = ?")
      .run(to.status, to.errorReason ?? null, to.errorMessage ?? null, this.#now(), key, from);
    return Number(r.changes) === 1;
  }

  async open(payer?: SolAddress) {
    const sql = `SELECT * FROM svm_settlements WHERE status IN ('submitting', 'pending') ${payer ? "AND payer = ?" : ""} ORDER BY claim`;
    return (this.#db.prepare(sql).all(...(payer ? [payer] : [])) as Row[]).map(fromRow);
  }

  async onChainFailures(payer: SolAddress, since: number) {
    const rows = this.#db.prepare("SELECT updated_at AS t FROM svm_settlements WHERE status = 'failed' AND payer = ? AND updated_at >= ? AND error_reason = ? ORDER BY updated_at").all(payer, since, SVM_ERR.txFailed);
    return (rows as { t: number }[]).map((r) => r.t);
  }

  close() {
    this.#db.close();
  }
}

function fromRow(r: Row): SvmSettlementRecord {
  return {
    key: r.key, network: r.network, payer: r.payer as SolAddress, payTo: r.pay_to as SolAddress, asset: r.asset as SolAddress, amount: r.amount,
    status: r.status as SvmStatus, claim: r.claim, updatedAt: r.updated_at,
    ...(r.signature !== null && { signature: r.signature }),
    ...(r.raw_transaction !== null && { rawTransaction: r.raw_transaction }),
    ...(r.signed_at_slot !== null && { signedAtSlot: BigInt(r.signed_at_slot) }),
    ...(r.expires_at_height !== null && { expiresAtHeight: BigInt(r.expires_at_height) }),
    ...(r.error_reason !== null && { errorReason: r.error_reason }),
    ...(r.error_message !== null && { errorMessage: r.error_message }),
  };
}
