// Bütçe defteri: "ayır ve uzlaştır".
//
// Her imzalanan çek deftere bir satır olarak girer:
//   reserved → imzalandı, sonucu henüz belli değil. Bütçeden DÜŞÜLMÜŞ sayılır.
//   spent    → para kesin olarak gitti (sunucu makbuz verdi ya da zincirde nonce kullanılmış).
//   released → çekin süresi doldu ve zincirde kullanılmadığı doğrulandı. Bütçeye geri döndü.
//
// Neden başarısız istekte hemen geri vermiyoruz? İmzalı çek validBefore'a kadar geçerli. Kötü niyetli
// bir sunucu 404 dönüp çeki saklayabilir ve süresi dolmadan bozdurabilir. Ancak süre dolduktan SONRA
// zincire bakıp "bu nonce kullanılmamış" diyebiliriz; o andan sonra çek artık hiçbir işe yaramaz.

import type { Address, Hex } from "viem";

export type LedgerStatus = "reserved" | "spent" | "released";

export type LedgerEntry = {
  id: string; // payer:nonce
  payer: Address;
  nonce: Hex;
  network: string;
  asset: Address;
  payTo: Address;
  amount: string; // bigint'i JSON'da kayıpsız taşımak için string
  url: string;
  status: LedgerStatus;
  createdAt: number; // unix saniye
  validBefore: number; // unix saniye; bu andan sonra çek kullanılamaz
  txHash?: string;
  note?: string;
};

export interface LedgerStore {
  load(): Promise<LedgerEntry[]>;
  save(entries: LedgerEntry[]): Promise<void>;
}

export class MemoryLedgerStore implements LedgerStore {
  #entries: LedgerEntry[] = [];
  async load() {
    return this.#entries.map((e) => ({ ...e }));
  }
  async save(entries: LedgerEntry[]) {
    this.#entries = entries.map((e) => ({ ...e }));
  }
}

// Zincirde bir çekin kullanılıp kullanılmadığını sorar (USDC'nin authorizationState fonksiyonu).
export type AuthorizationChecker = (asset: Address, payer: Address, nonce: Hex) => Promise<boolean>;

export class BudgetExceededError extends Error {
  readonly limit: bigint;
  readonly used: bigint;
  readonly requested: bigint;
  constructor(limit: bigint, used: bigint, requested: bigint) {
    super(`bütçe aşılıyor: kullanılan ${used} + istenen ${requested} > limit ${limit}`);
    this.name = "BudgetExceededError";
    this.limit = limit;
    this.used = used;
    this.requested = requested;
  }
}

export type ReconcileResult = { released: LedgerEntry[]; spent: LedgerEntry[]; stillPending: LedgerEntry[] };

export class Ledger {
  #store: LedgerStore;
  #entries: LedgerEntry[] | null = null;
  #lock: Promise<unknown> = Promise.resolve();
  readonly limit?: bigint;
  readonly window: "24h" | "total";
  #now: () => number;

  constructor(opts: { store?: LedgerStore; budget?: { limit: bigint; window: "24h" | "total" }; now?: () => number } = {}) {
    this.#store = opts.store ?? new MemoryLedgerStore();
    this.limit = opts.budget?.limit;
    this.window = opts.budget?.window ?? "total";
    this.#now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  }

  // Aynı anda gelen iki ödeme "kontrol et → ayır" adımlarını iç içe geçirip birlikte limiti aşmasın diye
  // defterdeki her değişiklik sıraya konur (facilitator'daki SendQueue ile aynı fikir).
  #exclusive<T>(fn: (entries: LedgerEntry[]) => Promise<T> | T): Promise<T> {
    const run = async () => {
      this.#entries ??= await this.#store.load();
      const result = await fn(this.#entries);
      await this.#store.save(this.#entries);
      return result;
    };
    const p = this.#lock.then(run, run);
    this.#lock = p.catch(() => {});
    return p;
  }

  // Bütçeye sayılan tutar: "reserved" + "spent" (pencere içindekiler).
  #used(entries: LedgerEntry[]): bigint {
    const since = this.window === "24h" ? this.#now() - 24 * 3600 : -Infinity;
    return entries
      .filter((e) => e.status !== "released" && e.createdAt >= since)
      .reduce((sum, e) => sum + BigInt(e.amount), 0n);
  }

  async used(): Promise<bigint> {
    return this.#exclusive((entries) => this.#used(entries));
  }

  async remaining(): Promise<bigint | undefined> {
    if (this.limit === undefined) return undefined;
    const used = await this.used();
    return this.limit > used ? this.limit - used : 0n;
  }

  // İmzadan ÖNCE çağrılır. Limit aşılacaksa fırlatır; imza hiç atılmaz.
  async reserve(entry: Omit<LedgerEntry, "status" | "createdAt">): Promise<LedgerEntry> {
    return this.#exclusive((entries) => {
      const amount = BigInt(entry.amount);
      if (this.limit !== undefined) {
        const used = this.#used(entries);
        if (used + amount > this.limit) throw new BudgetExceededError(this.limit, used, amount);
      }
      const full: LedgerEntry = { ...entry, status: "reserved", createdAt: this.#now() };
      entries.push(full);
      return { ...full };
    });
  }

  // Sunucu başarılı makbuz (PAYMENT-RESPONSE success) verdi.
  async markSpent(id: string, txHash?: string, note?: string): Promise<void> {
    await this.#exclusive((entries) => {
      const e = entries.find((x) => x.id === id);
      if (e) Object.assign(e, { status: "spent", ...(txHash ? { txHash } : {}), ...(note ? { note } : {}) });
    });
  }

  async note(id: string, note: string): Promise<void> {
    await this.#exclusive((entries) => {
      const e = entries.find((x) => x.id === id);
      if (e) e.note = note;
    });
  }

  // Süresi dolmuş "reserved" çekleri zincirden kontrol eder.
  async reconcile(isUsed: AuthorizationChecker): Promise<ReconcileResult> {
    return this.#exclusive(async (entries) => {
      const now = this.#now();
      const result: ReconcileResult = { released: [], spent: [], stillPending: [] };
      for (const e of entries.filter((x) => x.status === "reserved")) {
        if (now <= e.validBefore) {
          result.stillPending.push({ ...e }); // hâlâ bozdurulabilir; dokunma
          continue;
        }
        if (await isUsed(e.asset, e.payer, e.nonce)) {
          // Sunucu makbuz vermemişti ama çek bozdurulmuş! (geç tahsilat ya da kötü niyet)
          e.status = "spent";
          e.note = "makbuz alınmadı ama zincirde kullanılmış";
          result.spent.push({ ...e });
        } else {
          e.status = "released";
          result.released.push({ ...e });
        }
      }
      return result;
    });
  }

  async entries(): Promise<LedgerEntry[]> {
    return this.#exclusive((entries) => entries.map((e) => ({ ...e })));
  }
}
