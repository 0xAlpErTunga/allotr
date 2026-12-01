// Kök bütçe birden çok izinden: izin dizini (zincirden) + izinler arasında doldurma ve iade.
//
// Barındırılan sürümde bir hesaba birden çok cüzdan bağlanabilir ve her biri hesabın orkestratörüne ayrı
// SpendController izni verir. Orkestratörün harcama cüzdanı bu izinlerin TOPLAMINDAN beslenir:
//   - Sıra: kullanıcının cüzdan sırası (hesap ayarı), aynı cüzdanın izinleri eskiden yeniye.
//   - Doldurulabilir = her iznin zincirdeki kalanı (`available`, iptal/süre dolmuşsa 0) toplamı.
//   - Doldurma sırayla izinlere bölünür; bir izin başarısız olursa (ör. sahibin bakiyesi/onayı yetmiyor) sonrakine
//     geçilir. Her başarılı parça kendi izninin partisi olarak kredide tutulur (credit.ts, LotCredit).
//   - İade partileri FIFO sırayla, her parçayı KENDİ izninin sahibine gönderir; ilk hatada durur (kısmi iade
//     tutarı döner, kalan partiler bir sonraki iadeye kalır).
// İzinleri bulmak için zincirdeki tüm izinler bir kez okunup veritabanında dizinlenir (GrantIndexer); sonraki
// turlarda sadece yeni izinler okunur. Dizindeki "iptal" bilgisi sadece eleme kolaylığıdır: asıl karar her
// seferinde zincirden okunan `available`.

import type { Address } from "viem";
import type { GrantIndexStore, IndexedGrant } from "./sqlite.ts";
import type { LotCredit } from "./credit.ts";

/**
 * Veritabanını tek bir SpendController adresine bağlar. İzin dizini, kredi partileri ve iadeler izin numarasıyla
 * (`spend:<id>`) tutulur; numaralar kontrata özeldir. Başka bir kontratla açılan veritabanında eski numaralar yeni
 * kontratın izinleriyle karışır (yanlış sahibe iade, yanlış izinden doldurma). Bu yüzden adres değişmişse açılmaz.
 * İlk açılışta adres kaydedilir.
 */
export function bindSpendController(kv: { get(ns: string, key: string): string | undefined; set(ns: string, key: string, value: string): void }, address: Address) {
  const stored = kv.get("meta", "spend-controller");
  if (!stored) return kv.set("meta", "spend-controller", address.toLowerCase());
  if (stored !== address.toLowerCase())
    throw new Error(
      `Bu veritabanı başka bir SpendController kontratıyla kullanılmış (${stored}, şimdiki ${address.toLowerCase()}). ` +
        "İzin numaraları kontrata özel olduğu için açılmıyor: eski kontrattaki kalan tamponu iade edip yeni bir veritabanıyla başla.",
    );
}

/** Zincirden izin okuma (viem ile main'de; testlerde sahte). */
export interface GrantReader {
  count(): Promise<bigint>;
  grants(ids: bigint[]): Promise<{ owner: Address; agent: Address; parent: bigint; expiry: number; revoked: boolean }[]>;
}

export class GrantIndexer {
  readonly #reader: GrantReader;
  readonly #store: GrantIndexStore;
  readonly #batch: number;
  #running: Promise<number> | undefined;

  constructor(o: { reader: GrantReader; store: GrantIndexStore; batch?: number }) {
    this.#reader = o.reader;
    this.#store = o.store;
    this.#batch = o.batch ?? 200;
  }

  /** Yeni izinleri dizine ekler; eklenen sayısını döner. Eşzamanlı çağrılar tek okumayı paylaşır. */
  sync(): Promise<number> {
    this.#running ??= this.#sync().finally(() => (this.#running = undefined));
    return this.#running;
  }

  async #sync(): Promise<number> {
    const count = Number(await this.#reader.count());
    let cursor = this.#store.cursor();
    const start = cursor;
    while (cursor < count) {
      const ids = Array.from({ length: Math.min(this.#batch, count - cursor) }, (_, i) => BigInt(cursor + i + 1));
      const got = await this.#reader.grants(ids);
      const rows: IndexedGrant[] = got.map((g, i) => ({
        id: Number(ids[i]), owner: g.owner, agent: g.agent, parent: Number(g.parent), expiry: g.expiry, revoked: g.revoked,
      }));
      cursor += ids.length;
      this.#store.upsert(rows, cursor); // her parti ayrı işlemde: yarıda kesilirse kaldığı yerden devam eder
    }
    return cursor - start;
  }

  /**
   * Bu agent'ın dizinde hâlâ canlı görünen izinlerinin iptal durumunu zincirden tazeler. `sync` sadece YENİ izinleri ekler;
   * bir izin sonradan iptal edilirse (panelden, relay'den ya da blok gezgininden) dizin bunu ancak burada öğrenir.
   * Değişen sayısını döner. Okuma hatası fırlatır; çağıran yutabilir (eski durum kalır, doldurma zincirde yine reddedilir).
   */
  async refresh(agent: Address, now: number): Promise<number> {
    const live = this.#store.byAgent(agent).filter((g) => !g.revoked && g.expiry >= now);
    let changed = 0;
    for (let i = 0; i < live.length; i += this.#batch) {
      const part = live.slice(i, i + this.#batch);
      const got = await this.#reader.grants(part.map((g) => BigInt(g.id)));
      got.forEach((g, j) => {
        if (g.revoked) (this.#store.setRevoked(part[j]!.id, true), changed++);
      });
    }
    return changed;
  }

  /** Bu adrese verilmiş, sahibi `owners` içinde olan, iptal edilmemiş ve süresi dolmamış izinler, `owners` sırasıyla. */
  grantsFor(agent: Address, owners: Address[], now: number): FundingGrant[] {
    const rank = new Map(owners.map((o, i) => [o.toLowerCase(), i]));
    return this.#store
      .byAgent(agent)
      .filter((g) => rank.has(g.owner) && !g.revoked && g.expiry >= now)
      .sort((a, b) => rank.get(a.owner)! - rank.get(b.owner)! || a.id - b.id)
      .map((g) => ({ id: BigInt(g.id), owner: g.owner as Address }));
  }
}

export type FundingGrant = { id: bigint; owner: Address };

/**
 * Bir iznin günlük limiti: dönemsel limit güne çevrilir (ör. saatte 1 → günde 24, haftada 7 → günde 1). Dönemsel limit
 * yoksa toplam limit (tek günde hepsi harcanabilir), ikisi de yoksa 0 (bilinmiyor).
 */
export function dailyLimitOf(g: { periodLimit: bigint; period: number; totalLimit: bigint }): bigint {
  if (g.periodLimit > 0n && g.period > 0) return (g.periodLimit * 86_400n) / BigInt(g.period);
  return g.totalLimit;
}

export type BufferCapRule = { ratioPct: number; min: bigint; max: bigint };

/**
 * Tampon üst sınırı = izinlerin toplam günlük limitinin %ratioPct'i, [min, max] aralığında. Tampon günlük sınır değil
 * (gün içinde tekrar dolar); orkestratör cüzdanında bekleyen, sunucu ele geçirilirse riskteki para. Büyük izin verenlerde
 * daha az doldurma, küçüklerde küçük risk.
 */
export function bufferCap(daily: bigint, r: BufferCapRule): bigint {
  const v = (daily * BigInt(Math.round(r.ratioPct * 100))) / 10_000n;
  return v < r.min ? r.min : v > r.max ? r.max : v;
}

/** Tek bir izin üzerinde zincir işlemleri (relay üzerinden; main'de spend-controller yardımcılarıyla). */
export interface GrantOps {
  available(id: bigint): Promise<bigint>;
  // Zincirdeki kalan ücreti de kapsar (tutar + ücret ≤ kalan): ücret düşülünce doldurulabilecek en büyük tutar.
  // Verilmezse ücret yok sayılır.
  net?(gross: bigint): Promise<bigint>;
  dailyLimit?(id: bigint): Promise<bigint>; // iznin günlük limiti (tampon sınırı için; iptal/süresi dolmuşsa 0)
  topUp(g: FundingGrant, amount: bigint): Promise<{ txHash: string; via?: string; fee?: bigint }>;
  // fee: iadeden önce ücret alıcısına giden birikmiş kullanım ücreti (verilirse relay önce onu gönderir)
  refund(g: FundingGrant, amount: bigint, fee?: { amount: bigint; recipient: Address }): Promise<{ txHash: string }>;
  // İadede kesilecek birikmiş kullanım ücreti (relay'in kullanım tarifesi yoksa verilmez ya da 0)
  refundFee?(): Promise<{ fee: bigint; recipient: Address | null }>;
}

export const grantKey = (id: bigint) => `spend:${id}`;

export class GrantFunding {
  readonly #grants: () => Promise<FundingGrant[]>;
  readonly #ops: GrantOps;
  readonly #credit: LotCredit;
  readonly #log: (line: string) => void;

  constructor(o: { grants: () => Promise<FundingGrant[]>; ops: GrantOps; credit: LotCredit; log?: (line: string) => void }) {
    this.#grants = o.grants;
    this.#ops = o.ops;
    this.#credit = o.credit;
    this.#log = o.log ?? (() => {});
  }

  /** Sıradaki izinler ve her birinden (ücret düşülünce) doldurulabilecek en büyük tutar. */
  async plan(): Promise<{ grant: FundingGrant; available: bigint }[]> {
    const grants = await this.#grants();
    const net = this.#ops.net;
    const avail = await Promise.all(
      grants.map(async (g) => {
        const gross = await this.#ops.available(g.id).catch(() => 0n);
        return net ? net(gross).catch(() => 0n) : gross;
      }),
    );
    return grants.map((grant, i) => ({ grant, available: avail[i] }));
  }

  async available(): Promise<bigint> {
    return (await this.plan()).reduce((s, p) => s + p.available, 0n);
  }

  /** Kullanılabilir izinlerin toplam günlük limiti (okunamayan izin 0 sayılır). */
  async dailyLimit(): Promise<bigint> {
    const read = this.#ops.dailyLimit;
    if (!read) return 0n;
    const grants = await this.#grants();
    const limits = await Promise.all(grants.map((g) => read(g.id).catch(() => 0n)));
    return limits.reduce((s, x) => s + x, 0n);
  }

  /** `amount` kadar doldurmaya çalışır; gerçekte aktarılanı döner. Hiçbir izinden aktarılamazsa hata. */
  async topUp(amount: bigint): Promise<{ txHash: string; via: string; amount: bigint; fee: bigint }> {
    let left = amount;
    let fee = 0n;
    const txs: string[] = [];
    const errors: string[] = [];
    for (const { grant, available } of await this.plan()) {
      if (left <= 0n) break;
      if (available <= 0n) continue;
      const part = available < left ? available : left;
      try {
        const r = await this.#ops.topUp(grant, part);
        this.#credit.addLot(grantKey(grant.id), grant.owner, part); // para geldi: hemen partiye yaz (ücret partiye girmez)
        fee += r.fee ?? 0n;
        txs.push(r.txHash);
        left -= part;
      } catch (e) {
        errors.push(`#${grant.id}: ${(e as Error).message}`);
        this.#log(`izin #${grant.id} doldurma hatası, sonrakine geçiliyor: ${(e as Error).message}`);
      }
    }
    const got = amount - left;
    if (got === 0n) throw new Error(errors.length ? `hiçbir izinden doldurulamadı (${errors.join("; ")})` : "doldurulabilecek izin yok");
    return { txHash: txs[txs.length - 1], via: txs.length > 1 ? `${txs.length} izin` : "1 izin", amount: got, fee };
  }

  /**
   * En fazla `amount` kadar cüzdandan çıkış: partiler FIFO, her parça kendi iznin sahibine. Birikmiş kullanım ücreti
   * (harcananın %bps'i, henüz ödenmemiş) varsa önce o kesilir: ilk partinin iadesinden düşülüp ücret alıcısına gider.
   * Dönen `amount` sahiplere iade edilen, `fee` ücret alıcısına giden. Krediyi DEĞİŞTİRMEZ: çağıran ikisinin toplamını
   * `credit.sub` ile düşer (aynı FIFO sırası, aynı partiler). İlk hatada durur.
   */
  async refund(amount: bigint): Promise<{ txHash: string; amount: bigint; fee: bigint }> {
    let left = amount;
    let refunded = 0n;
    let feeLeft = 0n;
    let feeTo: Address | null = null;
    if (this.#ops.refundFee) {
      const q = await this.#ops.refundFee();
      feeTo = q.recipient;
      feeLeft = feeTo ? (q.fee < amount ? q.fee : amount) : 0n;
    }
    let feePaid = 0n;
    const txs: string[] = [];
    let failure: string | undefined;
    for (const lot of mergeByGrant(this.#credit.lots())) {
      if (left <= 0n) break;
      const part = lot.amount < left ? lot.amount : left;
      // Ücret önce bu partiden; parti ücretten küçükse partinin tamamı ücrete gider (iade 0, relay sadece ücreti gönderir).
      const fee = feeLeft < part ? feeLeft : part;
      try {
        const g = { id: BigInt(lot.grant.slice("spend:".length)), owner: lot.owner as Address };
        const r = await this.#ops.refund(g, part - fee, fee > 0n ? { amount: fee, recipient: feeTo! } : undefined);
        txs.push(r.txHash);
        left -= part;
        refunded += part - fee;
        feePaid += fee;
        feeLeft -= fee;
      } catch (e) {
        failure = `${lot.grant}: ${(e as Error).message}`;
        break;
      }
    }
    if (refunded + feePaid === 0n) throw new Error(failure ? `iade başarısız (${failure})` : "iade edilecek parti yok");
    if (failure) this.#log(`kısmi iade: ${refunded} gönderildi, durdu (${failure})`);
    return { txHash: txs[txs.length - 1], amount: refunded, fee: feePaid };
  }

  /** Kredisi olan izinlerin sahipleri (bilgi için). */
  owners(): Address[] {
    return [...new Set(this.#credit.lots().map((l) => l.owner))] as Address[];
  }
}

// Ardışık aynı izin partilerini birleştirir (FIFO sırası korunur; arada başka izin varsa birleştirmez).
function mergeByGrant(lots: { grant: string; owner: string; amount: bigint }[]) {
  const out: typeof lots = [];
  for (const l of lots) {
    const last = out[out.length - 1];
    if (last && last.grant === l.grant) last.amount += l.amount;
    else out.push({ ...l });
  }
  return out;
}
