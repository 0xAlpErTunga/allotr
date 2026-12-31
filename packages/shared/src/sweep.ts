// Sweeping collected USDC to the treasury.
//
// The facilitator's fee collector and the Pro subscription collector pull money from users' grants with keys that live on
// the server. Left there, everything collected would be lost if a key leaked. The sweeper moves the wallet's USDC to the
// treasury address (a wallet whose key is NOT on the server) once per interval, when the balance has reached a minimum:
// the most a leaked key can take is then what accumulates between sweeps.
//
// - The destination is fixed configuration (TREASURY_ADDRESS, else BUDGET_FEE_RECIPIENT), never taken from a request or the
//   database; it can't be the collector itself.
// - It must use the collector's OWN wallet object and run in the collector's job (one after the other): the nonce manager is
//   per account object, so a second object or a concurrent send could reuse a nonce.
// - The time of the last check is persistent (a deploy/restart doesn't reset the daily schedule; otherwise frequent deploys
//   could postpone it forever). A failure (no gas, RPC) is retried an hour later, not every minute.
// - Collecting never needs the collector's USDC (topUp moves money owner → collector), so the whole balance is swept.

import { formatUnits, getAddress, isAddress, parseAbi, zeroAddress, type Account, type Address, type Chain, type Hex, type PublicClient, type Transport, type WalletClient } from "viem";
import { redactRpc } from "./chain.ts";

export type SweepChain = {
  /** The collector's address (the wallet being swept). */
  from: Address;
  balance(): Promise<bigint>;
  /** Sends the transfer and waits for it: the hash and whether it succeeded on-chain. */
  transfer(to: Address, amount: bigint): Promise<{ hash: Hex; ok: boolean }>;
};

export type SweepStatus = {
  to: string;
  min: string; // USDC
  everyHours: number;
  lastCheck: string | null; // ISO
  lastSweep: { at: string; amount: string; tx: string } | null;
  error?: string;
};

export type SweepOutcome = { kind: "not_due" } | { kind: "below_min"; balance: bigint } | { kind: "swept"; amount: bigint; hash: Hex } | { kind: "failed"; error: string };

export type SweeperOptions = {
  chain: SweepChain;
  to: Address;
  /** Sweep only when the balance is at least this (µUSDC). */
  min: bigint;
  intervalSeconds: number;
  /** Persistent time (unix seconds) of the last completed check; `undefined` = never. */
  lastCheck: { get(): number | undefined; set(t: number): void };
  label: string;
  decimals?: number;
  retrySeconds?: number; // after a failure (default 1 h)
  now?: () => number;
  log?: (line: string) => void;
};

export function createSweeper(o: SweeperOptions) {
  if (!isAddress(o.to) || getAddress(o.to) === zeroAddress) throw new Error(`${o.label} sweep: invalid treasury address`);
  if (getAddress(o.to) === getAddress(o.chain.from)) throw new Error(`${o.label} sweep: the treasury can't be the collector itself`);
  if (o.min <= 0n || o.intervalSeconds <= 0) throw new Error(`${o.label} sweep: the minimum and the interval must be positive`);
  const to = getAddress(o.to);
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const log = o.log ?? ((l: string) => console.log(l));
  const retry = o.retrySeconds ?? 3600;
  const fmt = (v: bigint) => formatUnits(v, o.decimals ?? 6);
  let lastSweep: SweepStatus["lastSweep"] = null;
  let error: string | undefined;

  const due = () => {
    const last = o.lastCheck.get();
    return last === undefined || now() - last >= o.intervalSeconds;
  };

  // One sweep at a time: two overlapping jobs would both read the same balance and send it twice (the second reverts and
  // burns gas, or races the nonce).
  let running: Promise<SweepOutcome> | undefined;

  async function sweep(): Promise<SweepOutcome> {
      if (!due()) return { kind: "not_due" };
      const fail = (e: unknown): SweepOutcome => {
        error = redactRpc((e as Error).message).split("\n")[0]; // shown on /health
        // Next attempt in `retry` seconds instead of a full interval.
        o.lastCheck.set(now() - o.intervalSeconds + retry);
        log(`!!! ${o.label} sweep to ${to} failed (retry in ${Math.round(retry / 60)} min): ${error}`);
        return { kind: "failed", error };
      };
      let balance: bigint;
      try {
        balance = await o.chain.balance();
      } catch (e) {
        return fail(e);
      }
      if (balance < o.min) {
        o.lastCheck.set(now());
        error = undefined;
        return { kind: "below_min", balance };
      }
      try {
        const { hash, ok } = await o.chain.transfer(to, balance);
        if (!ok) return fail(new Error(`transaction reverted (${hash})`));
        o.lastCheck.set(now());
        error = undefined;
        lastSweep = { at: new Date(now() * 1000).toISOString(), amount: fmt(balance), tx: hash };
        log(`${o.label}: swept ${fmt(balance)} USDC to the treasury ${to} (${hash})`);
        return { kind: "swept", amount: balance, hash };
      } catch (e) {
        return fail(e);
      }
  }

  return {
    due,
    /** Checks (if due) and sweeps the whole balance when it's at least the minimum. Never throws. A call while one runs gets its result. */
    run(): Promise<SweepOutcome> {
      running ??= sweep().finally(() => (running = undefined));
      return running;
    },
    status(): SweepStatus {
      const last = o.lastCheck.get();
      return {
        to, min: fmt(o.min), everyHours: o.intervalSeconds / 3600,
        lastCheck: last === undefined ? null : new Date(last * 1000).toISOString(),
        lastSweep, ...(error && { error }),
      };
    },
  };
}

export type Sweeper = ReturnType<typeof createSweeper>;

const transferAbi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address to, uint256 amount) returns (bool)",
]);

/** viem adapter: the token balance of the wallet's account and a plain ERC-20 transfer from it (waits for the receipt). */
export function viemSweepChain(o: { publicClient: PublicClient<Transport, Chain>; wallet: WalletClient<Transport, Chain, Account>; token: Address }): SweepChain {
  const from = o.wallet.account.address;
  return {
    from,
    balance: () => o.publicClient.readContract({ address: o.token, abi: transferAbi, functionName: "balanceOf", args: [from] }),
    async transfer(to, amount) {
      const hash = await o.wallet.writeContract({ address: o.token, abi: transferAbi, functionName: "transfer", args: [to, amount], chain: o.wallet.chain, account: o.wallet.account });
      // checkReplacement: the receipt of another transaction with the same nonce says nothing about this one
      const receipt = await o.publicClient.waitForTransactionReceipt({ hash, timeout: 120_000, checkReplacement: false });
      return { hash, ok: receipt.status === "success" };
    },
  };
}

/** The treasury from the environment: TREASURY_ADDRESS, else BUDGET_FEE_RECIPIENT (where relay fees already go). */
export function treasuryFromEnv(env: Record<string, string | undefined>): Address | undefined {
  const v = (env.TREASURY_ADDRESS || env.BUDGET_FEE_RECIPIENT)?.trim();
  if (!v) return undefined;
  if (!isAddress(v)) throw new Error("TREASURY_ADDRESS / BUDGET_FEE_RECIPIENT is not a valid address");
  return getAddress(v);
}

/** Sweep settings from the environment: SWEEP_MIN_USDC (default 10), SWEEP_HOURS (default 24). */
export function sweepPolicyFromEnv(env: Record<string, string | undefined>): { min: bigint; intervalSeconds: number } {
  const min = env.SWEEP_MIN_USDC ?? "10";
  const hours = Number(env.SWEEP_HOURS ?? 24);
  if (!/^\d+(\.\d{1,6})?$/.test(min) || Number(min) <= 0) throw new Error("SWEEP_MIN_USDC must be a positive USDC amount");
  if (!(hours > 0)) throw new Error("SWEEP_HOURS must be positive");
  const [i, f = ""] = min.split(".");
  return { min: BigInt(i) * 1_000_000n + BigInt(f.padEnd(6, "0")), intervalSeconds: Math.round(hours * 3600) };
}
