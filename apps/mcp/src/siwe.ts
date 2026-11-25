// Cüzdanla imza (Sign-In with Ethereum, EIP-4361): cüzdanla giriş ve cüzdan bağlama için sahiplik kanıtı.
//
// Akış: sunucu tek kullanımlık nonce verir (5 dk) → istemci SIWE mesajını oluşturup cüzdanla imzalar → sunucu
// mesajı ayrıştırır ve doğrular: alan adı ve URI bizim sitemiz, zincir kimliği doğru, nonce bizim verdiğimiz ve
// kullanılmamış, süreler geçerli, imza mesajdaki adrese ait (ECDSA ya da akıllı cüzdan / ERC-1271). Nonce
// doğrulamada silinir: aynı imza ikinci kez kullanılamaz. Mesaj biçimi viem/siwe ile (ek bağımlılık yok).

import { getAddress, type Address, type Hex } from "viem";
import { generateSiweNonce, parseSiweMessage, validateSiweMessage } from "viem/siwe";
import type { KvStore } from "./store.ts";

export type MessageVerifier = (address: Address, message: string, signature: Hex) => Promise<boolean>;

export class SiweError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SiweError";
  }
}

export class SiweService {
  readonly #kv: KvStore; // nonce'lar ("_global" hesabın anahtar-değer deposu)
  readonly #verify: MessageVerifier;
  readonly #domain: string;
  readonly #uri: string;
  readonly #chainId: number;
  readonly #now: () => number;
  readonly #ttl: number;

  constructor(o: { kv: KvStore; verify: MessageVerifier; publicUrl: string; chainId: number; now?: () => number; nonceTtlSeconds?: number }) {
    this.#kv = o.kv;
    this.#verify = o.verify;
    const u = new URL(o.publicUrl);
    this.#domain = u.host;
    this.#uri = u.origin;
    this.#chainId = o.chainId;
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.#ttl = o.nonceTtlSeconds ?? 300;
  }

  /** İstemcinin mesaja koyacağı alanlar. */
  params() {
    return { domain: this.#domain, uri: this.#uri, chainId: this.#chainId, version: "1" as const };
  }

  nonce(): string {
    const n = generateSiweNonce();
    this.#kv.set("siwe-nonce", n, String(this.#now() + this.#ttl));
    for (const k of this.#kv.keys("siwe-nonce")) if (Number(this.#kv.get("siwe-nonce", k)) < this.#now()) this.#kv.delete("siwe-nonce", k); // süresi dolanları temizle
    return n;
  }

  /** Mesajı ve imzayı doğrular; imzalayan adresi döndürür. Nonce tüketilir (başarılı ya da değil). */
  async verify(message: string, signature: Hex): Promise<Address> {
    const m = parseSiweMessage(message);
    if (!m.address || !m.nonce) throw new SiweError("geçersiz SIWE mesajı");
    const exp = this.#kv.get("siwe-nonce", m.nonce);
    this.#kv.delete("siwe-nonce", m.nonce);
    if (!exp || Number(exp) < this.#now()) throw new SiweError("nonce geçersiz ya da süresi dolmuş");
    if (m.uri !== this.#uri) throw new SiweError("mesajdaki adres (uri) bu site değil");
    const ok = validateSiweMessage({ message: m, domain: this.#domain, nonce: m.nonce, time: new Date(this.#now() * 1000) });
    if (!ok || m.chainId !== this.#chainId) throw new SiweError("mesaj bu site, zincir ya da zaman için geçerli değil");
    if (!(await this.#verify(m.address, message, signature))) throw new SiweError("imza mesajdaki adrese ait değil");
    return getAddress(m.address);
  }
}
