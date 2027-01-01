// The hosted facilitator's ledger: API keys, allowed payTo addresses, settlement fees.
//
// In production it lives in the SAME file as the hosted account database (mcp-hosted.db): the panel (MCP service) creates keys
// and reads the ledger, the facilitator process verifies keys and writes fees. The two processes share one file in WAL mode.
// Therefore:
//   - tables are prefixed `fac_`; the MCP's schema isn't touched,
//   - the schema version is NOT in PRAGMA user_version (which the MCP uses) but in its own `fac_meta` table,
//   - busy_timeout: briefly wait while the other process writes (instead of SQLITE_BUSY).
//
// Secret values are stored only as SHA-256 (the key itself is shown once, then unknown).
// Amounts are stored as µUSDC (6 decimals) TEXT, sums are done in bigint.

import { createHash, randomBytes } from "node:crypto";
import { SellerBlocks } from "./blocks.ts";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { getAddress, isAddress, type Address, type Hex } from "viem";
import { bindDatabaseNetwork, type NetworkInfo } from "@allotrxyz/shared";
import { saleShare, type SellFeePolicy } from "./fee.ts";

/** A page cursor of `queryCharges`: time + the row's id, a transaction hash or Circle's transfer id (a UUID). */
export const CHARGE_CURSOR = /^(\d{1,12}):(0x[0-9a-fA-F]{64}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[1-9A-HJ-NP-Za-km-z]{80,90})$/;

// Rows this version can price and collect: 0x… hashes and Circle's transfer ids. A newer version may have written payments of
// another network into the same file (their ids are base58: never "0x", never a "-"); they are listed, and otherwise left to it.
const KNOWN = "(tx_hash GLOB '0x*' OR tx_hash GLOB '*-*')";

export const BILLING_SCHEMA_VERSION = 4;
export type RejectionCode = "fee_credit_insufficient" | "pay_to_not_allowed" | "settlement_failed";
export type Rejection = { at: number; code: RejectionCode; payTo: string; amount: string; detail: string };
const REJECTION_KEEP = 50;

/** Test network keys are `alk_test_`, mainnet keys `alk_live_` (so a key's network is visible at a glance). */
export const KEY_PREFIX = "alk_test_";
export const LIVE_KEY_PREFIX = "alk_live_";
/** The key prefix for a network: `alk_live_` only on a mainnet. */
export const keyPrefixFor = (network?: Pick<NetworkInfo, "testnet">) => (network && !network.testnet ? LIVE_KEY_PREFIX : KEY_PREFIX);

/** `sell`: made for the sell proxy (selling without code) and only ever held there; its settlements also owe our share of the sale. */
export type ApiKey = { id: string; account: string; name: string; prefix: string; createdAt: number; lastUsedAt?: number; revokedAt?: number; sell?: true };

/** What a seller without code pays us per sale. The intro rate runs from the first paid sale; its end is fixed then and never moves. */
export type SellTerms = { intro: boolean; firstSaleAt?: number; introUntil?: number };

/** `priceSource` of a Circle Gateway payment's fee row: no gas behind it, its `txHash` is Circle's transfer id (a UUID). */
export const GATEWAY_SOURCE = "gateway";

export type Charge = {
  txHash: Hex; // the settlement's transaction; for a Circle Gateway payment, Circle's transfer id
  account: string;
  keyId: string;
  payer: Address;
  payTo: Address;
  amount: string; // settled payment (µUSDC)
  createdAt: number;
  // Filled in once the fee is computed (receipt + price); absent until then.
  gasUsed?: string;
  gasPrice?: string;
  l1Fee?: string;
  ethUsd?: string; // 8 decimals
  priceSource?: string;
  fee?: string; // µUSDC, our whole fee (with `share`)
  share?: string; // the part of it that is our share of a sale made without code (known at once, before the rest)
  shareBps?: number; // the rate it was computed with
  feeError?: string; // the error from the last calculation attempt (retried)
  collectionId?: string; // the collection covering this fee (the fee counts as unpaid until it succeeds)
  notifiedAt?: number; // settlement.succeeded webhook event written
};

/** The SpendController grant a seller gave the fee collector. A grant is linked to a single account. */
export type FeeGrant = { account: string; grantId: bigint; owner: Address; addedAt: number };

/**
 * Batch collection. States:
 *   pending → transaction not sent yet (or the process crashed after sending, before writing the hash)
 *   sent    → transaction sent, waiting for the receipt
 *   success → money collected; the fees it covers are paid
 *   failed  → transaction not sent or failed on-chain; fees released (they go into the next collection)
 *   unknown → outcome couldn't be determined (crash without a hash): fees stay LINKED, not collected again (better to
 *             under-collect than collect twice). Reviewed by hand.
 */
export type CollectionStatus = "pending" | "sent" | "success" | "failed" | "unknown";
export type Collection = {
  id: string; account: string; grantId: bigint; amount: bigint; status: CollectionStatus;
  txHash?: Hex; error?: string; createdAt: number; updatedAt: number;
};

export type WebhookEndpoint = {
  id: string; account: string; url: string; events: string[]; secretEnc: string; createdAt: number;
  disabledAt?: number; failingSince?: number;
};
export type WebhookDeliveryStatus = "pending" | "success" | "failed";
export type WebhookDelivery = {
  eventId: string; endpointId: string; type: string; status: WebhookDeliveryStatus; attempts: number; nextAt: number;
  lastStatus?: number; lastError?: string; deliveredAt?: number; createdAt: number;
};
type EndpointRow = { id: string; account: string; url: string; events: string; secret_enc: string; created_at: number; disabled_at: number | null; failing_since: number | null };
const endpointFromRow = (r: EndpointRow): WebhookEndpoint => ({
  id: r.id, account: r.account, url: r.url, events: r.events.split(",").filter(Boolean), secretEnc: r.secret_enc, createdAt: r.created_at,
  ...(r.disabled_at !== null && { disabledAt: r.disabled_at }), ...(r.failing_since !== null && { failingSince: r.failing_since }),
});
type DeliveryRow = {
  event_id: string; endpoint_id: string; type: string; status: string; attempts: number; next_at: number; last_status: number | null;
  last_error: string | null; delivered_at: number | null; created_at: number;
};
const deliveryFromRow = (r: DeliveryRow): WebhookDelivery => ({
  eventId: r.event_id, endpointId: r.endpoint_id, type: r.type, status: r.status as WebhookDeliveryStatus, attempts: r.attempts, nextAt: r.next_at,
  ...(r.last_status !== null && { lastStatus: r.last_status }), ...(r.last_error !== null && { lastError: r.last_error }),
  ...(r.delivered_at !== null && { deliveredAt: r.delivered_at }), createdAt: r.created_at,
});

export const hashSecret = (secret: string) => createHash("sha256").update(secret).digest("hex");

type KeyRow = { id: string; account: string; name: string; prefix: string; created_at: number; last_used_at: number | null; revoked_at: number | null; kind: string | null };
/** Settlement list filter: time range (unix s, inclusive), payment address, fee collected or not. */
export type ChargeFilter = { from?: number; to?: number; payTo?: string; status?: "paid" | "unpaid" };
function chargeWhere(account: string, f: ChargeFilter): { where: string; args: (string | number)[] } {
  const parts = ["ch.account = ?"];
  const args: (string | number)[] = [account];
  if (f.from !== undefined) parts.push("ch.created_at >= ?"), args.push(f.from);
  if (f.to !== undefined) parts.push("ch.created_at <= ?"), args.push(f.to);
  if (f.payTo) parts.push("lower(ch.pay_to) = lower(?)"), args.push(f.payTo);
  if (f.status === "paid") parts.push("co.status = 'success'");
  else if (f.status === "unpaid") parts.push("(co.status IS NULL OR co.status <> 'success')");
  return { where: parts.join(" AND "), args };
}

type ChargeRow = {
  tx_hash: string; account: string; key_id: string; payer: string; pay_to: string; amount: string; created_at: number;
  gas_used: string | null; gas_price: string | null; l1_fee: string | null; eth_usd: string | null; price_source: string | null;
  fee: string | null; fee_error: string | null; collection_id: string | null; notified_at?: number | null; share?: string | null; share_bps?: number | null;
};
type CollectionRow = {
  id: string; account: string; grant_id: string; amount: string; status: string; tx_hash: string | null; error: string | null;
  created_at: number; updated_at: number;
};
const collectionFromRow = (r: CollectionRow): Collection => ({
  id: r.id, account: r.account, grantId: BigInt(r.grant_id), amount: BigInt(r.amount), status: r.status as CollectionStatus,
  ...(r.tx_hash !== null && { txHash: r.tx_hash as Hex }), ...(r.error !== null && { error: r.error }),
  createdAt: r.created_at, updatedAt: r.updated_at,
});

const keyFromRow = (r: KeyRow): ApiKey => ({
  id: r.id, account: r.account, name: r.name, prefix: r.prefix, createdAt: r.created_at,
  ...(r.last_used_at !== null && { lastUsedAt: r.last_used_at }),
  ...(r.revoked_at !== null && { revokedAt: r.revoked_at }),
  ...(r.kind === "sell" && { sell: true as const }),
});

const chargeFromRow = (r: ChargeRow): Charge => {
  const c: Charge = {
    txHash: r.tx_hash as Hex, account: r.account, keyId: r.key_id, payer: r.payer as Address, payTo: r.pay_to as Address,
    amount: r.amount, createdAt: r.created_at,
  };
  if (r.gas_used !== null) c.gasUsed = r.gas_used;
  if (r.gas_price !== null) c.gasPrice = r.gas_price;
  if (r.l1_fee !== null) c.l1Fee = r.l1_fee;
  if (r.eth_usd !== null) c.ethUsd = r.eth_usd;
  if (r.price_source !== null) c.priceSource = r.price_source;
  if (r.fee !== null) c.fee = r.fee;
  if (r.share != null) c.share = r.share;
  if (r.share_bps != null) c.shareBps = r.share_bps;
  if (r.fee_error !== null) c.feeError = r.fee_error;
  if (r.collection_id !== null) c.collectionId = r.collection_id;
  if (r.notified_at != null) c.notifiedAt = r.notified_at;
  return c;
};

export class BillingStore {
  #db: DatabaseSync;
  #now: () => number;
  #keyPrefix: string;
  /** Sellers an admin closed Allotr to (blocks.ts). */
  readonly blocks: SellerBlocks;

  /** `network`: ties the ledger to one network (fee debts and grants are chain-specific). */
  constructor(path: string, opts: { now?: () => number; network?: NetworkInfo } = {}) {
    this.#now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.#keyPrefix = keyPrefixFor(opts.network);
    this.#db = new DatabaseSync(path);
    try {
      this.#init(path, opts.network);
      this.blocks = new SellerBlocks(this.#db, this.#now);
    } catch (e) {
      this.#db.close(); // a refused database must not stay open (on Windows an open file can't be deleted or replaced)
      throw e;
    }
  }

  #init(path: string, network?: NetworkInfo) {
    this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    const existed = !!this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fac_meta'").get();
    this.#migrate();
    if (network) {
      const row = this.#db.prepare("SELECT value FROM fac_meta WHERE key = 'network'").get() as { value: string } | undefined;
      bindDatabaseNetwork({
        stored: row?.value, hasData: existed, current: network, what: `The facilitator ledger (${path})`,
        save: (k) => this.#db.prepare("INSERT INTO fac_meta (key, value) VALUES ('network', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(k),
      });
    }
  }

  #migrate() {
    this.#db.exec("CREATE TABLE IF NOT EXISTS fac_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const row = this.#db.prepare("SELECT value FROM fac_meta WHERE key = 'schema_version'").get() as { value: string } | undefined;
    const version = row ? Number(row.value) : 0;
    if (version > BILLING_SCHEMA_VERSION)
      throw new Error(`facilitator ledger schema version ${version}, this code knows at most ${BILLING_SCHEMA_VERSION} (old code, new database)`);
    if (version < 1) {
      this.#db.exec(`
        CREATE TABLE IF NOT EXISTS fac_api_keys (
          id           TEXT PRIMARY KEY,
          account      TEXT NOT NULL,
          name         TEXT NOT NULL,
          prefix       TEXT NOT NULL,            -- first characters shown in the panel
          hash         TEXT NOT NULL UNIQUE,     -- SHA-256(key)
          created_at   INTEGER NOT NULL,
          last_used_at INTEGER,
          revoked_at   INTEGER
        );
        CREATE INDEX IF NOT EXISTS fac_api_keys_account ON fac_api_keys(account);
        CREATE TABLE IF NOT EXISTS fac_pay_to (
          account  TEXT NOT NULL,
          address  TEXT NOT NULL,                -- lowercase
          added_at INTEGER NOT NULL,
          PRIMARY KEY (account, address)
        );
        CREATE TABLE IF NOT EXISTS fac_charges (
          tx_hash      TEXT PRIMARY KEY,         -- one settlement transaction = one fee (a repeated request doesn't write twice)
          account      TEXT NOT NULL,
          key_id       TEXT NOT NULL,
          payer        TEXT NOT NULL,
          pay_to       TEXT NOT NULL,
          amount       TEXT NOT NULL,
          created_at   INTEGER NOT NULL,
          gas_used     TEXT,
          gas_price    TEXT,
          l1_fee       TEXT,
          eth_usd      TEXT,
          price_source TEXT,
          fee          TEXT,                     -- µUSDC; NULL = not computed yet
          fee_error    TEXT
        );
        CREATE INDEX IF NOT EXISTS fac_charges_account ON fac_charges(account, created_at);
        CREATE INDEX IF NOT EXISTS fac_charges_pending ON fac_charges(created_at) WHERE fee IS NULL;
      `);
    }
    if (version < 2) {
      this.#db.exec(`
        ALTER TABLE fac_charges ADD COLUMN collection_id TEXT;
        CREATE INDEX IF NOT EXISTS fac_charges_collection ON fac_charges(collection_id);
        CREATE TABLE IF NOT EXISTS fac_fee_grants (
          grant_id TEXT PRIMARY KEY,             -- a grant belongs to one account (no charging your debt to someone else's grant)
          account  TEXT NOT NULL,
          owner    TEXT NOT NULL,
          added_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS fac_fee_grants_account ON fac_fee_grants(account);
        CREATE TABLE IF NOT EXISTS fac_collections (
          id         TEXT PRIMARY KEY,
          account    TEXT NOT NULL,
          grant_id   TEXT NOT NULL,
          amount     TEXT NOT NULL,
          status     TEXT NOT NULL,              -- pending | sent | success | failed | unknown
          tx_hash    TEXT,
          error      TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS fac_collections_account ON fac_collections(account, created_at);
      `);
    }
    if (version < 3) {
      // Webhooks (F5). Outbox: an event is written in the process where it occurs, the delivery job sends it in a separate round.
      this.#db.exec(`
        ALTER TABLE fac_charges ADD COLUMN notified_at INTEGER;  -- settlement.succeeded event written
        CREATE TABLE IF NOT EXISTS fac_webhook_endpoints (
          id            TEXT PRIMARY KEY,
          account       TEXT NOT NULL,
          url           TEXT NOT NULL,
          events        TEXT NOT NULL,           -- comma-separated event types
          secret_enc    TEXT NOT NULL,           -- AES-256-GCM (FACILITATOR_WEBHOOK_KEY), AAD = id + account
          created_at    INTEGER NOT NULL,
          disabled_at   INTEGER,                 -- disabled automatically after failing delivery for a long time
          failing_since INTEGER                  -- first failed delivery (reset on a successful one)
        );
        CREATE INDEX IF NOT EXISTS fac_webhook_endpoints_account ON fac_webhook_endpoints(account);
        CREATE TABLE IF NOT EXISTS fac_webhook_events (
          id         TEXT PRIMARY KEY,           -- evt_… (sellers deduplicate with this)
          account    TEXT NOT NULL,
          type       TEXT NOT NULL,
          body       TEXT NOT NULL,              -- the JSON to send (fixed once, the same on every attempt)
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS fac_webhook_events_created ON fac_webhook_events(created_at);
        CREATE TABLE IF NOT EXISTS fac_webhook_deliveries (
          event_id      TEXT NOT NULL,
          endpoint_id   TEXT NOT NULL,
          status        TEXT NOT NULL,           -- pending | success | failed
          attempts      INTEGER NOT NULL DEFAULT 0,
          next_at       INTEGER NOT NULL,
          last_status   INTEGER,                 -- last HTTP status code
          last_error    TEXT,
          delivered_at  INTEGER,
          PRIMARY KEY (event_id, endpoint_id)
        );
        CREATE INDEX IF NOT EXISTS fac_webhook_deliveries_due ON fac_webhook_deliveries(next_at) WHERE status = 'pending';
        CREATE INDEX IF NOT EXISTS fac_webhook_deliveries_endpoint ON fac_webhook_deliveries(endpoint_id);
        CREATE TABLE IF NOT EXISTS fac_alerts (
          account TEXT NOT NULL,
          kind    TEXT NOT NULL,               -- fee_grant.low
          since   INTEGER NOT NULL,
          PRIMARY KEY (account, kind)
        );
      `);
    }
    if (version < 4) {
      // Rejected settlements (401/402/403 and failed ones) for the seller's panel: before this a seller only saw them in their own
      // server's logs. Short history: the newest REJECTION_KEEP per account.
      this.#db.exec(`
        CREATE TABLE IF NOT EXISTS fac_rejections (
          id      INTEGER PRIMARY KEY AUTOINCREMENT,
          account TEXT NOT NULL,
          at      INTEGER NOT NULL,
          code    TEXT NOT NULL,     -- fee_credit_insufficient | pay_to_not_allowed | settlement_failed
          pay_to  TEXT NOT NULL,
          amount  TEXT NOT NULL,
          detail  TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS fac_rejections_account ON fac_rejections(account, at);
      `);
    }
    this.#db.prepare("INSERT INTO fac_meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(String(BILLING_SCHEMA_VERSION));
    // Selling without code: extra columns and a table, not tied to the schema version (older code ignores them, a rollback still opens the file).
    const has = (table: string, column: string) => (this.#db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column);
    for (const [table, column, type] of [["fac_api_keys", "kind", "TEXT"], ["fac_charges", "share", "TEXT"], ["fac_charges", "share_bps", "INTEGER"]] as const) {
      if (has(table, column)) continue;
      try {
        this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      } catch (e) {
        if (!has(table, column)) throw e; // the other process (facilitator / panel) added it in the same moment
      }
    }
    this.#db.exec(`CREATE TABLE IF NOT EXISTS fac_sell_terms (
      account       TEXT PRIMARY KEY,
      intro         INTEGER NOT NULL,   -- approved with the introductory rate
      first_sale_at INTEGER,
      intro_until   INTEGER             -- set once, with the first sale
    )`);
    // An older version running for a while (a rollback) computes a fee without the share written next to it: such a row is computed again.
    this.#db.exec("UPDATE fac_charges SET fee = NULL WHERE collection_id IS NULL AND share IS NOT NULL AND CAST(fee AS INTEGER) < CAST(share AS INTEGER)");
    // Indexes for the hot paths (every /settle reads the debt; the minute jobs read recent fees and open collections). Not tied
    // to the schema version: extra indexes don't bother older code, so a rollback still opens the file.
    this.#db.exec(`
      CREATE INDEX IF NOT EXISTS fac_charges_payer ON fac_charges(account, payer);
      CREATE INDEX IF NOT EXISTS fac_charges_uncollected ON fac_charges(account, created_at) WHERE collection_id IS NULL;
      CREATE INDEX IF NOT EXISTS fac_charges_fee_created ON fac_charges(created_at) WHERE fee IS NOT NULL;
      CREATE INDEX IF NOT EXISTS fac_collections_status ON fac_collections(status, account);
      CREATE INDEX IF NOT EXISTS fac_collections_paid ON fac_collections(account, amount) WHERE status = 'success';
      CREATE INDEX IF NOT EXISTS fac_collections_last ON fac_collections(account, updated_at, created_at) WHERE status IN ('success', 'failed');
      CREATE INDEX IF NOT EXISTS fac_webhook_events_account ON fac_webhook_events(account, created_at);
    `);
  }

  close() {
    this.#db.close();
  }

  // Each statement is prepared once and kept: a payment runs about thirty, and reading their text again cost more than most of them.
  #kept = new Map<string, StatementSync>();
  #sql(text: string): StatementSync {
    let s = this.#kept.get(text);
    if (!s) this.#kept.set(text, (s = this.#db.prepare(text)));
    return s;
  }

  /** Small persistent values next to the ledger (e.g. the sweep schedule). Keys are ours, never user input. */
  getMeta(key: string): string | undefined {
    return (this.#sql("SELECT value FROM fac_meta WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  }
  /** From when the account's keys stop settling (its owner is in a country Allotr isn't available in: apps/mcp/src/regions.ts); null = they work. */
  setRegionBlock(account: string, from: number | null) {
    if (from !== null) this.setMeta(`region-block:${account}`, String(from));
    else this.#sql("DELETE FROM fac_meta WHERE key = ?").run(`region-block:${account}`);
  }
  regionBlocked(account: string): boolean {
    const from = this.getMeta(`region-block:${account}`);
    return from !== undefined && this.#now() >= Number(from);
  }
  setMeta(key: string, value: string) {
    this.#sql("INSERT INTO fac_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  #tx<T>(fn: () => T): T {
    // Inside a larger one (`together`) it is a part that can fail by itself: its own writes are undone, the rest stays.
    const [begin, commit, undo] = this.#db.isTransaction
      ? ["SAVEPOINT part", "RELEASE part", "ROLLBACK TO part; RELEASE part"]
      : ["BEGIN IMMEDIATE", "COMMIT", "ROLLBACK"];
    this.#db.exec(begin!);
    try {
      const r = fn();
      this.#db.exec(commit!);
      return r;
    } catch (e) {
      if (this.#db.isTransaction) this.#db.exec(undo!);
      throw e;
    }
  }

  /** Several writes that belong together, as one: all or none of them, and one wait for the disk instead of one each. */
  together<T>(fn: () => T): T {
    return this.#tx(fn);
  }

  // ── API keys ─────────────────────────────────────────────────────────────

  /** New key: `secret` is returned only here, not stored. */
  createKey(account: string, name: string, opts: { sell?: true } = {}): { key: ApiKey; secret: string } {
    const secret = this.#keyPrefix + randomBytes(32).toString("base64url");
    const key: ApiKey = { id: `key_${randomBytes(8).toString("hex")}`, account, name: name.slice(0, 64), prefix: secret.slice(0, 16), createdAt: this.#now(), ...(opts.sell && { sell: true as const }) };
    this.#sql("INSERT INTO fac_api_keys (id, account, name, prefix, hash, created_at, kind) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(key.id, account, key.name, key.prefix, hashSecret(secret), key.createdAt, opts.sell ? "sell" : null);
    return { key, secret };
  }

  /** A valid (not revoked) key; otherwise undefined. */
  findActiveKey(secret: string): ApiKey | undefined {
    const row = this.#sql("SELECT * FROM fac_api_keys WHERE hash = ? AND revoked_at IS NULL").get(hashSecret(secret)) as KeyRow | undefined;
    return row ? keyFromRow(row) : undefined;
  }

  touchKey(id: string) {
    this.#sql("UPDATE fac_api_keys SET last_used_at = ? WHERE id = ?").run(this.#now(), id);
  }

  // ── Rejected settlements ────────────────────────────────────────────────

  addRejection(account: string, r: { code: RejectionCode; payTo: string; amount: string; detail: string }): void {
    this.#sql("INSERT INTO fac_rejections (account, at, code, pay_to, amount, detail) VALUES (?, ?, ?, ?, ?, ?)")
      .run(account, this.#now(), r.code, r.payTo.slice(0, 64), r.amount.slice(0, 40), r.detail.slice(0, 300));
    this.#sql("DELETE FROM fac_rejections WHERE account = ? AND id NOT IN (SELECT id FROM fac_rejections WHERE account = ? ORDER BY id DESC LIMIT ?)")
      .run(account, account, REJECTION_KEEP);
  }

  listRejections(account: string, limit = 20): Rejection[] {
    return (this.#sql("SELECT * FROM fac_rejections WHERE account = ? ORDER BY id DESC LIMIT ?").all(account, limit) as { at: number; code: RejectionCode; pay_to: string; amount: string; detail: string }[])
      .map((r) => ({ at: r.at, code: r.code, payTo: r.pay_to, amount: r.amount, detail: r.detail }));
  }

  listKeys(account: string): ApiKey[] {
    return (this.#sql("SELECT * FROM fac_api_keys WHERE account = ? ORDER BY created_at, rowid").all(account) as KeyRow[]).map(keyFromRow);
  }

  /** Only the account's own key can be revoked. True if something changed. */
  revokeKey(account: string, id: string): boolean {
    const r = this.#sql("UPDATE fac_api_keys SET revoked_at = ? WHERE id = ? AND account = ? AND revoked_at IS NULL").run(this.#now(), id, account);
    return Number(r.changes) === 1;
  }

  // ── Allowed payTo addresses ──────────────────────────────────────────────

  addPayTo(account: string, address: Address) {
    this.#sql("INSERT OR IGNORE INTO fac_pay_to (account, address, added_at) VALUES (?, ?, ?)").run(account, getAddress(address).toLowerCase(), this.#now());
  }

  removePayTo(account: string, address: Address): boolean {
    return Number(this.#sql("DELETE FROM fac_pay_to WHERE account = ? AND address = ?").run(account, getAddress(address).toLowerCase()).changes) === 1;
  }

  listPayTo(account: string): Address[] {
    return (this.#sql("SELECT address FROM fac_pay_to WHERE account = ? ORDER BY added_at, rowid").all(account) as { address: string }[]).map((r) => getAddress(r.address));
  }

  /** Accounts that proved this payment address to be theirs. */
  accountsAt(address: string): string[] {
    return (this.#sql("SELECT account FROM fac_pay_to WHERE address = ? ORDER BY added_at, rowid").all(address.toLowerCase()) as { account: string }[]).map((r) => r.account);
  }

  isPayToAllowed(account: string, address: string): boolean {
    return !!this.#sql("SELECT 1 FROM fac_pay_to WHERE account = ? AND address = ?").get(account, address.toLowerCase());
  }

  // ── Fees ─────────────────────────────────────────────────────────────────

  /** How many of this payer's payments to this account went through; counts to `most` at the most. */
  paidBy(account: string, payer: string, most: number): number {
    if (!isAddress(payer)) return 0;
    return (this.#sql("SELECT COUNT(*) AS n FROM (SELECT 1 FROM fac_charges WHERE account = ? AND payer = ? LIMIT ?)").get(account, getAddress(payer), most) as { n: number }).n;
  }

  /**
   * Writes a successful settlement to the ledger (the fee is computed later). False if the transaction already exists (no double fee).
   * `sale`: it was sold without code, so our share of it is written with it, at the rate of this moment.
   */
  insertCharge(c: Pick<Charge, "txHash" | "account" | "keyId" | "payer" | "payTo" | "amount">, sale?: SellFeePolicy): boolean {
    if (sale) return this.#tx(() => this.insertCharge(c) && (this.#addShare(c, sale), true));
    const r = this.#sql(`
      INSERT INTO fac_charges (tx_hash, account, key_id, payer, pay_to, amount, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tx_hash) DO NOTHING
    `).run(c.txHash.toLowerCase(), c.account, c.keyId, getAddress(c.payer), getAddress(c.payTo), c.amount, this.#now());
    return Number(r.changes) === 1;
  }

  #addShare(c: Pick<Charge, "txHash" | "account" | "amount">, p: SellFeePolicy) {
    const t = this.#now();
    // The first sale starts the introductory period, or shows that there is none
    this.#sql(`INSERT INTO fac_sell_terms (account, intro, first_sale_at) VALUES (?, 0, ?)
      ON CONFLICT(account) DO UPDATE SET first_sale_at = excluded.first_sale_at, intro_until = CASE WHEN intro = 1 THEN ? END WHERE first_sale_at IS NULL`)
      .run(c.account, t, t + p.introDays * 86_400);
    const bps = this.sellRate(c.account, p);
    const carryKey = `sell_carry:${c.account}`;
    const r = saleShare(BigInt(c.amount), BigInt(this.getMeta(carryKey) ?? "0"), bps);
    this.#sql("UPDATE fac_charges SET share = ?, share_bps = ? WHERE tx_hash = ?").run(String(r.share), bps, c.txHash.toLowerCase());
    this.setMeta(carryKey, String(r.carry));
  }

  /** The admin's choice when approving a seller. It counts until the first paid sale; after that nothing changes the period. */
  setSellIntro(account: string, intro: boolean) {
    this.#sql("INSERT INTO fac_sell_terms (account, intro) VALUES (?, ?) ON CONFLICT(account) DO UPDATE SET intro = excluded.intro WHERE first_sale_at IS NULL").run(account, intro ? 1 : 0);
  }
  sellTerms(account: string): SellTerms | undefined {
    const r = this.#sql("SELECT * FROM fac_sell_terms WHERE account = ?").get(account) as { intro: number; first_sale_at: number | null; intro_until: number | null } | undefined;
    return r && { intro: r.intro === 1, ...(r.first_sale_at !== null && { firstSaleAt: r.first_sale_at }), ...(r.intro_until !== null && { introUntil: r.intro_until }) };
  }
  /** The rate a sale made now would have. */
  sellRate(account: string, p: SellFeePolicy): number {
    const t = this.sellTerms(account);
    const intro = t?.firstSaleAt === undefined ? t?.intro === true && p.introDays > 0 : t.introUntil !== undefined && this.#now() < t.introUntil;
    return intro ? p.introBps : p.bps;
  }

  /**
   * A Circle Gateway payment: its fee is known at once, so the row is written complete (nothing left for the receipt job).
   * `feeOf` gets the account's carried-over fraction and returns the fee and the new one; row and fraction are one transaction,
   * and a payment already written changes neither.
   */
  insertGatewayCharge(c: Pick<Charge, "account" | "keyId" | "payer" | "payTo" | "amount"> & { transferId: string }, feeOf: (carry: bigint) => { fee: bigint; carry: bigint }): Charge | undefined {
    const id = c.transferId.toLowerCase();
    const carryKey = `gateway_carry:${c.account}`;
    return this.#tx(() => {
      const { fee, carry } = feeOf(BigInt(this.getMeta(carryKey) ?? "0"));
      const r = this.#sql(`
        INSERT INTO fac_charges (tx_hash, account, key_id, payer, pay_to, amount, created_at, gas_used, gas_price, l1_fee, eth_usd, price_source, fee)
        VALUES (?, ?, ?, ?, ?, ?, ?, '0', '0', '0', '0', ?, ?) ON CONFLICT(tx_hash) DO NOTHING
      `).run(id, c.account, c.keyId, getAddress(c.payer), getAddress(c.payTo), c.amount, this.#now(), GATEWAY_SOURCE, String(fee));
      const inserted = Number(r.changes) === 1;
      if (inserted) this.setMeta(carryKey, String(carry));
      return inserted ? this.getCharge(id as Hex) : undefined;
    });
  }

  /** The same for a sale made without code: our share of the sale is the whole fee, there is no settlement to charge for. Without `sale` it's free (GATEWAY_FREE=1), and the introductory period doesn't start with it. */
  insertGatewaySale(c: Pick<Charge, "account" | "keyId" | "payer" | "payTo" | "amount"> & { transferId: string }, sale: SellFeePolicy | undefined): Charge | undefined {
    const id = c.transferId.toLowerCase() as Hex;
    const inserted = this.#tx(() => {
      if (!this.insertCharge({ ...c, txHash: id })) return false;
      if (sale) this.#addShare({ ...c, txHash: id }, sale);
      else this.#sql("UPDATE fac_charges SET share = '0', share_bps = 0 WHERE tx_hash = ?").run(id);
      this.#db.prepare("UPDATE fac_charges SET gas_used = '0', gas_price = '0', l1_fee = '0', eth_usd = '0', price_source = ?, fee = share WHERE tx_hash = ?").run(GATEWAY_SOURCE, id);
      return true;
    });
    return inserted ? this.getCharge(id) : undefined;
  }

  setChargeFee(txHash: Hex, f: { gasUsed: bigint; gasPrice: bigint; l1Fee: bigint; ethUsd: bigint; priceSource: string; fee: bigint }) {
    this.#sql(`
      UPDATE fac_charges SET gas_used = ?, gas_price = ?, l1_fee = ?, eth_usd = ?, price_source = ?, fee = CAST(? + COALESCE(CAST(share AS INTEGER), 0) AS TEXT), fee_error = NULL
      WHERE tx_hash = ? AND fee IS NULL
    `).run(String(f.gasUsed), String(f.gasPrice), String(f.l1Fee), String(f.ethUsd), f.priceSource, f.fee, txHash.toLowerCase());
  }

  setChargeError(txHash: Hex, message: string) {
    this.#sql("UPDATE fac_charges SET fee_error = ? WHERE tx_hash = ? AND fee IS NULL").run(message.slice(0, 300), txHash.toLowerCase());
  }

  getCharge(txHash: Hex): Charge | undefined {
    const row = this.#sql("SELECT * FROM fac_charges WHERE tx_hash = ?").get(txHash.toLowerCase()) as ChargeRow | undefined;
    return row ? chargeFromRow(row) : undefined;
  }

  /** Settlements whose fee hasn't been computed yet (oldest first). */
  pendingCharges(limit = 50): Charge[] {
    return (this.#sql(`SELECT * FROM fac_charges WHERE fee IS NULL AND ${KNOWN} ORDER BY created_at LIMIT ?`).all(limit) as ChargeRow[]).map(chargeFromRow);
  }

  listCharges(account: string, limit = 100): Charge[] {
    return (this.#sql("SELECT * FROM fac_charges WHERE account = ? ORDER BY created_at DESC LIMIT ?").all(account, limit) as ChargeRow[]).map(chargeFromRow);
  }

  /**
   * The seller's settlements, newest first, filtered and paged (panel "Settlements"). `paid` = the fee was collected
   * (its collection succeeded). Paging is by cursor (`next` → `before`), stable while new settlements arrive.
   */
  queryCharges(account: string, filter: ChargeFilter = {}, page: { before?: string; limit?: number } = {}): { charges: (Charge & { paid: boolean })[]; next?: string } {
    const limit = Math.min(Math.max(page.limit ?? 50, 1), 500);
    const { where, args } = chargeWhere(account, filter);
    let cursor = "";
    if (page.before) {
      const m = CHARGE_CURSOR.exec(page.before);
      if (!m) throw new Error("invalid cursor");
      cursor = " AND (ch.created_at < ? OR (ch.created_at = ? AND ch.tx_hash < ?))";
      args.push(Number(m[1]), Number(m[1]), m[2]!);
    }
    const rows = this.#sql(`SELECT ch.*, co.status AS collection_status FROM fac_charges ch LEFT JOIN fac_collections co ON co.id = ch.collection_id
        WHERE ${where}${cursor} ORDER BY ch.created_at DESC, ch.tx_hash DESC LIMIT ?`)
      .all(...args, limit + 1) as (ChargeRow & { collection_status: string | null })[];
    const more = rows.length > limit;
    const charges = rows.slice(0, limit).map((r) => ({ ...chargeFromRow(r), paid: r.collection_status === "success" }));
    const last = charges[charges.length - 1];
    return { charges, ...(more && last ? { next: `${last.createdAt}:${last.txHash}` } : {}) };
  }

  /** Totals of the settlements matching the filter (µUSDC): count, settled amount, Allotr fee, the part of the fee not collected yet. */
  chargeSummary(account: string, filter: ChargeFilter = {}): { count: number; amount: bigint; fee: bigint; unpaidFee: bigint; feePending: number } {
    const { where, args } = chargeWhere(account, filter);
    const r = this.#sql(`SELECT COUNT(*) AS n,
          COALESCE(SUM(CAST(ch.amount AS INTEGER)), 0) AS amount,
          COALESCE(SUM(CAST(ch.fee AS INTEGER)), 0) AS fee,
          COALESCE(SUM(CASE WHEN co.status IS NULL OR co.status <> 'success' THEN CAST(ch.fee AS INTEGER) ELSE 0 END), 0) AS unpaid,
          SUM(CASE WHEN ch.fee IS NULL THEN 1 ELSE 0 END) AS pending
        FROM fac_charges ch LEFT JOIN fac_collections co ON co.id = ch.collection_id WHERE ${where}`)
      .get(...args) as { n: number; amount: number | bigint; fee: number | bigint; unpaid: number | bigint; pending: number | null };
    return { count: r.n, amount: BigInt(r.amount), fee: BigInt(r.fee), unpaidFee: BigInt(r.unpaid), feePending: r.pending ?? 0 };
  }

  /**
   * Settled amount and count per slice of time, and per API key. `edges`: the slices' borders on whole quarter hours, rising; slice i
   * is [edges[i], edges[i+1]). `by` covers from ≤ time < until, by default all slices; largest first.
   */
  chargeSlices(account: string, filter: Pick<ChargeFilter, "payTo" | "status">, q: { edges: number[]; from?: number; until?: number }): { slices: { amount: bigint; count: number }[]; by: { keyId: string; amount: bigint; count: number }[] } {
    const first = q.edges[0]!, end = q.edges[q.edges.length - 1]!;
    const group = (by: string, from: number, until: number) => {
      const { where, args } = chargeWhere(account, { ...filter, from, to: until - 1 });
      return this.#sql(`SELECT ${by} AS g, COUNT(*) AS n, SUM(CAST(ch.amount AS INTEGER)) AS amount
          FROM fac_charges ch LEFT JOIN fac_collections co ON co.id = ch.collection_id WHERE ${where} GROUP BY g`)
        .all(...args) as { g: string | number; n: number; amount: number | bigint }[];
    };
    const slices = q.edges.slice(1).map(() => ({ amount: 0n, count: 0 }));
    for (const r of group("ch.created_at / 900 * 900", first, end)) {
      let i = 0;
      while (i < slices.length - 1 && Number(r.g) >= q.edges[i + 1]!) i++;
      slices[i]!.amount += BigInt(r.amount);
      slices[i]!.count += Number(r.n);
    }
    const by = group("ch.key_id", q.from ?? first, q.until ?? end)
      .map((r) => ({ keyId: String(r.g), amount: BigInt(r.amount), count: Number(r.n) }))
      .sort((a, b) => (a.amount === b.amount ? b.count - a.count : a.amount < b.amount ? 1 : -1));
    return { slices, by };
  }

  /** The payTo addresses the seller has settlements for (filter options). */
  chargePayTos(account: string): Address[] {
    return (this.#sql("SELECT DISTINCT pay_to FROM fac_charges WHERE account = ? ORDER BY pay_to").all(account) as { pay_to: string }[]).map((r) => r.pay_to as Address);
  }

  /** Count and sum (µUSDC) of on-chain settlement fees computed after `since` (unix s). */
  feeStats(since: number): { count: number; total: bigint } {
    const r = this.#sql(`SELECT COUNT(*) AS n, COALESCE(SUM(CAST(fee AS INTEGER) - COALESCE(CAST(share AS INTEGER), 0)), 0) AS total FROM fac_charges WHERE fee IS NOT NULL AND price_source IS NOT 'gateway' AND created_at >= ? AND ${KNOWN}`)
      .get(since) as { n: number; total: number | bigint };
    return { count: r.n, total: BigInt(r.total) };
  }

  // ── Fee grants ───────────────────────────────────────────────────────────
  // The caller must have checked that `owner` is a wallet linked to the account (verified by signature) and that the grant's
  // agent is the fee collector (the panel). The facilitator trusts this table; it reads the on-chain state separately.

  /** Links the grant to the account. False if the grant is linked to another account. */
  addFeeGrant(account: string, grantId: bigint, owner: Address): boolean {
    const r = this.#sql("INSERT INTO fac_fee_grants (grant_id, account, owner, added_at) VALUES (?, ?, ?, ?) ON CONFLICT(grant_id) DO NOTHING")
      .run(grantId.toString(), account, getAddress(owner), this.#now());
    if (Number(r.changes) === 1) return true;
    return (this.#sql("SELECT account FROM fac_fee_grants WHERE grant_id = ?").get(grantId.toString()) as { account: string }).account === account;
  }

  /** Other accounts that hold a fee grant from this owner (a wallet moved to another account keeps its old grants there). */
  otherAccountsOfOwner(owner: Address, account: string): string[] {
    return (this.#sql("SELECT DISTINCT account FROM fac_fee_grants WHERE owner = ? AND account != ?").all(getAddress(owner), account) as { account: string }[])
      .map((r) => r.account);
  }

  removeFeeGrant(account: string, grantId: bigint): boolean {
    return Number(this.#sql("DELETE FROM fac_fee_grants WHERE grant_id = ? AND account = ?").run(grantId.toString(), account).changes) === 1;
  }

  listFeeGrants(account: string): FeeGrant[] {
    return (this.#sql("SELECT * FROM fac_fee_grants WHERE account = ? ORDER BY added_at, rowid").all(account) as { grant_id: string; account: string; owner: string; added_at: number }[])
      .map((r) => ({ account: r.account, grantId: BigInt(r.grant_id), owner: r.owner as Address, addedAt: r.added_at }));
  }

  // ── Debt and collections ─────────────────────────────────────────────────

  /**
   * Unpaid debt: the sum of rows whose fee is computed and that aren't in a successful collection (including in-flight
   * collections: it counts as debt until the money is collected) + the number of rows without a computed fee (the caller multiplies by an estimate).
   * Rows linked to an 'unknown' collection are left out: they're under manual review (the money may already have been
   * collected), so they must neither block the seller's settlements (exposure) nor trigger a new collection (due) forever.
   * `shares` (only for sellers without code): our part of the sales in all of these rows; `openShares`: in the rows whose fee
   * isn't computed yet, so not in `computed` either. `largest`: the largest single one of the computed fees, without our part of the sale.
   */
  debt(account: string): { computed: bigint; uncomputed: number; largest?: bigint; shares?: bigint; openShares?: bigint; oldestUncollected?: number } {
    // Two indexed parts instead of a join over the account's whole history: rows not in any collection, and rows in a collection
    // that is still open (pending/sent; a failed one releases its rows, so it normally has none).
    // Summed by SQLite: with fees of a millionth of a USDC there can be tens of thousands of open rows, and this runs on every /settle.
    // (Sums stay far below 2^53 µUSDC; a fee row holds at most a few thousand µUSDC, a sale without code up to 2 USDC.)
    const rows = this.#sql(`
      SELECT COALESCE(SUM(CAST(fee AS INTEGER)), 0) AS computed, COUNT(*) - COUNT(fee) AS uncomputed, MIN(created_at) AS oldest,
             COALESCE(SUM(CAST(share AS INTEGER)), 0) AS shares, COALESCE(SUM(CASE WHEN fee IS NULL THEN CAST(share AS INTEGER) END), 0) AS open_shares,
             COALESCE(MAX(CAST(fee AS INTEGER) - COALESCE(CAST(share AS INTEGER), 0)), 0) AS largest
        FROM fac_charges WHERE account = ? AND collection_id IS NULL AND ${KNOWN}
      UNION ALL
      SELECT COALESCE(SUM(CAST(c.fee AS INTEGER)), 0), COUNT(*) - COUNT(c.fee), MIN(c.created_at),
             COALESCE(SUM(CAST(c.share AS INTEGER)), 0), COALESCE(SUM(CASE WHEN c.fee IS NULL THEN CAST(c.share AS INTEGER) END), 0),
             COALESCE(MAX(CAST(c.fee AS INTEGER) - COALESCE(CAST(c.share AS INTEGER), 0)), 0)
        FROM fac_collections k CROSS JOIN fac_charges c ON c.collection_id = k.id
        WHERE k.status IN ('pending', 'sent', 'failed') AND k.account = ?
    `).all(account, account) as { computed: number; uncomputed: number; oldest: number | null; shares: number; open_shares: number; largest: number }[];
    let shares = 0n;
    let openShares = 0n;
    let computed = 0n;
    let uncomputed = 0;
    let largest = 0;
    let oldest: number | undefined;
    for (const r of rows) {
      largest = Math.max(largest, r.largest);
      computed += BigInt(r.computed);
      uncomputed += r.uncomputed;
      shares += BigInt(r.shares);
      openShares += BigInt(r.open_shares);
      if (r.oldest !== null && (oldest === undefined || r.oldest < oldest)) oldest = r.oldest;
    }
    return { computed, uncomputed, ...(largest > 0 && { largest: BigInt(largest) }), ...(shares > 0n && { shares, openShares }), ...(oldest !== undefined && { oldestUncollected: oldest }) };
  }

  /** Fees ready to collect (computed, not linked to any collection), oldest first. */
  collectableCharges(account: string): { txHash: Hex; fee: bigint; createdAt: number }[] {
    return (this.#sql(`SELECT tx_hash, fee, created_at FROM fac_charges WHERE account = ? AND fee IS NOT NULL AND collection_id IS NULL AND ${KNOWN} ORDER BY created_at`)
      .all(account) as { tx_hash: string; fee: string; created_at: number }[]).map((r) => ({ txHash: r.tx_hash as Hex, fee: BigInt(r.fee), createdAt: r.created_at }));
  }

  /** Accounts with fees to collect. */
  accountsWithCollectable(): string[] {
    return (this.#sql(`SELECT DISTINCT account FROM fac_charges WHERE fee IS NOT NULL AND collection_id IS NULL AND ${KNOWN}`).all() as { account: string }[]).map((r) => r.account);
  }

  /**
   * Opens a collection record and links the given fee rows to it (in one transaction). If one of the rows was linked to another
   * collection in the meantime, nothing is done and null is returned. Amount = the sum of the rows' fees.
   */
  createCollection(account: string, grantId: bigint, txHashes: Hex[]): Collection | null {
    if (txHashes.length === 0) return null;
    try {
      return this.#create(account, grantId, txHashes);
    } catch (e) {
      if ((e as { conflict?: boolean }).conflict) return null;
      throw e;
    }
  }

  #create(account: string, grantId: bigint, txHashes: Hex[]): Collection {
    return this.#tx(() => {
      const id = `col_${randomBytes(8).toString("hex")}`;
      const t = this.#now();
      let amount = 0n;
      const take = this.#sql("UPDATE fac_charges SET collection_id = ? WHERE tx_hash = ? AND account = ? AND fee IS NOT NULL AND collection_id IS NULL RETURNING fee");
      for (const h of txHashes) {
        const row = take.get(id, h.toLowerCase(), account) as { fee: string } | undefined;
        if (!row) throw Object.assign(new Error("row already linked"), { conflict: true });
        amount += BigInt(row.fee);
      }
      this.#sql("INSERT INTO fac_collections (id, account, grant_id, amount, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)")
        .run(id, account, grantId.toString(), amount.toString(), t, t);
      return { id, account, grantId, amount, status: "pending" as const, createdAt: t, updatedAt: t };
    });
  }

  /** What was taken from this grant by the ledger, whichever account it belonged to then; a collection that may have gone through counts. */
  takenFrom(grantId: bigint): bigint {
    return (this.#sql("SELECT amount FROM fac_collections WHERE grant_id = ? AND status != 'failed'").all(grantId.toString()) as { amount: string }[])
      .reduce((s, r) => s + BigInt(r.amount), 0n);
  }

  /**
   * Money the chain says was taken from the grant and the ledger doesn't know of: recorded as a successful collection (without a transaction
   * hash). It pays the oldest unpaid fees that fit into it, as the collection it stands for did; the rest of it was for fees that are lost too.
   */
  recordTaken(account: string, grantId: bigint, amount: bigint): { id: string; charges: number } {
    return this.#tx(() => {
      const id = `col_${randomBytes(8).toString("hex")}`;
      const t = this.#now();
      const link = this.#sql("UPDATE fac_charges SET collection_id = ? WHERE tx_hash = ? AND collection_id IS NULL");
      let left = amount, charges = 0;
      for (const c of this.collectableCharges(account)) {
        if (c.fee > left) continue;
        left -= c.fee;
        charges++;
        link.run(id, c.txHash);
      }
      this.#sql("INSERT INTO fac_collections (id, account, grant_id, amount, status, error, created_at, updated_at) VALUES (?, ?, ?, ?, 'success', 'found on-chain, missing in the ledger', ?, ?)")
        .run(id, account, grantId.toString(), amount.toString(), t, t);
      return { id, charges };
    });
  }

  markCollectionSent(id: string, txHash: Hex) {
    this.#sql("UPDATE fac_collections SET status = 'sent', tx_hash = ?, updated_at = ? WHERE id = ? AND status = 'pending'").run(txHash, this.#now(), id);
  }

  markCollectionSuccess(id: string) {
    this.#sql("UPDATE fac_collections SET status = 'success', error = NULL, updated_at = ? WHERE id = ? AND status IN ('pending', 'sent')").run(this.#now(), id);
  }

  /** Failed: the fees are released (they go into the next collection). */
  markCollectionFailed(id: string, error: string) {
    this.#tx(() => {
      const r = this.#sql("UPDATE fac_collections SET status = 'failed', error = ?, updated_at = ? WHERE id = ? AND status IN ('pending', 'sent')").run(error.slice(0, 300), this.#now(), id);
      if (Number(r.changes) === 1) this.#sql("UPDATE fac_charges SET collection_id = NULL WHERE collection_id = ?").run(id);
    });
  }

  /** Outcome unknown: the fees stay linked (not collected again), reviewed by hand. */
  markCollectionUnknown(id: string, error: string) {
    this.#sql("UPDATE fac_collections SET status = 'unknown', error = ?, updated_at = ? WHERE id = ? AND status IN ('pending', 'sent')").run(error.slice(0, 300), this.#now(), id);
  }

  /** Half-finished collections (reconciled at startup and every round). */
  openCollections(): Collection[] {
    return (this.#sql("SELECT * FROM fac_collections WHERE status IN ('pending', 'sent') ORDER BY created_at").all() as CollectionRow[]).map(collectionFromRow);
  }

  countCollectionCharges(id: string): number {
    return (this.#sql("SELECT COUNT(*) AS n FROM fac_charges WHERE collection_id = ?").get(id) as { n: number }).n;
  }

  listCollections(account: string, limit = 50): Collection[] {
    return (this.#sql("SELECT * FROM fac_collections WHERE account = ? ORDER BY created_at DESC LIMIT ?").all(account, limit) as CollectionRow[]).map(collectionFromRow);
  }

  /** For trust status: total collected successfully, first settlement time, status of the last collection. */
  standing(account: string): { collected: bigint; firstChargeAt?: number; lastCollection?: CollectionStatus } {
    // Summed by SQLite from the index alone (as in `debt`): a large seller has thousands of collections, and this runs for every payment.
    const collected = BigInt((this.#sql("SELECT COALESCE(SUM(CAST(amount AS INTEGER)), 0) AS sum FROM fac_collections WHERE account = ? AND status = 'success'").get(account) as { sum: number }).sum);
    const first = this.#sql("SELECT MIN(created_at) AS t FROM fac_charges WHERE account = ?").get(account) as { t: number | null };
    const last = this.#sql("SELECT status FROM fac_collections WHERE account = ? AND status IN ('success', 'failed') ORDER BY updated_at DESC, created_at DESC, rowid DESC LIMIT 1").get(account) as { status: CollectionStatus } | undefined;
    return { collected, ...(first.t !== null && { firstChargeAt: first.t }), ...(last && { lastCollection: last.status }) };
  }

  /** Gas cost (µUSDC) of recent fees and the largest fee: for the collection threshold and the single-settlement estimate. */
  recentCosts(since: number, limit = 100): { gasCostsMicro: bigint[]; maxFee: bigint } {
    const rows = this.#sql(`
      SELECT gas_used, gas_price, l1_fee, eth_usd, CAST(CAST(fee AS INTEGER) - COALESCE(CAST(share AS INTEGER), 0) AS TEXT) AS fee FROM fac_charges WHERE fee IS NOT NULL AND price_source IS NOT 'gateway' AND created_at >= ? AND ${KNOWN} ORDER BY created_at DESC LIMIT ?
    `).all(since, limit) as { gas_used: string; gas_price: string; l1_fee: string; eth_usd: string; fee: string }[];
    let maxFee = 0n;
    const gasCostsMicro = rows.map((r) => {
      const f = BigInt(r.fee);
      if (f > maxFee) maxFee = f;
      const wei = BigInt(r.gas_used) * BigInt(r.gas_price) + BigInt(r.l1_fee);
      return (wei * BigInt(r.eth_usd) + 10n ** 20n - 1n) / 10n ** 20n;
    });
    return { gasCostsMicro, maxFee };
  }

  // ── Webhooks ─────────────────────────────────────────────────────────────

  addWebhook(e: Omit<WebhookEndpoint, "disabledAt" | "failingSince">) {
    this.#sql("INSERT INTO fac_webhook_endpoints (id, account, url, events, secret_enc, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(e.id, e.account, e.url, e.events.join(","), e.secretEnc, e.createdAt);
  }

  getWebhook(id: string): WebhookEndpoint | undefined {
    const r = this.#sql("SELECT * FROM fac_webhook_endpoints WHERE id = ?").get(id) as EndpointRow | undefined;
    return r ? endpointFromRow(r) : undefined;
  }

  listWebhooks(account: string): WebhookEndpoint[] {
    return (this.#sql("SELECT * FROM fac_webhook_endpoints WHERE account = ? ORDER BY created_at, rowid").all(account) as EndpointRow[]).map(endpointFromRow);
  }

  /** Pending deliveries of the removed URL are deleted too. */
  removeWebhook(account: string, id: string): boolean {
    return this.#tx(() => {
      const r = this.#sql("DELETE FROM fac_webhook_endpoints WHERE id = ? AND account = ?").run(id, account);
      if (Number(r.changes) !== 1) return false;
      this.#sql("DELETE FROM fac_webhook_deliveries WHERE endpoint_id = ?").run(id);
      return true;
    });
  }

  /** Re-enables a disabled endpoint (the URL doesn't change). */
  enableWebhook(account: string, id: string): boolean {
    return Number(this.#sql("UPDATE fac_webhook_endpoints SET disabled_at = NULL, failing_since = NULL WHERE id = ? AND account = ?").run(id, account).changes) === 1;
  }

  /** Accounts subscribed to this event type with enabled endpoints (for alerts that need a chain read). */
  accountsSubscribed(type: string): string[] {
    return (this.#sql("SELECT DISTINCT account, events FROM fac_webhook_endpoints WHERE disabled_at IS NULL").all() as { account: string; events: string }[])
      .filter((r) => r.events.split(",").includes(type)).map((r) => r.account);
  }

  /**
   * Writes the event to the outbox and opens delivery records for subscribed (enabled) endpoints (in one transaction). `only`: only to this
   * endpoint (test notification). Without a subscribed endpoint the event isn't written at all; if written, the event id is returned.
   */
  enqueueEvent(e: { id: string; account: string; type: string; body: string }, only?: string): string | undefined {
    return this.#tx(() => {
      const targets = (this.#sql("SELECT id, events FROM fac_webhook_endpoints WHERE account = ? AND disabled_at IS NULL").all(e.account) as { id: string; events: string }[])
        .filter((r) => (only ? r.id === only : r.events.split(",").includes(e.type)));
      if (targets.length === 0) return undefined;
      const t = this.#now();
      this.#sql("INSERT INTO fac_webhook_events (id, account, type, body, created_at) VALUES (?, ?, ?, ?, ?)").run(e.id, e.account, e.type, e.body, t);
      const ins = this.#sql("INSERT INTO fac_webhook_deliveries (event_id, endpoint_id, status, next_at) VALUES (?, ?, 'pending', ?)");
      for (const r of targets) ins.run(e.id, r.id, t);
      return e.id;
    });
  }

  /**
   * Due deliveries (with body), oldest first, at most `perEndpoint` of each endpoint (so one endpoint's backlog doesn't crowd
   * out the rest). `perHealthyEndpoint`: the share of an endpoint whose last delivery didn't fail (it answers quickly, so it
   * can take more of a round).
   */
  dueDeliveries(limit = 20, perEndpoint = limit, perHealthyEndpoint = perEndpoint): (WebhookDelivery & { body: string; account: string })[] {
    return (this.#sql(`
      SELECT * FROM (
        SELECT d.*, e.type, e.body, e.account, e.created_at,
          (SELECT w.failing_since FROM fac_webhook_endpoints w WHERE w.id = d.endpoint_id) AS failing,
          ROW_NUMBER() OVER (PARTITION BY d.endpoint_id ORDER BY d.next_at) AS rn,
          ROW_NUMBER() OVER (PARTITION BY e.account ORDER BY d.next_at) AS turn
        FROM fac_webhook_deliveries d JOIN fac_webhook_events e ON e.id = d.event_id
        WHERE d.status = 'pending' AND d.next_at <= ?
      ) WHERE rn <= CASE WHEN failing IS NULL THEN ? ELSE ? END ORDER BY turn, next_at LIMIT ? -- every account's first one before anyone's second one: a backlog only delays its owner
    `).all(this.#now(), perHealthyEndpoint, perEndpoint, limit) as (DeliveryRow & { body: string; account: string })[]).map((r) => ({ ...deliveryFromRow(r), body: r.body, account: r.account }));
  }

  /**
   * Gives up on deliveries still pending for events older than `before` (unix s): the retry schedule ends within a day, so
   * these are a backlog the endpoint can't keep up with. The number given up.
   */
  expirePendingDeliveries(before: number): number {
    return Number(this.#sql(`
      UPDATE fac_webhook_deliveries SET status = 'failed', last_error = 'expired: not delivered within 2 days'
      WHERE status = 'pending' AND event_id IN (SELECT id FROM fac_webhook_events WHERE created_at < ?)
    `).run(before).changes);
  }

  /** Delivery result. Success resets the endpoint's failure counter; failure records the first failure time. */
  recordDelivery(eventId: string, endpointId: string, r: { ok: boolean; status?: number; error?: string; nextAt?: number; final?: boolean }) {
    this.#tx(() => {
      const t = this.#now();
      if (r.ok) {
        this.#sql("UPDATE fac_webhook_deliveries SET status = 'success', attempts = attempts + 1, last_status = ?, last_error = NULL, delivered_at = ? WHERE event_id = ? AND endpoint_id = ?")
          .run(r.status ?? null, t, eventId, endpointId);
        this.#sql("UPDATE fac_webhook_endpoints SET failing_since = NULL WHERE id = ?").run(endpointId);
      } else {
        this.#sql("UPDATE fac_webhook_deliveries SET status = ?, attempts = attempts + 1, last_status = ?, last_error = ?, next_at = ? WHERE event_id = ? AND endpoint_id = ?")
          .run(r.final ? "failed" : "pending", r.status ?? null, (r.error ?? "").slice(0, 300) || null, r.nextAt ?? t, eventId, endpointId);
        this.#sql("UPDATE fac_webhook_endpoints SET failing_since = COALESCE(failing_since, ?) WHERE id = ?").run(t, endpointId);
      }
    });
  }

  /** Disables the endpoint; pending deliveries count as failed. */
  disableWebhook(id: string, reason: string) {
    this.#tx(() => {
      this.#sql("UPDATE fac_webhook_endpoints SET disabled_at = ? WHERE id = ? AND disabled_at IS NULL").run(this.#now(), id);
      this.#sql("UPDATE fac_webhook_deliveries SET status = 'failed', last_error = ? WHERE endpoint_id = ? AND status = 'pending'").run(reason.slice(0, 300), id);
    });
  }

  listDeliveries(account: string, limit = 30): WebhookDelivery[] {
    return (this.#sql(`
      SELECT d.*, e.type, e.created_at FROM fac_webhook_deliveries d JOIN fac_webhook_events e ON e.id = d.event_id
      WHERE e.account = ? ORDER BY e.created_at DESC, d.rowid DESC LIMIT ?
    `).all(account, limit) as DeliveryRow[]).map(deliveryFromRow);
  }

  /** Deletes events before `before` (unix s) and their deliveries (retention period). */
  pruneWebhookEvents(before: number): number {
    return this.#tx(() => {
      this.#sql("DELETE FROM fac_webhook_deliveries WHERE event_id IN (SELECT id FROM fac_webhook_events WHERE created_at < ?) AND status <> 'pending'").run(before);
      return Number(this.#sql("DELETE FROM fac_webhook_events WHERE created_at < ? AND id NOT IN (SELECT event_id FROM fac_webhook_deliveries)").run(before).changes);
    });
  }

  /** settlement.succeeded event written (once). True if marked by this call. */
  markChargeNotified(txHash: Hex): boolean {
    return Number(this.#sql("UPDATE fac_charges SET notified_at = ? WHERE tx_hash = ? AND notified_at IS NULL").run(this.#now(), txHash.toLowerCase()).changes) === 1;
  }

  /** Settlements whose fee hasn't been computable since `before` and that haven't been notified yet (notified without a fee). */
  staleUnnotified(before: number, limit = 50): Charge[] {
    return (this.#sql(`SELECT * FROM fac_charges WHERE notified_at IS NULL AND fee IS NULL AND created_at < ? AND ${KNOWN} ORDER BY created_at LIMIT ?`).all(before, limit) as ChargeRow[]).map(chargeFromRow);
  }

  // ── Alert state (once on entry, again once a day while it lasts, reset on exit) ──

  alertSince(account: string, kind: string): number | undefined {
    return (this.#sql("SELECT since FROM fac_alerts WHERE account = ? AND kind = ?").get(account, kind) as { since: number } | undefined)?.since;
  }

  /** Sets the alert state; true if it changed, or if it has been on for a day since the last time this said true. */
  setAlert(account: string, kind: string, on: boolean): boolean {
    const r = on
      ? this.#sql("INSERT INTO fac_alerts (account, kind, since) VALUES (?1, ?2, ?3) ON CONFLICT (account, kind) DO UPDATE SET since = ?3 WHERE since <= ?3 - 86400").run(account, kind, this.#now())
      : this.#sql("DELETE FROM fac_alerts WHERE account = ? AND kind = ?").run(account, kind);
    return Number(r.changes) === 1;
  }
}
