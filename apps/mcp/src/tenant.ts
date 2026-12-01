// Kiracı (tenant) çalışma zamanı: bir hesabın araçları, harcama cüzdanı, defterleri ve fonlaması.
//
// Yerel mod (tek kullanıcı, "local" hesabı) ve barındırılan mod (çok kullanıcı) AYNI fabrikayı kullanır; fark sadece
// imzalayan orkestratör anahtarının ve kök bütçenin nereden geldiğidir:
//   yerel        : .env'deki orkestratör anahtarı + tek izin dosyası (ya da eski delegasyon dosyası)
//   barındırılan : hesabın şifreli orkestratör anahtarı + bağlı cüzdanlardan bu orkestratöre verilmiş tüm izinler
// Kiracılar birbirinden yalıtılmıştır: her biri kendi depolarını (`account` sütunu), kendi harcama cüzdanını
// (orkestratör adresi) ve kendi araç örneğini kullanır; ortak olan sadece salt okunur zincir istemcisi ve izin dizini.

import { formatUnits, type Address, type LocalAccount } from "viem";
import { createSpendingWallet, type AuthorizationChecker, type Policy, type SettlementVerifier } from "@allotr/client";
import { relayFeeSource, spendRelayRefunder, spendRelayTopUpper } from "@allotr/spend-controller";
import { AllocationBook } from "./book.ts";
import { ApprovalQueue } from "./approvals.ts";
import { AnomalyMonitor } from "./anomaly.ts";
import { LotCredit, type CreditStore } from "./credit.ts";
import { GrantFunding, type BufferCapRule, type GrantIndexer } from "./funding.ts";
import { SettingsStore, type McpSettings } from "./settings.ts";
import type { McpDatabase, McpStores } from "./sqlite.ts";
import type { AccountService } from "./accounts.ts";
import { createTools, type Tools } from "./tools.ts";
import type { DirectorySource } from "./directory.ts";

/** Tüm kiracılarda ortak ayarlar ve zincir erişimi. */
export type TenantEnv = {
  apiBase: string;
  budgetUrl: string; // doldurma/iade relay'i
  policy: Policy;
  bufferCap: BufferCapRule; // tampon üst sınırı = izinlerin günlük limitinin oranı, [min, max]
  maxTopUp: bigint; // tek doldurmada en fazla (tampondan büyük tek ödemeyi de karşılar; relay'in sınırıyla aynı)
  bufferDefaults: McpSettings;
  maxTaskBudget: bigint;
  maxActiveTasks: number;
  idleRefundSeconds: number;
  approvalThresholdPct: number;
  panelUrl: string;
  balanceOf: (a: Address) => Promise<bigint>;
  availableToTopUp: (grantId: bigint) => Promise<bigint>;
  grantDailyLimit?: (grantId: bigint) => Promise<bigint>; // iznin günlük limiti (zincirden; tampon sınırı için)
  isAuthorizationUsed?: AuthorizationChecker;
  verifySettlement?: SettlementVerifier;
  directory?: DirectorySource; // doğrulanmış satıcı dizini (list_services araması, paid_fetch bilgi satırı)
  fetch?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
};

/** Kök bütçe kaynağı. `creditsItself`: doldurma krediyi kendisi yazar (izinlere bölünen fonlama, partiler). */
export type Funding = {
  key: string; // geçmiş kayıtlarında "hangi kaynak"
  name: string;
  available?: () => Promise<bigint>;
  dailyLimit?: () => Promise<bigint>; // kullanılabilir izinlerin toplam günlük limiti (tampon sınırı için)
  topUp: (amount: bigint) => Promise<{ txHash: string; via?: string; amount?: bigint; fee?: bigint }>;
  refund: (amount: bigint) => Promise<{ txHash: string; amount?: bigint; fee?: bigint }>;
  credit: CreditStore;
  creditsItself: boolean;
};

export type Tenant = {
  account: string;
  orchestrator: Address;
  tools: Tools;
  funding: Funding;
  /** Onay/ayar imzası atabilecek adresler (yerelde iznin sahibi; barındırılanda hesaba bağlı tüm cüzdanlar). */
  signers: () => Address[];
  /** Bellekten atılabilir mi: açık görev, uzlaşmamış çek, yolda ödeme ve iade bekleyen kredi yok. */
  quiescent: () => boolean;
};

export function createTenant(env: TenantEnv, o: {
  account: string;
  stores: Omit<McpStores, "close">;
  signer: LocalAccount;
  funding: Funding;
  signers: () => Address[];
  settingsKey: string;
}): Tenant {
  const now = env.now ?? (() => Math.floor(Date.now() / 1000));
  const log = env.log ?? (() => {});
  const { stores, funding } = o;
  const settings = new SettingsStore({ approvalPct: env.approvalThresholdPct, ...env.bufferDefaults }, { kv: stores.kv, key: o.settingsKey });

  const spendingWallet = createSpendingWallet({
    balanceOf: () => env.balanceOf(o.signer.address),
    topUp: funding.topUp,
    threshold: env.bufferDefaults.refillBelow, // createTools açılışta kayıtlı ayarı uygular
    target: env.bufferDefaults.target,
    maxTopUp: env.maxTopUp,
    ...(funding.available ? { maxAvailable: funding.available } : {}),
    onBackgroundError: (e) => log(`[${o.account}] arka plan doldurması başarısız: ${e.message}`),
    onTopUp: ({ amount, txHash, fee }) => {
      if (!funding.creditsItself) funding.credit.add(amount);
      stores.history.add({ kind: "topup", at: now(), amount, tx: txHash, source: funding.key, ...(fee ? { fee } : {}) });
      log(`[${o.account}] doldurma +${formatUnits(amount, 6)} USDC${fee ? ` (ücret ${formatUnits(fee, 6)})` : ""} (${txHash})`);
    },
    refund: funding.refund, // sadece iznin sahib(ler)ine
  });

  const book = new AllocationBook({ maxTaskBudget: env.maxTaskBudget, maxActiveTasks: env.maxActiveTasks, store: stores.book });
  const tools = createTools({
    book,
    approvals: new ApprovalQueue({ store: stores.approvals }),
    anomalies: new AnomalyMonitor({ store: stores.anomalies }),
    stores: { pending: stores.pending, history: stores.history, kv: stores.kv, ledger: stores.ledger, blocklist: stores.blocklist },
    source: funding.key,
    apiBase: env.apiBase,
    signer: o.signer,
    policy: env.policy,
    spendingWallet,
    settings,
    bufferCap: { ...env.bufferCap, ...(funding.dailyLimit ? { dailyLimit: funding.dailyLimit } : {}) },
    maxTopUp: env.maxTopUp,
    ...(env.isAuthorizationUsed ? { isAuthorizationUsed: env.isAuthorizationUsed } : {}),
    ...(env.verifySettlement ? { verifySettlement: env.verifySettlement } : {}),
    credit: funding.credit,
    approvalThresholdPct: env.approvalThresholdPct,
    panelUrl: env.panelUrl,
    idleRefundSeconds: env.idleRefundSeconds,
    ...(env.directory ? { directory: env.directory } : {}),
    ...(env.fetch ? { fetch: env.fetch } : {}),
    ...(env.now ? { now: env.now } : {}),
  });

  return {
    account: o.account,
    orchestrator: o.signer.address,
    tools,
    funding,
    signers: o.signers,
    quiescent: () => book.tasks().length === 0 && stores.pending.load().size === 0 && spendingWallet.inFlight() === 0n && funding.credit.get() === 0n,
  };
}

/** Barındırılan modda bir hesabın fonlaması: bağlı cüzdanlardan hesabın orkestratörüne verilmiş tüm izinler. */
export function accountFunding(env: TenantEnv, o: {
  stores: Omit<McpStores, "close">;
  orchestrator: LocalAccount;
  wallets: () => Address[];
  indexer: GrantIndexer;
}): Funding {
  const now = env.now ?? (() => Math.floor(Date.now() / 1000));
  const credit = new LotCredit(o.stores.kv);
  const relay = (id: bigint) => ({ url: env.budgetUrl, grantId: id, agent: o.orchestrator, ...(env.fetch ? { fetch: env.fetch } : {}) });
  // Relay ücret tarifesi tek kaynaktan (her doldurmada /info okunmasın); ücret izinden tutarla birlikte düşer.
  const fees = relayFeeSource({ url: env.budgetUrl, agent: o.orchestrator.address, ...(env.fetch ? { fetch: env.fetch } : {}) });
  const funding = new GrantFunding({
    credit,
    grants: async () => {
      await o.indexer.sync();
      await o.indexer.refresh(o.orchestrator.address, now()).catch(() => 0); // iptal edilmiş izinden doldurma denenmesin
      return o.indexer.grantsFor(o.orchestrator.address, o.wallets(), now());
    },
    ops: {
      available: env.availableToTopUp,
      ...(env.grantDailyLimit ? { dailyLimit: env.grantDailyLimit } : {}),
      net: (gross) => fees.net(gross),
      topUp: (g, amount) => spendRelayTopUpper({ ...relay(g.id), fees })(amount),
      refund: (g, amount, fee) => spendRelayRefunder({ ...relay(g.id), owner: g.owner })(amount, fee),
      refundFee: () => fees.refundFee(),
    },
    ...(env.log ? { log: env.log } : {}),
  });
  return {
    key: "grants",
    name: "bağlı cüzdanların izinleri",
    available: () => funding.available(),
    dailyLimit: () => funding.dailyLimit(),
    topUp: (a) => funding.topUp(a),
    refund: (a) => funding.refund(a),
    credit,
    creditsItself: true,
  };
}

/**
 * Barındırılan mod: hesap başına kiracı, ilk kullanımda kurulur. Kullanılmayan ve yapacak işi kalmamış kiracılar
 * bellekten atılır (durumları zaten veritabanında). Açılışta işi kalan hesaplar (uzlaşmamış çek ya da iade bekleyen
 * kredi) yüklenir ki boşta iade ve uzlaştırma sunucu yeniden başlasa da çalışsın.
 */
export class TenantRegistry {
  readonly #env: TenantEnv;
  readonly #db: McpDatabase;
  readonly #accounts: AccountService;
  readonly #indexer: GrantIndexer;
  readonly #evictAfter: number;
  readonly #tenants = new Map<string, { tenant: Tenant; usedAt: number }>();

  constructor(o: { env: TenantEnv; db: McpDatabase; accounts: AccountService; indexer: GrantIndexer; evictAfterSeconds?: number }) {
    this.#env = o.env;
    this.#db = o.db;
    this.#accounts = o.accounts;
    this.#indexer = o.indexer;
    this.#evictAfter = o.evictAfterSeconds ?? 15 * 60;
  }

  #now() {
    return (this.#env.now ?? (() => Math.floor(Date.now() / 1000)))();
  }

  /** Hesabın kiracısı (yoksa kurulur). Hesap yoksa hata. */
  get(accountId: string): Tenant {
    const hit = this.#tenants.get(accountId);
    if (hit) {
      hit.usedAt = this.#now();
      return hit.tenant;
    }
    if (!this.#accounts.get(accountId)) throw new Error(`hesap yok: ${accountId}`);
    const stores = this.#db.storesFor(accountId);
    const orchestrator = this.#accounts.orchestratorSigner(accountId);
    const wallets = () => this.#accounts.wallets(accountId);
    const tenant = createTenant(this.#env, {
      account: accountId,
      stores,
      signer: orchestrator,
      funding: accountFunding(this.#env, { stores, orchestrator, wallets, indexer: this.#indexer }),
      signers: wallets,
      settingsKey: "account",
    });
    this.#tenants.set(accountId, { tenant, usedAt: this.#now() });
    return tenant;
  }

  loaded(): string[] {
    return [...this.#tenants.keys()];
  }

  /** Açılışta: yapacak işi kalan hesapları yükler. */
  warm(): string[] {
    const out: string[] = [];
    for (const a of this.#accounts.all()) {
      const s = this.#db.storesFor(a.id);
      const hasCredit = new LotCredit(s.kv).get() > 0n;
      if (hasCredit || s.pending.load().size > 0 || s.book.load().tasks.length > 0) (this.get(a.id), out.push(a.id));
    }
    return out;
  }

  /** Periyodik iş: her yüklü kiracıda uzlaştırma + boşta işleri; sonra yapacak işi kalmayanları bellekten atar. */
  async tick(): Promise<{ account: string; line: string }[]> {
    const out: { account: string; line: string }[] = [];
    for (const [account, { tenant }] of this.#tenants) {
      try {
        const r = await tenant.tools.reconcile();
        if (r.released || r.settled) out.push({ account, line: `uzlaştırma: +${formatUnits(r.released, 6)} paya döndü, ${formatUnits(r.settled, 6)} harcandı` });
        const idle = await tenant.tools.idleTick();
        if (idle) out.push({ account, line: `boşta: ${idle}` });
      } catch (e) {
        out.push({ account, line: `periyodik iş hatası: ${(e as Error).message}` });
      }
    }
    const now = this.#now();
    for (const [account, e] of this.#tenants) if (now - e.usedAt >= this.#evictAfter && e.tenant.quiescent()) this.#tenants.delete(account);
    return out;
  }
}
