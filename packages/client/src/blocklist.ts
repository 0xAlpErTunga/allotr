// Kara liste: ceza puanı (strike) + kademeli, süreli yasak.
//
// x402'nin "exact" şemasında sunucu, veriyi göndermeden de imzalı çeki bozdurabilir (adil takas problemi).
// Bunu engelleyemeyiz ama tespit edebiliriz. Yine de "makbuz yok ama çek kullanılmış" her zaman
// dolandırıcılık değildir: bağlantı kopmuş, zincir yavaş kalmış olabilir. O yüzden:
//
//   1. Kanıtı olan geç tahsilatlar hiç ceza almaz (ledger.reconcile bunları ayırır).
//   2. Kanıtsız her olay bir CEZA PUANI'dır. Puanlar bir zaman penceresi içinde sayılır, eskileri düşer.
//   3. Pencere içinde eşik aşılınca SÜRELİ yasak başlar; her yeni yasak bir öncekinden uzundur
//      (varsayılan: 24 saat → 7 gün → süresiz).
//   4. Elle kaldırılabilir.
//
// Hata payının maliyeti düşük: istek başına sınır sayesinde tek bir olayda kaybedilen en fazla bir isteğin ücreti.

import { getAddress, type Address } from "viem";

export type StrikePolicy = {
  threshold: number; // pencere içinde kaç puanda yasak başlar (1 = ilk hatada yasak)
  windowSeconds: number; // puanların sayıldığı pencere
  banDurations: number[]; // art arda yasak süreleri (sn); Infinity = süresiz. Son değer tekrar eder.
};

export const DEFAULT_STRIKE_POLICY: StrikePolicy = {
  threshold: 2,
  windowSeconds: 7 * 24 * 3600,
  banDurations: [24 * 3600, 7 * 24 * 3600, Infinity],
};

export type Strike = { at: number; reason: string; evidence?: { nonce: string; url: string; amount: string } };

export type BlockRecord = {
  kind: "host" | "payTo";
  value: string; // host adı (küçük harf) ya da checksum'lı adres
  strikes: Strike[]; // tüm geçmiş (kanıt için saklanır)
  countFrom: number; // bu andan önceki puanlar sayılmaz (son yasakta tüketildi ya da elle sıfırlandı)
  banCount: number; // şimdiye kadar kaç kez yasaklandı (kademeli süre için)
  bannedUntil: number | null; // unix sn; null = yasak yok; -1 = süresiz
};

export type StrikeOutcome = {
  record: BlockRecord;
  activeStrikes: number;
  banned: boolean; // bu puanla yasak başladı mı
  bannedUntil: number | null;
};

export interface BlocklistStore {
  load(): Promise<BlockRecord[]>;
  save(entries: BlockRecord[]): Promise<void>;
}

export class MemoryBlocklistStore implements BlocklistStore {
  #entries: BlockRecord[] = [];
  async load() {
    return structuredClone(this.#entries);
  }
  async save(entries: BlockRecord[]) {
    this.#entries = structuredClone(entries);
  }
}

const PERMANENT = -1;

export class Blocklist {
  #store: BlocklistStore;
  #records: BlockRecord[] | null = null;
  #now: () => number;
  readonly policy: StrikePolicy;

  constructor(opts: { store?: BlocklistStore; now?: () => number; policy?: Partial<StrikePolicy> } = {}) {
    this.#store = opts.store ?? new MemoryBlocklistStore();
    this.#now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.policy = { ...DEFAULT_STRIKE_POLICY, ...opts.policy };
  }

  async #load() {
    return (this.#records ??= await this.#store.load());
  }

  #normalize(kind: BlockRecord["kind"], value: string) {
    return kind === "payTo" ? getAddress(value) : value.toLowerCase();
  }

  #active(r: BlockRecord, now: number) {
    const since = Math.max(r.countFrom, now - this.policy.windowSeconds);
    return r.strikes.filter((s) => s.at > since).length;
  }

  #isBanned(r: BlockRecord, now: number) {
    return r.bannedUntil === PERMANENT || (r.bannedUntil !== null && now < r.bannedUntil);
  }

  async addStrike(kind: BlockRecord["kind"], value: string, strike: Omit<Strike, "at">): Promise<StrikeOutcome> {
    const records = await this.#load();
    const now = this.#now();
    const v = this.#normalize(kind, value);
    let r = records.find((x) => x.kind === kind && x.value === v);
    if (!r) {
      r = { kind, value: v, strikes: [], countFrom: 0, banCount: 0, bannedUntil: null };
      records.push(r);
    }
    r.strikes.push({ ...strike, at: now });

    let banned = false;
    const active = this.#active(r, now);
    if (!this.#isBanned(r, now) && active >= this.policy.threshold) {
      const d = this.policy.banDurations;
      const duration = d[Math.min(r.banCount, d.length - 1)];
      r.banCount += 1;
      r.bannedUntil = duration === Infinity ? PERMANENT : now + duration;
      r.countFrom = now; // bu puanlar yasakta "tüketildi"; yasak bitince eşik yeniden dolmalı
      banned = true;
    }
    await this.#store.save(records);
    return { record: structuredClone(r), activeStrikes: active, banned, bannedUntil: r.bannedUntil };
  }

  // Yasaklı olmasa da bu host'un / payTo'nun pencere içindeki etkin ceza puanı (en yükseği). "Kara listeye yakın
  // satıcı" uyarısı için: 0 = temiz, eşiğe yaklaştıkça risk artar.
  async activeStrikes(url: string, payTo?: string): Promise<number> {
    const records = await this.#load();
    const now = this.#now();
    let host: string | undefined;
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      host = undefined;
    }
    let addr: Address | undefined;
    try {
      addr = payTo ? getAddress(payTo) : undefined;
    } catch {
      addr = undefined;
    }
    let max = 0;
    for (const r of records) {
      if ((r.kind === "host" && r.value === host) || (r.kind === "payTo" && r.value === addr)) max = Math.max(max, this.#active(r, now));
    }
    return max;
  }

  // Bu URL'nin host'u ya da bu payTo şu an yasaklı mı?
  async check(url: string, payTo?: string): Promise<BlockRecord | undefined> {
    const records = await this.#load();
    const now = this.#now();
    let host: string | undefined;
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      host = undefined;
    }
    let addr: Address | undefined;
    try {
      addr = payTo ? getAddress(payTo) : undefined;
    } catch {
      addr = undefined;
    }
    const hit = records.find(
      (r) => this.#isBanned(r, now) && ((r.kind === "host" && r.value === host) || (r.kind === "payTo" && r.value === addr)),
    );
    return hit ? structuredClone(hit) : undefined;
  }

  // Elle kaldırma: yasağı bitirir ve puanları sıfırlar (geçmiş kanıt olarak kalır).
  async remove(value: string): Promise<boolean> {
    const records = await this.#load();
    const now = this.#now();
    let changed = false;
    for (const r of records) {
      const match = r.kind === "payTo" ? safeEq(r.value, value) : r.value === value.toLowerCase();
      if (match && (r.bannedUntil !== null || this.#active(r, now) > 0)) {
        r.bannedUntil = null;
        r.countFrom = now;
        changed = true;
      }
    }
    if (changed) await this.#store.save(records);
    return changed;
  }

  async entries(): Promise<(BlockRecord & { activeStrikes: number; banned: boolean })[]> {
    const now = this.#now();
    return (await this.#load()).map((r) => ({ ...structuredClone(r), activeStrikes: this.#active(r, now), banned: this.#isBanned(r, now) }));
  }
}

function safeEq(a: string, b: string) {
  try {
    return getAddress(a) === getAddress(b);
  } catch {
    return false;
  }
}

export function describeBan(bannedUntil: number | null, now = Math.floor(Date.now() / 1000)): string {
  if (bannedUntil === null) return "yasak yok";
  if (bannedUntil === PERMANENT) return "süresiz";
  const h = Math.max(0, Math.round((bannedUntil - now) / 3600));
  return h >= 48 ? `${Math.round(h / 24)} gün daha` : `${h} saat daha`;
}
