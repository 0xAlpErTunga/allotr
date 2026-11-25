// İzin kredisi: harcama cüzdanındaki paranın ne kadarı BU kök izinden geldi ve henüz harcanmadı.
//
// İade sadece bu tutar kadar yapılır. Cüzdana başka bir kaynaktan para gelirse (ör. faucet yanlışlıkla agent
// adresine gönderdi, ya da önceki bir izinden kalan para) o para iznin sahibine gönderilmez.
//   doldurma (bu izinden)        → +tutar
//   başarılı ödeme / tahsil edilmiş çek → −tutar
//   iade                         → −tutar
// Kayıt kaynağa (izin) göre tutulur ve kalıcı depoya yazılır: sunucu yeniden başlayınca da doğru kalır.

import type { KvStore } from "./store.ts";

export interface CreditStore {
  get(): bigint;
  add(amount: bigint): void;
  sub(amount: bigint): void;
}

export class MemoryCredit implements CreditStore {
  #v = 0n;
  get() {
    return this.#v;
  }
  add(a: bigint) {
    this.#v += a;
  }
  sub(a: bigint) {
    this.#v = this.#v > a ? this.#v - a : 0n;
  }
}

/** Anahtar-değer deposunda (SQLite ya da bellek) kaynak anahtarına göre (ör. "spend:4") saklanan kredi. */
export class KvCredit implements CreditStore {
  readonly #kv: KvStore;
  readonly #key: string;
  constructor(kv: KvStore, key: string) {
    this.#kv = kv;
    this.#key = key;
  }
  get() {
    return BigInt(this.#kv.get("credit", this.#key) ?? "0");
  }
  #set(v: bigint) {
    this.#kv.set("credit", this.#key, (v > 0n ? v : 0n).toString());
  }
  add(a: bigint) {
    this.#set(this.get() + a);
  }
  sub(a: bigint) {
    this.#set(this.get() - a);
  }
}

// ── Birden çok izin: partiler ──────────────────────────────────────────
//
// Hesaba birden çok cüzdan bağlı olabilir; her biri orkestratöre ayrı izin verir ve doldurmalar izinler arasında
// bölünür. O zaman "bu para kimin?" sorusunun cevabı tek sayı değil, geliş sırasına göre partilerdir:
//   doldurma (izin X'ten)  → sona X partisi eklenir (son parti de X ise birleşir)
//   ödeme / tahsil edilmiş çek → en ESKİ partiden düşülür (FIFO: önce gelen para önce harcanır)
//   iade                   → yine en eski partiden başlayarak, her parti KENDİ iznin sahibine iade edilir
// İade sırası da FIFO olduğu için iade sonrasında `sub(iade edilen)` tam olarak iade edilen partileri siler.

export type CreditLot = { grant: string; owner: string; amount: bigint }; // grant: kaynak anahtarı (ör. "spend:4")

export class LotCredit implements CreditStore {
  readonly #kv: KvStore;
  readonly #key: string;

  /** `legacy`: tek izinli eski kayıt (ns "credit"); parti listesi boşsa bir kereliğine ilk parti olarak alınır. */
  constructor(kv: KvStore, key = "lots", legacy?: { key: string; owner: string }) {
    this.#kv = kv;
    this.#key = key;
    if (legacy && kv.get("credit-lots", key) === undefined) {
      const old = BigInt(kv.get("credit", legacy.key) ?? "0");
      this.#save(old > 0n ? [{ grant: legacy.key, owner: legacy.owner.toLowerCase(), amount: old }] : []);
      kv.delete("credit", legacy.key);
    }
  }

  lots(): CreditLot[] {
    const raw = this.#kv.get("credit-lots", this.#key);
    if (!raw) return [];
    return (JSON.parse(raw) as { grant: string; owner: string; amount: string }[]).map((l) => ({ ...l, amount: BigInt(l.amount) }));
  }

  #save(lots: CreditLot[]) {
    this.#kv.set("credit-lots", this.#key, JSON.stringify(lots.filter((l) => l.amount > 0n).map((l) => ({ ...l, amount: l.amount.toString() }))));
  }

  get(): bigint {
    return this.lots().reduce((s, l) => s + l.amount, 0n);
  }

  addLot(grant: string, owner: string, amount: bigint): void {
    if (amount <= 0n) return;
    const lots = this.lots();
    const last = lots[lots.length - 1];
    if (last && last.grant === grant) last.amount += amount;
    else lots.push({ grant, owner: owner.toLowerCase(), amount });
    this.#save(lots);
  }

  add(_amount: bigint): void {
    throw new Error("LotCredit: kaynağı belli olmayan doldurma eklenemez (addLot kullan)");
  }

  sub(amount: bigint): void {
    const lots = this.lots();
    let left = amount;
    for (const l of lots) {
      if (left <= 0n) break;
      const take = l.amount < left ? l.amount : left;
      l.amount -= take;
      left -= take;
    }
    this.#save(lots);
  }
}
