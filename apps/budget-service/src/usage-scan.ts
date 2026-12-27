// The background round of the usage fee ledger. Fees are quoted and charged after a scan of their own (spend.ts), so this one only
// has to keep the distance to the chain's head small: public RPCs cap eth_getLogs at 200 blocks, and catching up on a long gap
// would take many calls right when someone waits for a top-up.

import type { UsageFeeLedger } from "@allotrxyz/spend-controller";

/**
 * Default interval. Base makes a block every 2 s: 150 blocks, one range of 200 with 100 s to spare for a late timer. Every round
 * costs three RPC calls (the head and two getLogs) whether anything happened or not, so a shorter one is money for nothing.
 */
export const USAGE_SCAN_SECONDS = 300;
const RETRY_SECONDS = 15;

/**
 * Scans now, then `seconds` after the last scan that reached the head, whoever started it (a top-up's own scan postpones the
 * background one). A failed round is retried after 15 s, then 30, 60… up to the interval; a round that couldn't reach the head
 * (a long outage behind it) goes on after 15 s. Logs an outage once, and its end.
 */
export function startUsageScan(o: {
  usage: Pick<UsageFeeLedger, "tick" | "scanAge">;
  seconds: number;
  log?: (m: string) => void;
  error?: (m: string) => void;
}): { stop(): void } {
  if (!Number.isFinite(o.seconds) || o.seconds < 1 || o.seconds > 86_400) throw new Error("BUDGET_USAGE_SCAN_SECONDS must be a number of seconds between 1 and 86400");
  const interval = o.seconds * 1000;
  const first = Math.min(RETRY_SECONDS * 1000, interval);
  let retry = first;
  let failing = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  /** ms until the ledger is `interval` old; undefined = it isn't level with the chain (never was, or too long ago). */
  const rest = () => {
    const age = o.usage.scanAge();
    return age !== undefined && age < interval ? interval - age : undefined;
  };
  const wait = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(round, ms);
    timer.unref();
  };
  async function round() {
    const left = rest();
    if (left !== undefined) return wait(left); // someone scanned since: not due yet
    try {
      await o.usage.tick();
      if (failing) o.log?.("usage scan recovered");
      failing = false;
      retry = first;
      wait(rest() ?? first);
    } catch (e) {
      if (!failing) o.error?.(`usage scan failed (retrying): ${(e as Error).message.split("\n")[0]}`);
      failing = true;
      wait(retry);
      retry = Math.min(retry * 2, interval);
    }
  }
  void round();
  return {
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
