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

/** GATEWAY_FREE=1: no fee and no share on payments through Circle Gateway. The facilitator charges by it and the panel shows it. */
export const gatewayFreeFromEnv = (env: Record<string, string | undefined> = process.env): boolean => env.GATEWAY_FREE === "1";
export const NO_GATEWAY_FEE: GatewayFeePolicy = { bps: 0, max: 0n };

/** `carry` and the returned `carry`: what's left over in 1/10 000 of a µUSDC (0 … 9 999). */
export function gatewayFee(amount: bigint, carry: bigint, policy: GatewayFeePolicy = DEFAULT_GATEWAY_FEE): { fee: bigint; carry: bigint } {
  if (amount < 0n || carry < 0n || carry >= 10_000n) throw new Error("invalid amount or carry");
  const share = amount * BigInt(policy.bps);
  if (share >= policy.max * 10_000n) return { fee: policy.max, carry };
  return { fee: (share + carry) / 10_000n, carry: (share + carry) % 10_000n };
}

// ── Our share of a sale made without code (apps/sell-proxy) ─────────────────
// On top of the ordinary settlement fee, only for payments that came through the sell proxy (the API key made for it says so).
// Rounded down, the fraction carried over to the account's next sale like above.

export type SellFeePolicy = { bps: number; introBps: number; introDays: number };

/** Decision (2026-12-27): 2% of the sale; 1% for the first 3 months of a seller approved with the introductory rate. */
export const DEFAULT_SELL_FEE: SellFeePolicy = { bps: 200, introBps: 100, introDays: 90 };

/** SELL_FEE_BPS, SELL_FEE_INTRO_BPS, SELL_FEE_INTRO_DAYS. The facilitator charges by it and the panel shows it. */
export function sellFeeFromEnv(env: Record<string, string | undefined> = process.env): SellFeePolicy {
  const read = (name: string, fallback: number, max: number) => {
    const v = env[name];
    if (v === undefined || v === "") return fallback;
    if (!/^\d{1,4}$/.test(v) || Number(v) > max) throw new Error(`${name} must be a whole number from 0 to ${max}`);
    return Number(v);
  };
  const bps = read("SELL_FEE_BPS", DEFAULT_SELL_FEE.bps, 2_000);
  const p = { bps, introBps: read("SELL_FEE_INTRO_BPS", Math.min(DEFAULT_SELL_FEE.introBps, bps), 2_000), introDays: read("SELL_FEE_INTRO_DAYS", DEFAULT_SELL_FEE.introDays, 3_650) };
  if (p.introBps > p.bps) throw new Error("SELL_FEE_INTRO_BPS can't be higher than SELL_FEE_BPS");
  return p;
}

/** `carry` as in `gatewayFee`: 1/10 000 of a µUSDC (0 … 9 999). */
export function saleShare(amount: bigint, carry: bigint, bps: number): { share: bigint; carry: bigint } {
  if (amount < 0n || carry < 0n || carry >= 10_000n) throw new Error("invalid amount or carry");
  const total = amount * BigInt(bps) + carry;
  return { share: total / 10_000n, carry: total % 10_000n };
}
