// Barındırılan facilitator'ın ücret katmanı (tasarım: docs/design/hosted-facilitator.md).
//
// Çekirdek (@allotr/facilitator) değişmez; bu katman HTTP servisinde çekirdeğin önüne ve arkasına oturur:
//   önce : /settle için API anahtarı → hesap; payTo hesabın izinli listesinde mi?
//   sonra: tahsilat başarılıysa işlem deftere yazılır; ücret makbuzdan (gerçek gas) ve ETH/USD fiyatından hesaplanır.
//
// Ücret hesabı tahsilat cevabını BEKLETMEZ: satır önce yazılır (kaybolmasın), ücret hemen arka planda hesaplanır;
// makbuz/fiyat alınamazsa satır "bekliyor" kalır ve `processPending` (dakikalık iş) yeniden dener.

import { timingSafeEqual } from "node:crypto";
import { getAddress, type Address, type Hex } from "viem";
import { DEFAULT_FEE_POLICY, gasCostWei, settlementFee, type FeePolicy, type GasReceipt } from "./fee.ts";
import { formatUsd, type EthUsdSource } from "./price.ts";
import type { ApiKey, BillingStore } from "./store.ts";
import type { Credit } from "./credit.ts";
import type { Webhooks } from "./webhooks.ts";

/** `internal`: aynı kapsayıcıdaki kendi servisimiz (örnek API); ücret yazılmaz, kredi kontrolü yok, payTo sabit. */
export type Caller = { account: string; keyId: string; internal?: true };

const BEARER = /^Bearer\s+(alk_(?:test|live)_[A-Za-z0-9_-]{20,100})$/;
const TOUCH_INTERVAL_MS = 60_000; // son kullanım zamanı en fazla dakikada bir yazılır

export function createBilling(o: {
  store: BillingStore;
  receipt: (hash: Hex) => Promise<GasReceipt | null>;
  ethUsd: EthUsdSource;
  credit?: Credit; // verilirse /settle'dan önce kredi kontrolü (ücret izni + borç tavanı)
  // Kendi servisimiz için iç anahtar (başlatıcı her açılışta rastgele üretir) ve onun tahsilat yapabileceği adresler.
  internal?: { key: string; payTo: Address[] };
  webhooks?: Webhooks; // verilirse satıcıya web kancası olayları (F5)
  policy?: FeePolicy;
  now?: () => number; // ms
  log?: (msg: string) => void;
}) {
  const policy = o.policy ?? DEFAULT_FEE_POLICY;
  const now = o.now ?? Date.now;
  const log = o.log ?? ((m) => console.warn(`[facilitator/ücret] ${m}`));
  const touched = new Map<string, number>();
  const inFlight = new Set<string>();

  /** `Authorization: Bearer alk_…` → hesap. Geçersiz / iptal edilmiş anahtar → null. */
  const internalKey = o.internal && o.internal.key.length >= 32 ? Buffer.from(o.internal.key) : undefined;
  const internalPayTo = new Set((o.internal?.payTo ?? []).map((a) => getAddress(a)));

  function authenticate(header: string | undefined | null): Caller | null {
    if (internalKey && header) {
      const given = Buffer.from(header.trim().replace(/^Bearer\s+/, ""));
      if (given.length === internalKey.length && timingSafeEqual(given, internalKey)) return { account: "_internal", keyId: "internal", internal: true };
    }
    const m = header ? BEARER.exec(header.trim()) : null;
    if (!m) return null;
    const key: ApiKey | undefined = o.store.findActiveKey(m[1]!);
    if (!key) return null;
    const t = now();
    if (t - (touched.get(key.id) ?? 0) > TOUCH_INTERVAL_MS) {
      touched.set(key.id, t);
      o.store.touchKey(key.id);
    }
    return { account: key.account, keyId: key.id };
  }

  /** Bir satırın ücretini hesaplar. Başarılıysa true; hata satıra yazılır ve sonra yeniden denenir. */
  async function processCharge(txHash: Hex): Promise<boolean> {
    const k = txHash.toLowerCase();
    if (inFlight.has(k)) return false;
    inFlight.add(k);
    try {
      const r = await o.receipt(txHash);
      if (!r) throw new Error("makbuz henüz yok");
      // Çekirdek sadece başarılı makbuzda success döner; buraya geri dönen işlem gelmemeli.
      if (r.status !== "success") throw new Error("işlem zincirde başarısız görünüyor");
      const price = await o.ethUsd.get();
      const fee = settlementFee(gasCostWei(r), price.price, policy);
      o.store.setChargeFee(txHash, { gasUsed: r.gasUsed, gasPrice: r.effectiveGasPrice, l1Fee: r.l1Fee, ethUsd: price.price, priceSource: price.source, fee });
      // settlement.succeeded ücretle birlikte (ücret hesaplanınca); bildirim hatası ücret kaydını bozmaz.
      if (o.webhooks) {
        const c = o.store.getCharge(txHash);
        if (c) try { o.webhooks.settlementSucceeded(c); } catch (e) { log(`${txHash} web kancası olayı: ${(e as Error).message}`); }
      }
      return true;
    } catch (e) {
      const msg = (e as Error).message.split("\n")[0]!;
      o.store.setChargeError(txHash, msg);
      log(`${txHash} ücreti hesaplanamadı (yeniden denenecek): ${msg}`);
      return false;
    } finally {
      inFlight.delete(k);
    }
  }

  return {
    authenticate,

    payToAllowed: (caller: Caller, payTo: string) => {
      if (caller.internal) {
        try {
          return internalPayTo.has(getAddress(payTo));
        } catch {
          return false;
        }
      }
      return o.store.isPayToAllowed(caller.account, payTo);
    },

    /**
     * Kredi kontrolü (kredi katmanı yoksa her zaman geçer). Geçerse tahsilat bitince `release()` çağrılmalı:
     * tahsilat sürerken bu tahsilatın en büyük olası ücreti borca eklenmiş sayılır (eşzamanlı tahsilatlar tavanı
     * birlikte aşamasın); ücret satırı yazılınca satır zaten borçta olduğu için ayrılan yer bırakılır.
     */
    async reserve(caller: Caller) {
      if (!o.credit || caller.internal) return { ok: true as const, release: () => {} };
      return o.credit.reserve(caller.account);
    },

    /**
     * Başarılı tahsilatı deftere yazar ve ücreti arka planda hesaplatır. Aynı işlem daha önce yazıldıysa
     * (tekrarlanan /settle) hiçbir şey yapmaz. Senkron yazım: cevap dönmeden satır diskte.
     */
    recordSettlement(caller: Caller, s: { txHash: Hex; payer: string; payTo: string; amount: string }): Promise<boolean> | undefined {
      if (caller.internal) return undefined; // kendi servisimiz: ücret yok
      // Para zaten aktarıldı: defter yazımı başarısız olsa bile tahsilat cevabı satıcıya dönmeli (ücret bizim kaybımız).
      let inserted: boolean;
      try {
        inserted = o.store.insertCharge({
          txHash: s.txHash, account: caller.account, keyId: caller.keyId,
          payer: s.payer as `0x${string}`, payTo: s.payTo as `0x${string}`, amount: s.amount,
        });
      } catch (e) {
        log(`!!! ${s.txHash} deftere YAZILAMADI (hesap ${caller.account}): ${(e as Error).message}`);
        return undefined;
      }
      return inserted ? processCharge(s.txHash) : undefined;
    },

    /** Başarısız tahsilat (çek geçersiz, bakiye yok, işlem geri döndü): settlement.failed. */
    settlementFailed(caller: Caller, d: { payer?: string; payTo: string; amount: string; reason?: string; transaction?: string }) {
      if (!caller.internal) o.webhooks?.settlementFailed(caller.account, d);
    },

    /** Kredi yetmediği için yapılmayan tahsilat (402): settlement.rejected (hesap başına 10 dk'da bir). */
    settlementRejected(caller: Caller, d: { payTo: string; amount: string; reason: string }) {
      if (!caller.internal) o.webhooks?.settlementRejected(caller.account, d);
    },

    /** Ücreti hesaplanmamış satırları yeniden dener (dakikalık iş). Hesaplanan satır sayısını döner. */
    async processPending(limit = 50): Promise<number> {
      let done = 0;
      for (const c of o.store.pendingCharges(limit)) if (await processCharge(c.txHash)) done++;
      // Ücreti 2 dk'dır hesaplanamayanlar satıcıya ücretsiz bildirilir (ücret sonra deftere yine yazılır).
      try { o.webhooks?.flushStale(); } catch (e) { log(`web kancası (bekleyen ücretler): ${(e as Error).message}`); }
      return done;
    },

    /** Herkese açık tarife (`GET /pricing`). */
    async pricing() {
      const day = o.store.feeStats(Math.floor(now() / 1000) - 86_400);
      let ethUsd: string | null = null;
      try {
        ethUsd = formatUsd((await o.ethUsd.get()).price);
      } catch {
        // fiyat alınamıyorsa tarife yine döner
      }
      return {
        model: "gas_cost_plus",
        description: "başarılı tahsilat başına ücret = gerçek gas maliyeti (L2 yürütme + L1 veri) × çarpan, en az minFee; doğrulama ücretsiz",
        asset: "USDC",
        decimals: 6,
        multiplier: policy.multiplierBps / 10_000,
        minFee: policy.min.toString(),
        ethUsd,
        last24h: { settlements: day.count, averageFee: day.count ? (day.total / BigInt(day.count)).toString() : null },
      };
    },
  };
}

export type Billing = ReturnType<typeof createBilling>;

export { BillingStore, KEY_PREFIX, hashSecret, type ApiKey, type Charge, type Collection, type CollectionStatus, type FeeGrant, type WebhookDelivery, type WebhookEndpoint } from "./store.ts";
export { createCredit, DEFAULT_CREDIT_POLICY, type Credit, type CreditPolicy, type FeeGrantChain, type GrantCapacity } from "./credit.ts";
export { createCollector, type Collector, type CollectorChain } from "./collector.ts";
export {
  MAX_WEBHOOKS_PER_ACCOUNT, RETRY_DELAYS, WEBHOOK_EVENTS, checkFeeGrantsLow, createWebhooks, httpsWebhookSender, newWebhookId, newWebhookSecret,
  signWebhook, webhookCipher, webhookUrlProblem, type WebhookCipher, type WebhookEventType, type WebhookSender, type Webhooks,
} from "./webhooks.ts";
export { DEFAULT_FEE_POLICY, gasCostMicroUsdc, gasCostWei, settlementFee, type FeePolicy, type GasReceipt } from "./fee.ts";
export { CHAINLINK_ETH_USD_BASE, chainlinkReader, ethUsdSource, formatUsd, parseUsd, type EthUsd, type EthUsdSource } from "./price.ts";
