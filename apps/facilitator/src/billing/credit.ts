// Kredi kontrolü: satıcı ödemeden kaçarsa kaybımız küçük ve önceden bilinen bir tutarla sınırlı kalsın
// (tasarım: docs/design/hosted-facilitator.md → "Ücretin toplanması").
//
// Her /settle'dan önce:
//   ödenmemiş borç + yoldaki tahsilatlar + bu tahsilatın en büyük olası ücreti
//       ≤ min(zincirdeki kapasite, borç tavanı)
//   kapasite = Σ sahip başına min(izinlerin kalanı (available), sahibin USDC bakiyesi, SpendController'a allowance)
// Tutmazsa tahsilat hiç gönderilmez (ödeyemeyeceği tahsilatın gas'ını harcamayız).
//
// Eşikler (ilk ve ikinci tur kararlar):
//   çekim eşiği  T     = max(0.10 USDC, 50 × çekim gas maliyeti)          → çekim masrafı ≤ ~%2
//   borç tavanı        = yeni hesapta 1.25 × T, güvenilir hesapta max(1 USDC, 3 × T)
//   güvenilir hesap    = en az 1 USDC başarıyla çekilmiş + ilk tahsilattan 7 gün geçmiş + son çekim başarısız değil
// Çekim gas maliyeti tahmini: son tahsilatların gas maliyeti ortalaması (çekim ~60–76k gas, tahsilat ~86k: üst tahmin).

import { getAddress, type Address } from "viem";
import type { FeePolicy } from "./fee.ts";
import type { BillingStore, FeeGrant } from "./store.ts";

/** Zincirden okuma (testlerde sahte). */
export interface FeeGrantChain {
  readonly collector: Address; // ücret izinlerinin agent'ı
  readonly usdc: Address;
  grant(id: bigint): Promise<{ owner: Address; agent: Address; token: Address; revoked: boolean; expiry: number } | null>;
  available(id: bigint): Promise<bigint>;
  balance(owner: Address): Promise<bigint>;
  allowance(owner: Address): Promise<bigint>;
}

export type CreditPolicy = {
  minThreshold: bigint; // 0.10 USDC
  thresholdGasMultiple: bigint; // 50
  newAccountCapNum: bigint; // 5 / 4 = 1.25
  newAccountCapDen: bigint;
  trustedCapMin: bigint; // 1 USDC
  trustedCapMultiple: bigint; // 3
  trustAfterCollected: bigint; // 1 USDC
  trustAfterSeconds: number; // 7 gün
  maxAgeSeconds: number; // en eski ödenmemiş ücret bundan eskiyse eşik beklenmeden çekilir (24 sa)
  cacheMs: number; // zincir okuması önbelleği (30 sn)
};

export const DEFAULT_CREDIT_POLICY: CreditPolicy = {
  minThreshold: 100_000n,
  thresholdGasMultiple: 50n,
  newAccountCapNum: 5n,
  newAccountCapDen: 4n,
  trustedCapMin: 1_000_000n,
  trustedCapMultiple: 3n,
  trustAfterCollected: 1_000_000n,
  trustAfterSeconds: 7 * 86_400,
  maxAgeSeconds: 86_400,
  cacheMs: 30_000,
};

/** İzin başına çekilebilecek tutar (sahibin bakiye/allowance'ı izinler arasında paylaştırılmış). */
export type GrantCapacity = { grant: FeeGrant; cap: bigint };

export function createCredit(o: {
  store: BillingStore;
  chain: FeeGrantChain;
  fee: FeePolicy;
  policy?: CreditPolicy;
  now?: () => number; // ms
}) {
  const p = o.policy ?? DEFAULT_CREDIT_POLICY;
  const now = o.now ?? Date.now;
  const cache = new Map<string, { at: number; grants: GrantCapacity[] }>();
  const reserved = new Map<string, bigint>(); // hesap → yoldaki tahsilatlar için ayrılan en büyük ücretler

  /**
   * Hesabın geçerli ücret izinleri ve her birinden çekilebilecek tutar. Geçersiz izinler (iptal, süresi dolmuş,
   * agent toplayıcı değil, token USDC değil, sahibi kayıttakiyle aynı değil) 0 sayılır.
   */
  async function capacities(account: string, fresh = false): Promise<GrantCapacity[]> {
    const hit = cache.get(account);
    if (!fresh && hit && now() - hit.at < p.cacheMs) return hit.grants;
    const grants = o.store.listFeeGrants(account);
    const nowSec = Math.floor(now() / 1000);
    const owners = new Map<string, { left: bigint | undefined; items: { g: FeeGrant; avail: bigint }[] }>();
    for (const g of grants) {
      const info = await o.chain.grant(g.grantId);
      const valid = info && !info.revoked && info.expiry >= nowSec
        && getAddress(info.agent) === getAddress(o.chain.collector)
        && getAddress(info.token) === getAddress(o.chain.usdc)
        && getAddress(info.owner) === getAddress(g.owner);
      const avail = valid ? await o.chain.available(g.grantId) : 0n;
      const key = getAddress(g.owner);
      const e = owners.get(key) ?? { left: undefined, items: [] };
      e.items.push({ g, avail });
      owners.set(key, e);
    }
    const out: GrantCapacity[] = [];
    for (const [owner, e] of owners) {
      // Sahibin cüzdanından gerçekten çekilebilecek: bakiye ve kontrata verdiği allowance (izinler arasında ortak).
      let left = e.items.some((i) => i.avail > 0n)
        ? min(await o.chain.balance(owner as Address), await o.chain.allowance(owner as Address))
        : 0n;
      for (const i of e.items) {
        const cap = min(i.avail, left);
        left -= cap;
        out.push({ grant: i.g, cap });
      }
    }
    cache.set(account, { at: now(), grants: out });
    return out;
  }

  /** Son tahsilatlardan çekim gas maliyeti tahmini (µUSDC) ve tek tahsilatın en büyük olası ücreti. */
  function estimates(): { pullCost: bigint; maxFee: bigint } {
    const r = o.store.recentCosts(Math.floor(now() / 1000) - 86_400);
    const pullCost = r.gasCostsMicro.length ? r.gasCostsMicro.reduce((a, b) => a + b, 0n) / BigInt(r.gasCostsMicro.length) : 0n;
    // Gas ani yükselebilir: gözlenen en büyük ücretin 1.5 katı, en az tabanın 2 katı.
    const maxFee = max((r.maxFee * 3n) / 2n, o.fee.min * 2n);
    return { pullCost, maxFee };
  }

  function threshold(): bigint {
    return max(p.minThreshold, p.thresholdGasMultiple * estimates().pullCost);
  }

  function trusted(account: string): boolean {
    const s = o.store.standing(account);
    return s.collected >= p.trustAfterCollected
      && s.firstChargeAt !== undefined && Math.floor(now() / 1000) - s.firstChargeAt >= p.trustAfterSeconds
      && s.lastCollection !== "failed";
  }

  function debtCap(account: string): bigint {
    const t = threshold();
    return trusted(account) ? max(p.trustedCapMin, p.trustedCapMultiple * t) : (t * p.newAccountCapNum) / p.newAccountCapDen;
  }

  /** Borç: hesaplanmış ödenmemiş ücretler + hesaplanmamışlar için tahmin + yoldaki tahsilatlar. */
  function exposure(account: string, maxFee: bigint): bigint {
    const d = o.store.debt(account);
    return d.computed + BigInt(d.uncomputed) * maxFee + (reserved.get(account) ?? 0n);
  }

  return {
    capacities,
    threshold,
    debtCap,
    trusted,

    /**
     * Tahsilattan önce: yer varsa bu tahsilatın en büyük ücreti kadar yer ayırır ve serbest bırakma fonksiyonu döner
     * (tahsilat bitince — ücret deftere yazıldıktan sonra — çağrılmalı). Yer yoksa sebep.
     */
    async reserve(account: string): Promise<{ ok: true; release: () => void } | { ok: false; reason: string; limit: bigint; exposure: bigint }> {
      const { maxFee } = estimates();
      const caps = await capacities(account);
      const capacity = caps.reduce((s, c) => s + c.cap, 0n);
      const limit = min(capacity, debtCap(account));
      const need = exposure(account, maxFee) + maxFee;
      if (need > limit) {
        const reason = caps.length === 0
          ? "ücret izni yok (panelden Allotr'a ücret izni ver)"
          : capacity < debtCap(account)
            ? "ücret izninde yeterli kalan yok (izin limiti, USDC bakiyesi ya da allowance)"
            : "ödenmemiş ücret borç tavanına ulaştı (çekim bekleniyor)";
        return { ok: false, reason, limit, exposure: need - maxFee };
      }
      reserved.set(account, (reserved.get(account) ?? 0n) + maxFee);
      let done = false;
      return {
        ok: true,
        release: () => {
          if (done) return;
          done = true;
          const left = (reserved.get(account) ?? 0n) - maxFee;
          if (left > 0n) reserved.set(account, left);
          else reserved.delete(account);
        },
      };
    },

    /** Çekim zamanı geldi mi: borç eşiği geçti ya da en eski ödenmemiş ücret çok eski. */
    due(account: string): boolean {
      const d = o.store.debt(account);
      if (d.computed === 0n) return false;
      if (d.computed >= threshold()) return true;
      return d.oldestUncollected !== undefined && Math.floor(now() / 1000) - d.oldestUncollected >= p.maxAgeSeconds;
    },

    invalidate: (account: string) => void cache.delete(account),
  };
}

export type Credit = ReturnType<typeof createCredit>;

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const max = (a: bigint, b: bigint) => (a > b ? a : b);
