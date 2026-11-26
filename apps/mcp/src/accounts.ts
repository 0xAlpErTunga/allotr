// Hesap servisi: hesap açma, kullanıcı başına orkestratör anahtarı, cüzdan bağlama kuralları.
//
// Kurallar (docs/design/hosted-mcp.md):
// - Hesap e-posta, Google ya da cüzdanla açılır; bir hesaba birden çok cüzdan bağlanır, bir cüzdan tek hesaba.
// - Hesap başına BİR orkestratör anahtarı: sunucuda üretilir, KeyVault ile şifreli saklanır, dışarı verilmez.
//   Tüm bağlı cüzdanlar bu adrese SpendController izni verir.
// - İlk cüzdandan sonra yeni cüzdan eklemek, zaten bağlı bir cüzdanın onayını (imzasını) da gerektirir: e-postayı
//   ele geçiren biri kendi cüzdanını bağlayıp onay veremesin. İmzaları doğrulamak çağıranın işi (siwe.ts).

import { randomUUID } from "node:crypto";
import { getAddress, type Address, type LocalAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { KeyVault } from "./keys.ts";
import { AccountError, type Account, type AccountStore, type LinkedWallet } from "./sqlite.ts";

export class AccountService {
  readonly #store: AccountStore;
  readonly #vault: KeyVault;

  constructor(store: AccountStore, vault: KeyVault) {
    this.#store = store;
    this.#vault = vault;
  }

  /** Yeni hesap + orkestratör anahtarı. */
  create(a: { email?: string; googleSub?: string } = {}): Account {
    const account = this.#store.create({ id: randomUUID(), ...a });
    this.ensureOrchestrator(account.id);
    return account;
  }

  get(id: string): Account | undefined {
    return this.#store.get(id);
  }

  findByEmail(email: string): Account | undefined {
    return this.#store.findByEmail(email);
  }

  findByGoogleSub(sub: string): Account | undefined {
    return this.#store.findByGoogleSub(sub);
  }

  setGoogleSub(accountId: string, sub: string): void {
    this.#require(accountId);
    this.#store.setGoogleSub(accountId, sub);
  }

  /** Cüzdanla giriş: cüzdan bağlıysa o hesap; değilse yeni (e-postasız) hesap açılır ve cüzdan bağlanır. */
  signInWithWallet(address: Address): { account: Account; created: boolean } {
    const existing = this.#store.findByWallet(address);
    if (existing) return { account: existing, created: false };
    const account = this.create();
    this.#store.linkWallet(account.id, address);
    return { account, created: true };
  }

  /** E-postayla giriş (kod doğrulandıktan sonra): hesap yoksa açılır. */
  signInWithEmail(email: string): { account: Account; created: boolean } {
    const existing = this.#store.findByEmail(email);
    if (existing) return { account: existing, created: false };
    return { account: this.create({ email }), created: true };
  }

  /**
   * Cüzdan bağlar. `approvedBy`: hesapta zaten cüzdan varsa, bağlı cüzdanlardan birinin onayı (imzası doğrulanmış
   * adres) zorunlu. Yeni cüzdanın kendi imzası da çağıran tarafından doğrulanmış olmalı.
   */
  linkWallet(accountId: string, address: Address, approvedBy?: Address): LinkedWallet {
    this.#require(accountId);
    const linked = this.#store.wallets(accountId);
    if (linked.length) {
      if (!approvedBy) throw new AccountError("yeni cüzdan eklemek için bağlı cüzdanlardan birinin onayı gerekli");
      if (!linked.some((w) => w.address === approvedBy.toLowerCase())) throw new AccountError("onaylayan cüzdan bu hesaba bağlı değil");
    }
    return this.#store.linkWallet(accountId, address);
  }

  unlinkWallet(accountId: string, address: Address): boolean {
    return this.#store.unlinkWallet(accountId, address);
  }

  wallets(accountId: string): Address[] {
    return this.#store.wallets(accountId).map((w) => getAddress(w.address));
  }

  setWalletOrder(accountId: string, addresses: Address[]): void {
    this.#store.setWalletOrder(accountId, addresses);
  }

  /** Orkestratör adresi (izinlerde "agent"). Anahtar yoksa üretir. */
  ensureOrchestrator(accountId: string): Address {
    const o = this.#store.orchestrator(accountId);
    if (o) return getAddress(o.address);
    const key = generatePrivateKey();
    const address = privateKeyToAccount(key).address;
    this.#store.setOrchestrator(accountId, address, this.#vault.encrypt(key, accountId));
    return address;
  }

  /** İmza atabilen orkestratör hesabı (anahtar sadece bellekte çözülür; loglanmaz, dışarı verilmez). */
  orchestratorSigner(accountId: string): LocalAccount {
    const o = this.#store.orchestrator(accountId);
    if (!o) throw new AccountError("bu hesabın orkestratörü yok");
    const signer = privateKeyToAccount(this.#vault.decrypt(o.keyEnc, accountId));
    if (signer.address.toLowerCase() !== o.address) throw new AccountError("orkestratör anahtarı adresle uyuşmuyor");
    return signer;
  }

  all(): Account[] {
    return this.#store.all();
  }

  #require(accountId: string) {
    if (!this.#store.get(accountId)) throw new AccountError(`hesap yok: ${accountId}`);
  }
}
