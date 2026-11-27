// Barındırılan facilitator'ın defteri: API anahtarları, izinli payTo adresleri, tahsilat ücretleri.
//
// Yayında barındırılan hesap veritabanıyla (mcp-hosted.db) AYNI dosyada durur: panel (MCP servisi) anahtar oluşturur
// ve defteri okur, facilitator süreci anahtarı doğrular ve ücret yazar. İki süreç tek dosyayı WAL modunda paylaşır.
// Bu yüzden:
//   - tablolar `fac_` önekli; MCP'nin şemasına dokunulmaz,
//   - şema sürümü MCP'nin kullandığı PRAGMA user_version'da DEĞİL, kendi `fac_meta` tablosunda,
//   - busy_timeout: diğer süreç yazarken kısa süre beklenir (SQLITE_BUSY yerine).
//
// Gizli değerler sadece SHA-256 olarak saklanır (anahtarın kendisi bir kez gösterilir, sonra bilinmez).
// Tutarlar µUSDC (6 ondalık) TEXT olarak saklanır, toplamlar bigint ile yapılır.

import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { getAddress, type Address, type Hex } from "viem";

export const BILLING_SCHEMA_VERSION = 1;

/** Test ağı anahtarları `alk_test_`, ana ağ `alk_live_` (ana ağ bu projede yok). */
export const KEY_PREFIX = "alk_test_";

export type ApiKey = { id: string; account: string; name: string; prefix: string; createdAt: number; lastUsedAt?: number; revokedAt?: number };

export type Charge = {
  txHash: Hex;
  account: string;
  keyId: string;
  payer: Address;
  payTo: Address;
  amount: string; // tahsil edilen ödeme (µUSDC)
  createdAt: number;
  // Ücret hesaplanınca dolar (makbuz + fiyat); hesaplanana kadar yok.
  gasUsed?: string;
  gasPrice?: string;
  l1Fee?: string;
  ethUsd?: string; // 8 ondalık
  priceSource?: string;
  fee?: string; // µUSDC
  feeError?: string; // son hesaplama denemesinin hatası (yeniden denenir)
};

export const hashSecret = (secret: string) => createHash("sha256").update(secret).digest("hex");

type KeyRow = { id: string; account: string; name: string; prefix: string; created_at: number; last_used_at: number | null; revoked_at: number | null };
type ChargeRow = {
  tx_hash: string; account: string; key_id: string; payer: string; pay_to: string; amount: string; created_at: number;
  gas_used: string | null; gas_price: string | null; l1_fee: string | null; eth_usd: string | null; price_source: string | null;
  fee: string | null; fee_error: string | null;
};

const keyFromRow = (r: KeyRow): ApiKey => ({
  id: r.id, account: r.account, name: r.name, prefix: r.prefix, createdAt: r.created_at,
  ...(r.last_used_at !== null && { lastUsedAt: r.last_used_at }),
  ...(r.revoked_at !== null && { revokedAt: r.revoked_at }),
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
  if (r.fee_error !== null) c.feeError = r.fee_error;
  return c;
};

export class BillingStore {
  #db: DatabaseSync;
  #now: () => number;

  constructor(path: string, opts: { now?: () => number } = {}) {
    this.#now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.#migrate();
  }

  #migrate() {
    this.#db.exec("CREATE TABLE IF NOT EXISTS fac_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const row = this.#db.prepare("SELECT value FROM fac_meta WHERE key = 'schema_version'").get() as { value: string } | undefined;
    const version = row ? Number(row.value) : 0;
    if (version > BILLING_SCHEMA_VERSION)
      throw new Error(`facilitator defteri şema sürümü ${version}, bu kod en fazla ${BILLING_SCHEMA_VERSION} biliyor (eski kod yeni veritabanı)`);
    if (version < 1) {
      this.#db.exec(`
        CREATE TABLE IF NOT EXISTS fac_api_keys (
          id           TEXT PRIMARY KEY,
          account      TEXT NOT NULL,
          name         TEXT NOT NULL,
          prefix       TEXT NOT NULL,            -- panelde gösterilen ilk karakterler
          hash         TEXT NOT NULL UNIQUE,     -- SHA-256(anahtar)
          created_at   INTEGER NOT NULL,
          last_used_at INTEGER,
          revoked_at   INTEGER
        );
        CREATE INDEX IF NOT EXISTS fac_api_keys_account ON fac_api_keys(account);
        CREATE TABLE IF NOT EXISTS fac_pay_to (
          account  TEXT NOT NULL,
          address  TEXT NOT NULL,                -- küçük harf
          added_at INTEGER NOT NULL,
          PRIMARY KEY (account, address)
        );
        CREATE TABLE IF NOT EXISTS fac_charges (
          tx_hash      TEXT PRIMARY KEY,         -- bir tahsilat işlemi = bir ücret (tekrar eden istek ikinci kez yazmaz)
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
          fee          TEXT,                     -- µUSDC; NULL = henüz hesaplanmadı
          fee_error    TEXT
        );
        CREATE INDEX IF NOT EXISTS fac_charges_account ON fac_charges(account, created_at);
        CREATE INDEX IF NOT EXISTS fac_charges_pending ON fac_charges(created_at) WHERE fee IS NULL;
      `);
    }
    this.#db.prepare("INSERT INTO fac_meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(String(BILLING_SCHEMA_VERSION));
  }

  close() {
    this.#db.close();
  }

  // ── API anahtarları ──────────────────────────────────────────────────────

  /** Yeni anahtar: `secret` sadece burada döner, saklanmaz. */
  createKey(account: string, name: string): { key: ApiKey; secret: string } {
    const secret = KEY_PREFIX + randomBytes(32).toString("base64url");
    const key: ApiKey = { id: `key_${randomBytes(8).toString("hex")}`, account, name: name.slice(0, 64), prefix: secret.slice(0, 16), createdAt: this.#now() };
    this.#db.prepare("INSERT INTO fac_api_keys (id, account, name, prefix, hash, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(key.id, account, key.name, key.prefix, hashSecret(secret), key.createdAt);
    return { key, secret };
  }

  /** Geçerli (iptal edilmemiş) anahtar; yoksa undefined. */
  findActiveKey(secret: string): ApiKey | undefined {
    const row = this.#db.prepare("SELECT * FROM fac_api_keys WHERE hash = ? AND revoked_at IS NULL").get(hashSecret(secret)) as KeyRow | undefined;
    return row ? keyFromRow(row) : undefined;
  }

  touchKey(id: string) {
    this.#db.prepare("UPDATE fac_api_keys SET last_used_at = ? WHERE id = ?").run(this.#now(), id);
  }

  listKeys(account: string): ApiKey[] {
    return (this.#db.prepare("SELECT * FROM fac_api_keys WHERE account = ? ORDER BY created_at").all(account) as KeyRow[]).map(keyFromRow);
  }

  /** Sadece hesabın kendi anahtarı iptal edilebilir. Değişiklik olduysa true. */
  revokeKey(account: string, id: string): boolean {
    const r = this.#db.prepare("UPDATE fac_api_keys SET revoked_at = ? WHERE id = ? AND account = ? AND revoked_at IS NULL").run(this.#now(), id, account);
    return Number(r.changes) === 1;
  }

  // ── İzinli payTo adresleri ───────────────────────────────────────────────

  addPayTo(account: string, address: Address) {
    this.#db.prepare("INSERT OR IGNORE INTO fac_pay_to (account, address, added_at) VALUES (?, ?, ?)").run(account, getAddress(address).toLowerCase(), this.#now());
  }

  removePayTo(account: string, address: Address): boolean {
    return Number(this.#db.prepare("DELETE FROM fac_pay_to WHERE account = ? AND address = ?").run(account, getAddress(address).toLowerCase()).changes) === 1;
  }

  listPayTo(account: string): Address[] {
    return (this.#db.prepare("SELECT address FROM fac_pay_to WHERE account = ? ORDER BY added_at").all(account) as { address: string }[]).map((r) => getAddress(r.address));
  }

  isPayToAllowed(account: string, address: string): boolean {
    return !!this.#db.prepare("SELECT 1 FROM fac_pay_to WHERE account = ? AND address = ?").get(account, address.toLowerCase());
  }

  // ── Ücretler ─────────────────────────────────────────────────────────────

  /** Başarılı tahsilatı deftere yazar (ücret sonra hesaplanır). Aynı işlem zaten varsa false (çift ücret yok). */
  insertCharge(c: Pick<Charge, "txHash" | "account" | "keyId" | "payer" | "payTo" | "amount">): boolean {
    const r = this.#db.prepare(`
      INSERT INTO fac_charges (tx_hash, account, key_id, payer, pay_to, amount, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tx_hash) DO NOTHING
    `).run(c.txHash.toLowerCase(), c.account, c.keyId, getAddress(c.payer), getAddress(c.payTo), c.amount, this.#now());
    return Number(r.changes) === 1;
  }

  setChargeFee(txHash: Hex, f: { gasUsed: bigint; gasPrice: bigint; l1Fee: bigint; ethUsd: bigint; priceSource: string; fee: bigint }) {
    this.#db.prepare(`
      UPDATE fac_charges SET gas_used = ?, gas_price = ?, l1_fee = ?, eth_usd = ?, price_source = ?, fee = ?, fee_error = NULL
      WHERE tx_hash = ? AND fee IS NULL
    `).run(String(f.gasUsed), String(f.gasPrice), String(f.l1Fee), String(f.ethUsd), f.priceSource, String(f.fee), txHash.toLowerCase());
  }

  setChargeError(txHash: Hex, message: string) {
    this.#db.prepare("UPDATE fac_charges SET fee_error = ? WHERE tx_hash = ? AND fee IS NULL").run(message.slice(0, 300), txHash.toLowerCase());
  }

  getCharge(txHash: Hex): Charge | undefined {
    const row = this.#db.prepare("SELECT * FROM fac_charges WHERE tx_hash = ?").get(txHash.toLowerCase()) as ChargeRow | undefined;
    return row ? chargeFromRow(row) : undefined;
  }

  /** Ücreti henüz hesaplanmamış tahsilatlar (eskiden yeniye). */
  pendingCharges(limit = 50): Charge[] {
    return (this.#db.prepare("SELECT * FROM fac_charges WHERE fee IS NULL ORDER BY created_at LIMIT ?").all(limit) as ChargeRow[]).map(chargeFromRow);
  }

  listCharges(account: string, limit = 100): Charge[] {
    return (this.#db.prepare("SELECT * FROM fac_charges WHERE account = ? ORDER BY created_at DESC LIMIT ?").all(account, limit) as ChargeRow[]).map(chargeFromRow);
  }

  /** `since` (unix sn) sonrası hesaplanmış ücretlerin sayısı ve toplamı (µUSDC). */
  feeStats(since: number): { count: number; total: bigint } {
    const rows = this.#db.prepare("SELECT fee FROM fac_charges WHERE fee IS NOT NULL AND created_at >= ?").all(since) as { fee: string }[];
    return { count: rows.length, total: rows.reduce((s, r) => s + BigInt(r.fee), 0n) };
  }
}
