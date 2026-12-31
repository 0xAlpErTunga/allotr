// What a top-up → refund cycle costs the relay in gas, in USDC units at the prices right now. A refund pays at least this much in fees
// (fee-ledger.ts), so that however expensive the network gets, going round and round with the same money isn't at the relay's expense.

import type { CycleCost } from "@allotrxyz/spend-controller";

// Measured on Base (2026-12): a top-up 118-126k, the fee's transfer 86-98k, the refund's 81-86k. A deposit at Circle (~129k) and a
// withdrawal from there (~135k) are counted as top-ups (fee-ledger.ts).
const TOPUP_GAS = 122_000n;
const TRANSFER_GAS = 88_000n;
/** A quote stays good for about this long; the reads behind it are shared. */
const FRESH_MS = 10_000;

/** `usdc`: this much gas at the prices right now, in USDC units. The result is null while the prices can't be read. */
export function createRefundCost(o: { gasPrice: () => Promise<bigint>; usdc: (wei: bigint) => Promise<bigint>; now?: () => number; log?: (m: string) => void }) {
  const now = o.now ?? Date.now;
  let last: { at: number; cost: Promise<CycleCost | null> } | undefined;
  const read = async (): Promise<CycleCost | null> => {
    try {
      const MILLION = 1_000_000n;
      const perMillion = await o.usdc((await o.gasPrice()) * MILLION);
      return ({ topUps, grants }) => ((BigInt(topUps) * TOPUP_GAS + BigInt(grants + 1) * TRANSFER_GAS) * perMillion + MILLION - 1n) / MILLION;
    } catch (e) {
      o.log?.(`couldn't read the gas or ETH price, refunds pay only the minimum: ${(e as Error).message.split("\n")[0]}`);
      return null;
    }
  };
  return (): Promise<CycleCost | null> => {
    if (!last || now() - last.at >= FRESH_MS) last = { at: now(), cost: read() };
    return last.cost;
  };
}
