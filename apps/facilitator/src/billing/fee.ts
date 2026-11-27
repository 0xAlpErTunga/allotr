// Tahsilat ücreti: makbuzdaki GERÇEK gas maliyeti (L2 yürütme + L1 veri ücreti) × ETH/USD × çarpan, en az bir taban.
//
//   maliyet (wei)  = gasUsed × effectiveGasPrice + l1Fee
//   ücret (µUSDC)  = max(min, ⌈maliyet × ethUsd × çarpanBps / (1e18 × 1e8 / 1e6 × 1e4)⌉)
//
// ethUsd 8 ondalıklı tam sayıdır (Chainlink biçimi: 1668.10 $ → 166810000000). Tüm hesap bigint ile ve tek bölmede
// yapılır (ara yuvarlama yok), sonuç yukarı yuvarlanır: kuruş farkı satıcı aleyhine değil, bizim zararımıza olmasın.

export type FeePolicy = { multiplierBps: number; min: bigint };

/** Karar (2026-11-27): maliyet × 1.25, en az 0.001 USDC. */
export const DEFAULT_FEE_POLICY: FeePolicy = { multiplierBps: 12_500, min: 1_000n };

export type GasReceipt = { status: "success" | "reverted"; gasUsed: bigint; effectiveGasPrice: bigint; l1Fee: bigint };

// wei (1e18) × fiyat (1e8) → µUSDC (1e6): 1e18 × 1e8 / 1e6 = 1e20
const WEI_PRICE_TO_MICRO = 10n ** 20n;

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

export function gasCostWei(r: Pick<GasReceipt, "gasUsed" | "effectiveGasPrice" | "l1Fee">): bigint {
  return r.gasUsed * r.effectiveGasPrice + r.l1Fee;
}

/** Gas maliyetinin USDC karşılığı (µUSDC, yukarı yuvarlanır). Panelde şeffaflık için gösterilir. */
export function gasCostMicroUsdc(costWei: bigint, ethUsd: bigint): bigint {
  return ceilDiv(costWei * ethUsd, WEI_PRICE_TO_MICRO);
}

export function settlementFee(costWei: bigint, ethUsd: bigint, policy: FeePolicy = DEFAULT_FEE_POLICY): bigint {
  if (costWei < 0n || ethUsd <= 0n) throw new Error("geçersiz gas maliyeti ya da fiyat");
  const fee = ceilDiv(costWei * ethUsd * BigInt(policy.multiplierBps), WEI_PRICE_TO_MICRO * 10_000n);
  return fee > policy.min ? fee : policy.min;
}
