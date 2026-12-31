// What the relay may lose in gas: transactions that failed on-chain, and revokes of grants it didn't make (nobody paid for those).
//
// One sum for everything would let whoever uses it up stop the others too. So each kind has its own part, and a used-up part only
// holds back requests of that kind from people the relay doesn't know yet (spend.ts decides who that is). Stopping a grant the
// relay made isn't held back by any of this.
//
// Counted over the last 24 hours, not per calendar day: no fresh allowance at midnight. In memory: a restart starts at zero.

import { formatEther } from "viem";

/** keys: grants signed by plain keys; contracts: grants signed by smart wallets; revokes: see above. */
export type LossKind = "keys" | "contracts" | "revokes";
const PART: Record<LossKind, bigint> = { keys: 40n, contracts: 40n, revokes: 20n }; // percent
const HELD_BACK: Record<LossKind, string> = {
  keys: "grants from new wallets",
  contracts: "grants from new smart wallets",
  revokes: "free revokes of grants the relay didn't make",
};
const DAY = 86_400;
/** What a transaction is taken to have cost when its receipt can't be read: 1 million gas at 0.007 gwei. */
const UNREAD_WEI = 7_000_000_000_000n;

export function createLossBudget(o: { maxWei: bigint; now: () => number; log: (m: string) => void }) {
  const losses: Record<LossKind, { at: number; wei: bigint }[]> = { keys: [], contracts: [], revokes: [] };
  const told: Record<LossKind, 0 | 1 | 2> = { keys: 0, contracts: 0, revokes: 0 }; // 1: half used, 2: used up
  const part = (k: LossKind) => (o.maxWei * PART[k]) / 100n;
  const lost = (k: LossKind): bigint => {
    const list = losses[k];
    while (list.length && list[0]!.at <= o.now() - DAY) list.shift();
    return list.reduce((a, x) => a + x.wei, 0n);
  };
  return {
    /** Is there anything left of this kind's part? Always, when the limit is off (0). */
    room: (k: LossKind): boolean => o.maxWei === 0n || lost(k) < part(k),
    /** `wei` undefined: the cost couldn't be read. */
    add(k: LossKind, wei: bigint | undefined): void {
      losses[k].push({ at: o.now(), wei: wei ?? UNREAD_WEI });
      if (o.maxWei === 0n) return;
      const sum = lost(k), max = part(k);
      const level = sum >= max ? 2 : sum * 2n >= max ? 1 : 0;
      if (level > told[k]) {
        const said = `${formatEther(sum)} of ${formatEther(max)} ETH in 24 h`;
        if (level === 2) o.log(`!!! URGENT the relay's daily limit for lost gas is used up (${said}): ${HELD_BACK[k]} are refused until it frees up again. Grants the relay made can still be stopped.`);
        else o.log(`!!! half of the relay's daily limit for lost gas is used (${said}); past it ${HELD_BACK[k]} are refused`);
      }
      told[k] = level;
    },
    /** For /health (ETH in the last 24 hours). */
    status: () => ({ maxPerDay: formatEther(o.maxWei), last24h: Object.fromEntries((Object.keys(losses) as LossKind[]).map((k) => [k, formatEther(lost(k))])) }),
  };
}
export type LossBudget = ReturnType<typeof createLossBudget>;
