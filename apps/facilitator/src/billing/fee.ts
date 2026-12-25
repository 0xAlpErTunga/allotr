// Settlement fee: the REAL gas cost in the receipt (L2 execution + L1 data fee) × ETH/USD × multiplier, with a floor.
//
//   maliyet (wei)  = gasUsed × effectiveGasPrice + l1Fee
//   fee (µUSDC)  = max(min, ⌈cost × ethUsd × multiplierBps / (1e18 × 1e8 / 1e6 × 1e4)⌉)
//
// ethUsd is an integer with 8 decimals (Chainlink format: $1668.10 → 166810000000). All math in bigint with a single
// division (no intermediate rounding), rounded up: a fraction-of-a-cent difference is our loss, not the seller's.

export type FeePolicy = { multiplierBps: number; min: bigint };

/** Decision (2026-11-27): cost × 1.25, at least 0.001 USDC. */
export const DEFAULT_FEE_POLICY: FeePolicy = { multiplierBps: 12_500, min: 1_000n };

export type GasReceipt = { status: "success" | "reverted"; gasUsed: bigint; effectiveGasPrice: bigint; l1Fee: bigint };

// wei (1e18) × fiyat (1e8) → µUSDC (1e6): 1e18 × 1e8 / 1e6 = 1e20
const WEI_PRICE_TO_MICRO = 10n ** 20n;

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

export function gasCostWei(r: Pick<GasReceipt, "gasUsed" | "effectiveGasPrice" | "l1Fee">): bigint {
  return r.gasUsed * r.effectiveGasPrice + r.l1Fee;
}

/** The USDC equivalent of the gas cost (µUSDC, rounded up). Shown in the panel for transparency. */
export function gasCostMicroUsdc(costWei: bigint, ethUsd: bigint): bigint {
  return ceilDiv(costWei * ethUsd, WEI_PRICE_TO_MICRO);
}

export function settlementFee(costWei: bigint, ethUsd: bigint, policy: FeePolicy = DEFAULT_FEE_POLICY): bigint {
  if (costWei < 0n || ethUsd <= 0n) throw new Error("invalid gas cost or price");
  const fee = ceilDiv(costWei * ethUsd * BigInt(policy.multiplierBps), WEI_PRICE_TO_MICRO * 10_000n);
  return fee > policy.min ? fee : policy.min;
}

// ── Circle Gateway payments ─────────────────────────────────────────────────
// No transaction of ours, so no gas to pass on: a share of the amount instead, and never more than the smallest fee of an ordinary
// settlement (at 0.10 USDC and above the two are equal). 1% of a 0.00001 USDC payment is a tenth of the smallest USDC unit, so the
// rest that doesn't fill a unit is carried over to the account's next payment instead of being rounded up (up would be 10%).

export type GatewayFeePolicy = { bps: number; max: bigint };

/** Decision (2026-12-26): 1% of the amount, no minimum, at most 0.001 USDC. */
export const DEFAULT_GATEWAY_FEE: GatewayFeePolicy = { bps: 100, max: DEFAULT_FEE_POLICY.min };

/** `carry` and the returned `carry`: what's left over in 1/10 000 of a µUSDC (0 … 9 999). */
export function gatewayFee(amount: bigint, carry: bigint, policy: GatewayFeePolicy = DEFAULT_GATEWAY_FEE): { fee: bigint; carry: bigint } {
  if (amount < 0n || carry < 0n || carry >= 10_000n) throw new Error("invalid amount or carry");
  const share = amount * BigInt(policy.bps);
  if (share >= policy.max * 10_000n) return { fee: policy.max, carry };
  return { fee: (share + carry) / 10_000n, carry: (share + carry) % 10_000n };
}
