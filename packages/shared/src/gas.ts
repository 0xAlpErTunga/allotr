// Gas balance monitoring: the ETH balance of the service wallets that send transactions (facilitator, relay).
//
// If ETH runs out, the facilitator can't settle and the relay can't send top-ups/refunds; the error only shows up on the first transaction.
// This monitor reads the balance regularly, warns once when it drops below the threshold (no constant log noise), and logs
// again when it recovers. The state is shown in /health. A low balance is NOT a liveness failure: the service keeps running and
// read endpoints (verify, info) are unaffected; it doesn't change the `ok` field, so the host's health check won't restart the machine.

import { formatEther } from "viem";
import { redactRpc } from "./chain.ts";

export type GasStatus = {
  address: string;
  balance: string | null; // ETH, null if it couldn't be read
  min: string; // warning threshold, ETH
  low: boolean;
  checkedAt: string | null; // last successful read (ISO)
  error?: string; // last read error (RPC)
};

export type GasMonitorOptions = {
  address: string;
  read: () => Promise<bigint>; // current balance (wei)
  min: bigint; // warning threshold (wei)
  label: string; // service name in the log
  log?: (line: string) => void;
  intervalMs?: number; // default 5 min
  now?: () => Date;
};

export function createGasMonitor(o: GasMonitorOptions) {
  const log = o.log ?? ((l: string) => console.warn(l));
  const now = o.now ?? (() => new Date());
  let balance: bigint | null = null;
  let checkedAt: Date | null = null;
  let error: string | undefined;
  let warned = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  async function check(): Promise<GasStatus> {
    try {
      balance = await o.read();
      checkedAt = now();
      error = undefined;
      const low = balance < o.min;
      if (low && !warned) {
        warned = true;
        log(`⚠ ${o.label}: gas balance low (${formatEther(balance)} ETH < ${formatEther(o.min)}), send ETH to ${o.address}`);
      } else if (!low && warned) {
        warned = false;
        log(`${o.label}: gas balance sufficient again (${formatEther(balance)} ETH)`);
      }
    } catch (e) {
      // An RPC error doesn't make the balance "low"; the last known value stays.
      error = redactRpc((e as Error).message).split("\n")[0].slice(0, 200); // shown on the public /health
    }
    return status();
  }

  function status(): GasStatus {
    return {
      address: o.address,
      balance: balance === null ? null : formatEther(balance),
      min: formatEther(o.min),
      low: balance !== null && balance < o.min,
      checkedAt: checkedAt?.toISOString() ?? null,
      ...(error ? { error } : {}),
    };
  }

  return {
    check,
    status,
    /** Does the first read and starts the regular checks (doesn't keep the process alive). */
    start(): Promise<GasStatus> {
      if (!timer) {
        timer = setInterval(() => void check(), o.intervalMs ?? 5 * 60_000);
        timer.unref?.();
      }
      return check();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}

export type GasMonitor = ReturnType<typeof createGasMonitor>;
