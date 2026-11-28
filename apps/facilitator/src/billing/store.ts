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

export const BILLING_SCHEMA_VERSION = 2;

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
  collectionId?: string; // bu ücreti kapsayan çekim (başarılı olana kadar ücret ödenmemiş sayılır)
};

/** Satıcının ücret toplayıcıya verdiği SpendController izni. Bir izin tek bir hesaba bağlıdır. */
export type FeeGrant = { account: string; grantId: bigint; owner: Address; addedAt: number };

/**
 * Toplu çekim. Durumlar:
 *   pending → işlem henüz gönderilmedi (ya da gönderilip hash yazılamadan süreç çöktü)
 *   sent    → işlem gönderildi, makbuz bekleniyor
 *   success → para çekildi; kapsadığı ücretler ödendi
 *   failed  → işlem gönderilmedi ya da zincirde başarısız; ücretler serbest bırakıldı (sonraki çekime girer)
 *   unknown → sonucu bilinemedi (hash'siz çökme): ücretler BAĞLI kalır, tekrar çekilmez (iki kez çekmektense
 *             eksik çekmek). Elle incelenir.
 */
export type CollectionStatus = "pending" | "sent" | "success" | "failed" | "unknown";
export type Collection = {
  id: string; account: string; grantId: bigint; amount: bigint; status: CollectionStatus;
  txHash?: Hex; error?: string; createdAt: number; updatedAt: number;
};

export const hashSecret = (secret: string) => createHash("sha256").update(secret).digest("hex");

type KeyRow = { id: string; account: string; name: string; prefix: string; created_at: number; last_used_at: number | null; revoked_at: number | null };
type ChargeRow = {
  tx_hash: string; account: string; key_id: string; payer: string; pay_to: string; amount: string; created_at: number;
  gas_used: string | null; gas_price: string | null; l1_fee: string | null; eth_usd: string | null; price_source: string | null;
  fee: string | null; fee_error: string | null; collection_id: string | null;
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
  if (r.collection_id !== null) c.collectionId = r.collection_id;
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
    if (version < 2) {
      this.#db.exec(`
        ALTER TABLE fac_charges ADD COLUMN collection_id TEXT;
        CREATE INDEX IF NOT EXISTS fac_charges_collection ON fac_charges(collection_id);
        CREATE TABLE IF NOT EXISTS fac_fee_grants (
          grant_id TEXT PRIMARY KEY,             -- bir izin tek hesaba (başkasının iznini kendi borcuna yazdıramasın)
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
    this.#db.prepare("INSERT INTO fac_meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(String(BILLING_SCHEMA_VERSION));
  }

  close() {
    this.#db.close();
  }

  #tx<T>(fn: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      this.#db.exec("COMMIT");
      return r;
    } catch (e) {
      this.#db.exec("ROLLBACK");
      throw e;
    }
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
    return (this.#db.prepare("SELECT * FROM fac_api_keys WHERE account = ? ORDER BY created_at, rowid").all(account) as KeyRow[]).map(keyFromRow);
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
    return (this.#db.prepare("SELECT address FROM fac_pay_to WHERE account = ? ORDER BY added_at, rowid").all(account) as { address: string }[]).map((r) => getAddress(r.address));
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

  // ── Ücret izinleri ───────────────────────────────────────────────────────
  // Çağıran, `owner`'ın hesaba bağlı (imzayla doğrulanmış) bir cüzdan olduğunu ve iznin agent'ının ücret toplayıcı
  // olduğunu kontrol etmiş olmalı (panel). Facilitator bu tabloya güvenir; zincirdeki durumu ayrıca okur.

  /** İzni hesaba bağlar. İzin başka hesaba bağlıysa false. */
  addFeeGrant(account: string, grantId: bigint, owner: Address): boolean {
    const r = this.#db.prepare("INSERT INTO fac_fee_grants (grant_id, account, owner, added_at) VALUES (?, ?, ?, ?) ON CONFLICT(grant_id) DO NOTHING")
      .run(grantId.toString(), account, getAddress(owner), this.#now());
    if (Number(r.changes) === 1) return true;
    return (this.#db.prepare("SELECT account FROM fac_fee_grants WHERE grant_id = ?").get(grantId.toString()) as { account: string }).account === account;
  }

  removeFeeGrant(account: string, grantId: bigint): boolean {
    return Number(this.#db.prepare("DELETE FROM fac_fee_grants WHERE grant_id = ? AND account = ?").run(grantId.toString(), account).changes) === 1;
  }

  listFeeGrants(account: string): FeeGrant[] {
    return (this.#db.prepare("SELECT * FROM fac_fee_grants WHERE account = ? ORDER BY added_at, rowid").all(account) as { grant_id: string; account: string; owner: string; added_at: number }[])
      .map((r) => ({ account: r.account, grantId: BigInt(r.grant_id), owner: r.owner as Address, addedAt: r.added_at }));
  }

  // ── Borç ve çekimler ─────────────────────────────────────────────────────

  /**
   * Ödenmemiş borç: ücreti hesaplanmış ve başarılı bir çekime girmemiş satırların toplamı (yoldaki çekimler dahil:
   * para çekilene kadar borç sayılır) + ücreti henüz hesaplanmamış satır sayısı (çağıran tahminle çarpar).
   */
  debt(account: string): { computed: bigint; uncomputed: number; oldestUncollected?: number } {
    const rows = this.#db.prepare(`
      SELECT c.fee, c.created_at FROM fac_charges c LEFT JOIN fac_collections k ON k.id = c.collection_id
      WHERE c.account = ? AND (c.collection_id IS NULL OR k.status <> 'success')
    `).all(account) as { fee: string | null; created_at: number }[];
    let computed = 0n;
    let uncomputed = 0;
    let oldest: number | undefined;
    for (const r of rows) {
      if (r.fee === null) uncomputed++;
      else computed += BigInt(r.fee);
      if (oldest === undefined || r.created_at < oldest) oldest = r.created_at;
    }
    return { computed, uncomputed, ...(oldest !== undefined && { oldestUncollected: oldest }) };
  }

  /** Çekilmeye hazır ücretler (hesaplanmış, hiçbir çekime bağlı değil), eskiden yeniye. */
  collectableCharges(account: string): { txHash: Hex; fee: bigint; createdAt: number }[] {
    return (this.#db.prepare("SELECT tx_hash, fee, created_at FROM fac_charges WHERE account = ? AND fee IS NOT NULL AND collection_id IS NULL ORDER BY created_at")
      .all(account) as { tx_hash: string; fee: string; created_at: number }[]).map((r) => ({ txHash: r.tx_hash as Hex, fee: BigInt(r.fee), createdAt: r.created_at }));
  }

  /** Çekilecek ücreti olan hesaplar. */
  accountsWithCollectable(): string[] {
    return (this.#db.prepare("SELECT DISTINCT account FROM fac_charges WHERE fee IS NOT NULL AND collection_id IS NULL").all() as { account: string }[]).map((r) => r.account);
  }

  /**
   * Çekim kaydı açar ve verilen ücret satırlarını ona bağlar (tek işlemde). Satırlardan biri bu arada başka çekime
   * bağlandıysa hiçbir şey yapılmaz ve null döner. Tutar = satırların ücret toplamı.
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
      const take = this.#db.prepare("UPDATE fac_charges SET collection_id = ? WHERE tx_hash = ? AND account = ? AND fee IS NOT NULL AND collection_id IS NULL RETURNING fee");
      for (const h of txHashes) {
        const row = take.get(id, h.toLowerCase(), account) as { fee: string } | undefined;
        if (!row) throw Object.assign(new Error("satır zaten bağlı"), { conflict: true });
        amount += BigInt(row.fee);
      }
      this.#db.prepare("INSERT INTO fac_collections (id, account, grant_id, amount, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)")
        .run(id, account, grantId.toString(), amount.toString(), t, t);
      return { id, account, grantId, amount, status: "pending" as const, createdAt: t, updatedAt: t };
    });
  }

  markCollectionSent(id: string, txHash: Hex) {
    this.#db.prepare("UPDATE fac_collections SET status = 'sent', tx_hash = ?, updated_at = ? WHERE id = ? AND status = 'pending'").run(txHash, this.#now(), id);
  }

  markCollectionSuccess(id: string) {
    this.#db.prepare("UPDATE fac_collections SET status = 'success', error = NULL, updated_at = ? WHERE id = ? AND status IN ('pending', 'sent')").run(this.#now(), id);
  }

  /** Başarısız: ücretler serbest kalır (sonraki çekime girer). */
  markCollectionFailed(id: string, error: string) {
    this.#tx(() => {
      const r = this.#db.prepare("UPDATE fac_collections SET status = 'failed', error = ?, updated_at = ? WHERE id = ? AND status IN ('pending', 'sent')").run(error.slice(0, 300), this.#now(), id);
      if (Number(r.changes) === 1) this.#db.prepare("UPDATE fac_charges SET collection_id = NULL WHERE collection_id = ?").run(id);
    });
  }

  /** Sonucu bilinmiyor: ücretler bağlı kalır (tekrar çekilmez), elle incelenir. */
  markCollectionUnknown(id: string, error: string) {
    this.#db.prepare("UPDATE fac_collections SET status = 'unknown', error = ?, updated_at = ? WHERE id = ? AND status IN ('pending', 'sent')").run(error.slice(0, 300), this.#now(), id);
  }

  /** Yarıda kalmış çekimler (açılışta ve her turda uzlaştırılır). */
  openCollections(): Collection[] {
    return (this.#db.prepare("SELECT * FROM fac_collections WHERE status IN ('pending', 'sent') ORDER BY created_at").all() as CollectionRow[]).map(collectionFromRow);
  }

  listCollections(account: string, limit = 50): Collection[] {
    return (this.#db.prepare("SELECT * FROM fac_collections WHERE account = ? ORDER BY created_at DESC LIMIT ?").all(account, limit) as CollectionRow[]).map(collectionFromRow);
  }

  /** Güven durumu için: başarıyla çekilen toplam, ilk tahsilat zamanı, son çekimin durumu. */
  standing(account: string): { collected: bigint; firstChargeAt?: number; lastCollection?: CollectionStatus } {
    const collected = (this.#db.prepare("SELECT amount FROM fac_collections WHERE account = ? AND status = 'success'").all(account) as { amount: string }[])
      .reduce((s, r) => s + BigInt(r.amount), 0n);
    const first = this.#db.prepare("SELECT MIN(created_at) AS t FROM fac_charges WHERE account = ?").get(account) as { t: number | null };
    const last = this.#db.prepare("SELECT status FROM fac_collections WHERE account = ? AND status IN ('success', 'failed') ORDER BY updated_at DESC, created_at DESC LIMIT 1").get(account) as { status: CollectionStatus } | undefined;
    return { collected, ...(first.t !== null && { firstChargeAt: first.t }), ...(last && { lastCollection: last.status }) };
  }

  /** Son ücretlerin gas maliyeti (µUSDC) ve en büyük ücret: çekim eşiği ve tek tahsilat tahmini için. */
  recentCosts(since: number, limit = 100): { gasCostsMicro: bigint[]; maxFee: bigint } {
    const rows = this.#db.prepare(`
      SELECT gas_used, gas_price, l1_fee, eth_usd, fee FROM fac_charges WHERE fee IS NOT NULL AND created_at >= ? ORDER BY created_at DESC LIMIT ?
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
}
