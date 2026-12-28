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
    /** The balance in wei, or null when the last read failed or there was none yet (then nothing is known for sure). */
    wei: (): bigint | null => (error === undefined ? balance : null),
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

// Gas price gate: work that can wait (a background buffer top-up, the idle refund) is held while gas is expensive.
//
// The relay pays the gas of top-ups and refunds, while its fee is a share of what agents spend: it doesn't rise with the gas
// price. On a congested day each transaction can cost many times the usual, so work nobody is waiting for is postponed until the
// price comes back down. Work someone IS waiting for (the top-up a payment needs, a refund the user asked for) never asks the gate.
// An unreadable price lets the work through: a broken RPC must not postpone refunds forever.

export type GasPriceGateOptions = {
  read: () => Promise<bigint>; // current gas price (wei)
  max: bigint; // above this, deferrable work waits (wei); 0 = never wait
  label: string;
  log?: (line: string) => void;
  cacheMs?: number; // a read is reused this long (default 30 s): one read serves every account's tick
  now?: () => number; // ms
  intervalMs?: number; // how often start() reads the price for status() (default 5 min)
};

export function createGasPriceGate(o: GasPriceGateOptions) {
  const log = o.log ?? ((l: string) => console.warn(l));
  const now = o.now ?? Date.now;
  const cacheMs = o.cacheMs ?? 30_000;
  let price: bigint | null = null;
  let readAt = -Infinity;
  let checkedAt: number | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let reading: Promise<bigint | null> | undefined;
  let high = false;
  const gwei = (w: bigint) => formatGwei(w);

  async function current(): Promise<bigint | null> {
    if (now() - readAt < cacheMs) return price;
    reading ??= o
      .read()
      .then((p) => {
        price = p;
        readAt = now();
        checkedAt = readAt;
        return p;
      })
      .catch(() => null) // unknown: let the work through (the last known price isn't trusted either)
      .finally(() => (reading = undefined));
    return reading;
  }

  return {
    /** True while the gas price is above the limit: deferrable work should wait for a later round. */
    async defer(): Promise<boolean> {
      if (o.max <= 0n) return false;
      const p = await current();
      const isHigh = p !== null && p > o.max;
      if (isHigh !== high) {
        high = isHigh;
        log(isHigh
          ? `⚠ ${o.label}: gas price ${gwei(p!)} gwei is above ${gwei(o.max)}; background top-ups and idle refunds wait`
          : `${o.label}: gas price back to ${p === null ? "unknown" : `${gwei(p)} gwei`}; deferred work resumes`);
      }
      return isHigh;
    },
    /** Reads the price now and then regularly, so that status() shows one even when no work has asked the gate yet. Never rejects;
     * doesn't keep the process alive. A gate that is off reads nothing. */
    async start(): Promise<void> {
      if (o.max <= 0n) return;
      if (!timer) {
        timer = setInterval(() => void current(), o.intervalMs ?? 5 * 60_000);
        timer.unref?.();
      }
      await current();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
    /** `price`: the last one read; `checkedAt`: when that was (an old time means the reads are failing). */
    status: () => ({ price: price === null ? null : gwei(price), max: gwei(o.max), high, checkedAt: checkedAt === null ? null : new Date(checkedAt).toISOString() }),
  };
}

export type GasPriceGate = ReturnType<typeof createGasPriceGate>;

function formatGwei(w: bigint): string {
  const s = (Number(w) / 1e9).toFixed(4);
  return s.replace(/\.?0+$/, "") || "0";
}
