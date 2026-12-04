// Credit check: if a seller skips paying, our loss stays limited to a small amount known in advance
// (design: docs/design/hosted-facilitator.md → "Collecting the fee").
//
// Before every /settle:
//   unpaid debt + in-flight settlements + this settlement's largest possible fee
//       ≤ min(on-chain capacity, debt cap)
//   capacity = Σ per owner min(grants' remaining (available), owner's USDC balance, allowance to SpendController)
// If it doesn't hold, the settlement isn't sent at all (we don't spend gas on a settlement it can't pay for).
//
// Thresholds (first and second round decisions):
//   collection threshold  T  = max(0.10 USDC, 50 × collection gas cost)       → collection cost ≤ ~2%
//   debt cap                 = 1.25 × T for a new account, max(1 USDC, 3 × T) for a trusted one
//   trusted account          = at least 1 USDC collected successfully + 7 days since the first settlement + last collection didn't fail
// Collection gas cost estimate: the average gas cost of recent settlements (collection ~60–76k gas, settlement ~86k: an upper estimate).

import { getAddress, type Address } from "viem";
import type { FeePolicy } from "./fee.ts";
import type { BillingStore, FeeGrant } from "./store.ts";

/** Reading from the chain (fake in tests). */
export interface FeeGrantChain {
  readonly collector: Address; // the fee grants' agent
  readonly usdc: Address;
  grant(id: bigint): Promise<{ owner: Address; agent: Address; token: Address; revoked: boolean; expiry: number } | null>;
  available(id: bigint): Promise<bigint>;
  balance(owner: Address): Promise<bigint>;
  allowance(owner: Address): Promise<bigint>;
}

export type CreditPolicy = {
  minThreshold: bigint; // 0.10 USDC
  thresholdGasMultiple: bigint; // 50
  newAccountCapNum: bigint; // 5 / 4 = 1.25
  newAccountCapDen: bigint;
  trustedCapMin: bigint; // 1 USDC
  trustedCapMultiple: bigint; // 3
  trustAfterCollected: bigint; // 1 USDC
  trustAfterSeconds: number; // 7 days
  maxAgeSeconds: number; // if the oldest unpaid fee is older than this, collect without waiting for the threshold (24 h)
  cacheMs: number; // chain read cache (30 s)
};

export const DEFAULT_CREDIT_POLICY: CreditPolicy = {
  minThreshold: 100_000n,
  thresholdGasMultiple: 50n,
  newAccountCapNum: 5n,
  newAccountCapDen: 4n,
  trustedCapMin: 1_000_000n,
  trustedCapMultiple: 3n,
  trustAfterCollected: 1_000_000n,
  trustAfterSeconds: 7 * 86_400,
  maxAgeSeconds: 86_400,
  cacheMs: 30_000,
};

/**
 * The policy with the (test) overrides from the environment: FACILITATOR_MIN_COLLECT (USDC), FACILITATOR_COLLECT_GAS_MULTIPLE,
 * FACILITATOR_COLLECT_MAX_AGE (seconds). The facilitator, the MCP panel and the dev tools all build it here, so the panel shows
 * the same threshold and cap the facilitator enforces.
 */
export function creditPolicyFromEnv(env: Record<string, string | undefined> = process.env): CreditPolicy {
  const p = { ...DEFAULT_CREDIT_POLICY };
  if (env.FACILITATOR_MIN_COLLECT) {
    if (!/^\d+(\.\d{1,6})?$/.test(env.FACILITATOR_MIN_COLLECT)) throw new Error("FACILITATOR_MIN_COLLECT must be a USDC amount (e.g. 0.10)");
    const [w, f = ""] = env.FACILITATOR_MIN_COLLECT.split(".");
    p.minThreshold = BigInt(w!) * 1_000_000n + BigInt(f.padEnd(6, "0"));
  }
  if (env.FACILITATOR_COLLECT_GAS_MULTIPLE) {
    if (!/^\d{1,6}$/.test(env.FACILITATOR_COLLECT_GAS_MULTIPLE)) throw new Error("FACILITATOR_COLLECT_GAS_MULTIPLE must be a whole number");
    p.thresholdGasMultiple = BigInt(env.FACILITATOR_COLLECT_GAS_MULTIPLE);
  }
  if (env.FACILITATOR_COLLECT_MAX_AGE) {
    const n = Number(env.FACILITATOR_COLLECT_MAX_AGE);
    if (!Number.isInteger(n) || n <= 0) throw new Error("FACILITATOR_COLLECT_MAX_AGE must be a positive number of seconds");
    p.maxAgeSeconds = n;
  }
  return p;
}

/** The amount collectable per grant (the owner's balance/allowance shared among the grants). */
export type GrantCapacity = { grant: FeeGrant; cap: bigint };

export function createCredit(o: {
  store: BillingStore;
  chain: FeeGrantChain;
  fee: FeePolicy;
  policy?: CreditPolicy;
  now?: () => number; // ms
}) {
  const p = o.policy ?? DEFAULT_CREDIT_POLICY;
  const now = o.now ?? Date.now;
  const cache = new Map<string, { at: number; grants: GrantCapacity[] }>();
  const reserved = new Map<string, bigint>(); // account → largest fees reserved for in-flight settlements

  /**
   * The account's valid fee grants and how much can be collected from each. Invalid grants (revoked, expired,
   * agent isn't the collector, token isn't USDC, owner differs from the record) count as 0.
   */
  async function capacities(account: string, fresh = false): Promise<GrantCapacity[]> {
    const hit = cache.get(account);
    if (!fresh && hit && now() - hit.at < p.cacheMs) return hit.grants;
    const grants = o.store.listFeeGrants(account);
    const nowSec = Math.floor(now() / 1000);
    const owners = new Map<string, { left: bigint | undefined; items: { g: FeeGrant; avail: bigint }[] }>();
    for (const g of grants) {
      const info = await o.chain.grant(g.grantId);
      const valid = info && !info.revoked && info.expiry >= nowSec
        && getAddress(info.agent) === getAddress(o.chain.collector)
        && getAddress(info.token) === getAddress(o.chain.usdc)
        && getAddress(info.owner) === getAddress(g.owner);
      const avail = valid ? await o.chain.available(g.grantId) : 0n;
      const key = getAddress(g.owner);
      const e = owners.get(key) ?? { left: undefined, items: [] };
      e.items.push({ g, avail });
      owners.set(key, e);
    }
    const out: GrantCapacity[] = [];
    for (const [owner, e] of owners) {
      // What can really be pulled from the owner's wallet: balance and the allowance given to the contract (shared among grants).
      let left = e.items.some((i) => i.avail > 0n)
        ? min(await o.chain.balance(owner as Address), await o.chain.allowance(owner as Address))
        : 0n;
      for (const i of e.items) {
        const cap = min(i.avail, left);
        left -= cap;
        out.push({ grant: i.g, cap });
      }
    }
    cache.set(account, { at: now(), grants: out });
    return out;
  }

  /** Collection gas cost estimate from recent settlements (µUSDC) and the largest possible fee of a single settlement. */
  function estimates(): { pullCost: bigint; maxFee: bigint } {
    const r = o.store.recentCosts(Math.floor(now() / 1000) - 86_400);
    const pullCost = r.gasCostsMicro.length ? r.gasCostsMicro.reduce((a, b) => a + b, 0n) / BigInt(r.gasCostsMicro.length) : 0n;
    // Gas can spike: 1.5× the largest observed fee, at least 2× the floor.
    const maxFee = max((r.maxFee * 3n) / 2n, o.fee.min * 2n);
    return { pullCost, maxFee };
  }

  function threshold(): bigint {
    return max(p.minThreshold, p.thresholdGasMultiple * estimates().pullCost);
  }

  function trusted(account: string): boolean {
    const s = o.store.standing(account);
    return s.collected >= p.trustAfterCollected
      && s.firstChargeAt !== undefined && Math.floor(now() / 1000) - s.firstChargeAt >= p.trustAfterSeconds
      && s.lastCollection !== "failed";
  }

  function debtCap(account: string): bigint {
    const t = threshold();
    return trusted(account) ? max(p.trustedCapMin, p.trustedCapMultiple * t) : (t * p.newAccountCapNum) / p.newAccountCapDen;
  }

  /** Debt: computed unpaid fees + an estimate for uncomputed ones + in-flight settlements. */
  function exposure(account: string, maxFee: bigint): bigint {
    const d = o.store.debt(account);
    return d.computed + BigInt(d.uncomputed) * maxFee + (reserved.get(account) ?? 0n);
  }

  return {
    capacities,
    threshold,
    debtCap,
    trusted,

    /**
     * Before a settlement: if there's room, reserves room for this settlement's largest fee and returns a release function
     * (to be called when the settlement ends — after the fee is written to the ledger). Without room, the reason.
     */
    async reserve(account: string): Promise<{ ok: true; release: () => void } | { ok: false; reason: string; limit: bigint; exposure: bigint }> {
      const { maxFee } = estimates();
      const caps = await capacities(account);
      const capacity = caps.reduce((s, c) => s + c.cap, 0n);
      const limit = min(capacity, debtCap(account));
      const need = exposure(account, maxFee) + maxFee;
      if (need > limit) {
        const reason = caps.length === 0
          ? "no fee grant (give Allotr a fee grant in the panel)"
          : capacity < debtCap(account)
            ? "not enough left in the fee grant (grant limit, USDC balance or allowance)"
            : "unpaid fees reached the debt cap (waiting for collection)";
        return { ok: false, reason, limit, exposure: need - maxFee };
      }
      reserved.set(account, (reserved.get(account) ?? 0n) + maxFee);
      let done = false;
      return {
        ok: true,
        release: () => {
          if (done) return;
          done = true;
          const left = (reserved.get(account) ?? 0n) - maxFee;
          if (left > 0n) reserved.set(account, left);
          else reserved.delete(account);
        },
      };
    },

    /** Is a collection due: the debt passed the threshold or the oldest unpaid fee is too old. */
    due(account: string): boolean {
      const d = o.store.debt(account);
      if (d.computed === 0n) return false;
      if (d.computed >= threshold()) return true;
      return d.oldestUncollected !== undefined && Math.floor(now() / 1000) - d.oldestUncollected >= p.maxAgeSeconds;
    },

    invalidate: (account: string) => void cache.delete(account),
  };
}

export type Credit = ReturnType<typeof createCredit>;

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const max = (a: bigint, b: bigint) => (a > b ? a : b);
