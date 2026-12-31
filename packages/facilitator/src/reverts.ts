// Settlement transactions that reverted. Each one is kept with its gas cost, its payer and the caller that handed the check in. A
// single revert is ordinary (the payer's balance can change between our last look and the block); many in a short time need a person.

import { formatEther } from "viem";
import type { RevertedSettlement } from "./ports.ts";

export interface RevertStore {
  /** Keeps the revert; false if this transaction is already there. `at`: unix seconds. */
  addRevert(r: RevertedSettlement, at: number): boolean;
  /** The reverts recorded after `at` (unix seconds). */
  revertsSince(at: number): RevertedSettlement[];
}

const WINDOW_SECONDS = 3_600;
const TOP = 3;

export function createRevertWatch(o: {
  store: RevertStore;
  threshold?: number; // this many within an hour is an alert (default 20)
  log?: (line: string) => void;
  now?: () => number; // unix seconds
  onNew?: (r: RevertedSettlement) => void; // each reverted transaction once
}) {
  const threshold = o.threshold ?? 20;
  const log = o.log ?? ((l: string) => console.warn(l));
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  let alertedAt = -Infinity; // in memory: a restart may repeat one alert

  const top = (values: string[]) => {
    const counts = new Map<string, number>();
    for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1]).slice(0, TOP).map(([v, n]) => `${v} (${n})`).join(", ");
  };

  return {
    /** Never throws: the settlement's answer doesn't depend on this bookkeeping. The same transaction counts once. */
    record(r: RevertedSettlement): void {
      try {
        const t = now();
        if (!o.store.addRevert(r, t)) return;
        o.onNew?.(r);
        log(`[facilitator] settlement ${r.txHash} reverted on-chain: ${formatEther(r.gasCostWei)} ETH gas, payer ${r.payer}, handed in by ${r.owner ?? "unknown"}`);
        if (t - alertedAt < WINDOW_SECONDS) return;
        const recent = o.store.revertsSince(t - WINDOW_SECONDS);
        if (recent.length < threshold) return;
        alertedAt = t;
        const cost = recent.reduce((sum, x) => sum + x.gasCostWei, 0n);
        // The "!!!" lines are emailed to the admins (at most 500 characters of them)
        log(`[facilitator] !!! ${recent.length} settlements reverted in the last hour, ${formatEther(cost)} ETH gas. Payers: ${top(recent.map((x) => x.payer))}. Handed in by: ${top(recent.map((x) => x.owner ?? "unknown"))}`);
      } catch (e) {
        log(`[facilitator] a reverted settlement (${r.txHash}) couldn't be recorded: ${(e as Error).message}`);
      }
    },
  };
}

export type RevertWatch = ReturnType<typeof createRevertWatch>;
