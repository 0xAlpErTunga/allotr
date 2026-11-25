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
