// İzin kredisi: harcama cüzdanındaki paranın ne kadarı BU kök izinden geldi ve henüz harcanmadı.
//
// İade sadece bu tutar kadar yapılır. Cüzdana başka bir kaynaktan para gelirse (ör. faucet yanlışlıkla agent
// adresine gönderdi, ya da önceki bir izinden kalan para) o para iznin sahibine gönderilmez.
//   doldurma (bu izinden)        → +tutar
//   başarılı ödeme / tahsil edilmiş çek → −tutar
//   iade                         → −tutar
// Kayıt kaynağa (izin) göre tutulur ve diske yazılır: sunucu yeniden başlayınca da doğru kalır.

import { existsSync, readFileSync, writeFileSync } from "node:fs";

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

/** JSON dosyasında kaynak anahtarına göre (ör. "spend:4") saklanan kredi. */
export class JsonFileCredit implements CreditStore {
  readonly #file: URL;
  readonly #key: string;
  constructor(file: URL, key: string) {
    this.#file = file;
    this.#key = key;
  }
  #all(): Record<string, string> {
    if (!existsSync(this.#file)) return {};
    try {
      return JSON.parse(readFileSync(this.#file, "utf8")) as Record<string, string>;
    } catch {
      return {};
    }
  }
  get() {
    return BigInt(this.#all()[this.#key] ?? "0");
  }
  #set(v: bigint) {
    const all = this.#all();
    all[this.#key] = (v > 0n ? v : 0n).toString();
    writeFileSync(this.#file, JSON.stringify(all, null, 2));
  }
  add(a: bigint) {
    this.#set(this.get() + a);
  }
  sub(a: bigint) {
    this.#set(this.get() - a);
  }
}
