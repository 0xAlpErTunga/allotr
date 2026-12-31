// Credit check: if a seller skips paying, our loss stays limited to a small amount known in advance.
//
// Before every /settle:
//   unpaid debt + in-flight settlements + this settlement's largest possible fee
//       ≤ min(on-chain capacity, debt cap)
//   capacity = Σ per owner min(grants' remaining (available), owner's USDC balance, allowance to SpendController)
// If it doesn't hold, the settlement isn't sent at all (we don't spend gas on a settlement it can't pay for).
//
// Our share of a sale made without code (sell proxy) is part of the debt, but it isn't gas we spend: it counts against the
// on-chain capacity (a sale whose share the grant can't pay is refused) and not against the debt cap, which bounds our cost.
//
// Thresholds (first and second round decisions):
//   collection threshold  T  = max(0.10 USDC, 50 × collection gas cost)       → collection cost ≤ ~2%
//     … for a new account    = what was collected from it so far, from 0.02 USDC (10 × collection gas cost) up to T:
//     the first fees are collected in small steps
//   debt cap                 = max(0.50 USDC, 1.25 × T) for a new account, max(1 USDC, 3 × T) for a trusted one
//     … for a new account not more than 3 × its own threshold (0.06 USDC at first) or 6 × what was collected from it, and its largest unpaid fee: the full cap is there
//     once 0.09 USDC were collected
//     (0.50: at 1.25 × T a new shop with a rush of buyers was refused until the next collection)
//   trusted account          = at least 1 USDC collected successfully + 7 days since the first settlement + last collection didn't fail
// Collection gas cost estimate: the average gas cost of recent settlements (collection ~60–76k gas, settlement ~86k: an upper estimate).

import { getAddress, type Address } from "viem";
import { capMap, MAX_LIMITER_KEYS } from "@allotrxyz/shared";
import type { FeePolicy } from "./fee.ts";
import type { BillingStore, FeeGrant } from "./store.ts";

/** Reading from the chain (fake in tests). */
export interface FeeGrantChain {
  readonly collector: Address; // the fee grants' agent
  readonly usdc: Address;
  /** `spent`: everything ever collected from it (only its agent, our collector, can). Limits: 0 = none. */
  grant(id: bigint): Promise<{ owner: Address; agent: Address; token: Address; revoked: boolean; expiry: number; spent?: bigint; periodLimit?: bigint; totalLimit?: bigint } | null>;
  available(id: bigint): Promise<bigint>;
  balance(owner: Address): Promise<bigint>;
  allowance(owner: Address): Promise<bigint>;
}

export type CreditPolicy = {
  minThreshold: bigint; // 0.10 USDC
  thresholdGasMultiple: bigint; // 50
  firstThreshold: bigint; // 0.02 USDC
  firstGasMultiple: bigint; // 10
  newAccountCapMin: bigint; // 0.50 USDC
  newAccountCapNum: bigint; // 5 / 4 = 1.25
  newAccountCapDen: bigint;
  firstCapMultiple: bigint; // 3 × the account's own collection threshold …
  growCapMultiple: bigint; // … or 6 × what was collected from it, whichever is more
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
  firstThreshold: 20_000n,
  firstGasMultiple: 10n,
  newAccountCapMin: 500_000n,
  newAccountCapNum: 5n,
  newAccountCapDen: 4n,
  firstCapMultiple: 3n,
  growCapMultiple: 6n,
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

/**
 * The amount collectable per grant (the owner's balance/allowance shared among the grants). `spent`: what was ever collected from
 * it, by the chain. `most`: what its limits let it give at once when nothing is used yet (none = no limit); 0 for an invalid grant.
 */
export type GrantCapacity = { grant: FeeGrant; cap: bigint; spent?: bigint; most?: bigint };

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
  const reservedShares = new Map<string, bigint>(); // … and the shares of sales in them (not part of `reserved`)

  /**
   * The account's valid fee grants and how much can be collected from each. Invalid grants (revoked, expired,
   * agent isn't the collector, token isn't USDC, owner differs from the record) count as 0.
   */
  const reading = new Map<string, Promise<GrantCapacity[]>>(); // concurrent /settle calls of one account share one chain read
  // Bumped by `invalidate`: a read that started before a collection (higher capacity) doesn't put its stale result in the cache.
  const epochs = new Map<string, number>();
  function capacities(account: string, fresh = false): Promise<GrantCapacity[]> {
    const hit = cache.get(account);
    if (!fresh && hit && now() - hit.at < p.cacheMs) return Promise.resolve(hit.grants);
    const running = reading.get(account);
    if (running && !fresh) return running;
    const job = readCapacities(account).finally(() => reading.get(account) === job && reading.delete(account));
    reading.set(account, job);
    return job;
  }

  // Reads run concurrently (the client batches them into a multicall): grants, then the valid ones' remainders and each
  // owner's balance and allowance.
  async function readCapacities(account: string): Promise<GrantCapacity[]> {
    const epoch = epochs.get(account) ?? 0;
    const grants = o.store.listFeeGrants(account);
    const nowSec = Math.floor(now() / 1000);
    const infos = await Promise.all(grants.map((g) => o.chain.grant(g.grantId)));
    const valids = grants.map((g, i) => {
      const info = infos[i];
      // A grant about to expire counts 0: debt built on it now may be collected up to `maxAgeSeconds` later, when it's gone.
      return !!info && !info.revoked && info.expiry >= nowSec + p.maxAgeSeconds
        && getAddress(info.agent) === getAddress(o.chain.collector)
        && getAddress(info.token) === getAddress(o.chain.usdc)
        && getAddress(info.owner) === getAddress(g.owner);
    });
    const avails = await Promise.all(grants.map((g, i) => (valids[i] ? o.chain.available(g.grantId) : 0n)));
    const owners = new Map<string, { g: FeeGrant; avail: bigint; spent: bigint | undefined; most: bigint | undefined }[]>();
    grants.forEach((g, i) => {
      const key = getAddress(g.owner);
      const info = infos[i];
      const spent = info && getAddress(info.agent) === getAddress(o.chain.collector) ? info.spent : undefined;
      const limits = valids[i] ? [info!.periodLimit, info!.totalLimit].filter((l): l is bigint => !!l) : [0n];
      const most = limits.length ? limits.reduce(min) : undefined;
      owners.set(key, [...(owners.get(key) ?? []), { g, avail: avails[i]!, spent, most }]);
    });
    // What can really be pulled from the owner's wallet: balance and the allowance given to the contract (shared among grants).
    // The same wallet may back another account too (it was moved there with its old grants): that account's debt comes out
    // of the same balance, so it's deducted here and the wallet is never counted twice.
    const { maxFee } = estimates();
    const lefts = await Promise.all([...owners].map(async ([owner, items]) => {
      if (!items.some((i) => i.avail > 0n)) return 0n;
      const wallet = min(...(await Promise.all([o.chain.balance(owner as Address), o.chain.allowance(owner as Address)])) as [bigint, bigint]);
      const others = o.store.otherAccountsOfOwner(owner as Address, account).reduce((t, a) => t + exposure(a, maxFee), 0n);
      return wallet > others ? wallet - others : 0n;
    }));
    const out: GrantCapacity[] = [];
    [...owners.values()].forEach((items, k) => {
      let left = lefts[k]!;
      for (const i of items) {
        const cap = min(i.avail, left);
        left -= cap;
        out.push({ grant: i.g, cap, ...(i.spent !== undefined && { spent: i.spent }), ...(i.most !== undefined && { most: i.most }) });
      }
    });
    if ((epochs.get(account) ?? 0) === epoch) cache.set(account, { at: now(), grants: out });
    return out;
  }

  /** Collection gas cost estimate from recent settlements (µUSDC) and the largest possible fee of a single settlement. */
  // Read on every /settle (twice: threshold + exposure); the inputs change only as fees are computed, so 15 s is fresh enough.
  let est: { at: number; v: { pullCost: bigint; maxFee: bigint } } | undefined;
  function estimates(): { pullCost: bigint; maxFee: bigint } {
    if (est && now() - est.at < 15_000 && now() >= est.at) return est.v;
    est = { at: now(), v: computeEstimates() };
    return est.v;
  }
  function computeEstimates(): { pullCost: bigint; maxFee: bigint } {
    const r = o.store.recentCosts(Math.floor(now() / 1000) - 86_400);
    const pullCost = r.gasCostsMicro.length ? r.gasCostsMicro.reduce((a, b) => a + b, 0n) / BigInt(r.gasCostsMicro.length) : 0n;
    // Gas can spike: 1.5× the largest observed fee, at least 2× the floor.
    const maxFee = max((r.maxFee * 3n) / 2n, o.fee.min * 2n);
    return { pullCost, maxFee };
  }

  function threshold(): bigint {
    return max(p.minThreshold, p.thresholdGasMultiple * estimates().pullCost);
  }

  /**
   * An account's debt and standing, each read from the ledger at most once. Only for one step without an await: the next one
   * reads again, so a fee written meanwhile is always seen.
   */
  type Books = { debt: () => ReturnType<BillingStore["debt"]>; standing: () => ReturnType<BillingStore["standing"]> };
  function books(account: string): Books {
    let d: ReturnType<BillingStore["debt"]> | undefined;
    let s: ReturnType<BillingStore["standing"]> | undefined;
    return { debt: () => (d ??= o.store.debt(account)), standing: () => (s ??= o.store.standing(account)) };
  }

  /** The account's own threshold: small at first, then as much as was collected from it, until it is everybody's. */
  function thresholdOf(account: string, b = books(account)): bigint {
    const first = max(p.firstThreshold, p.firstGasMultiple * estimates().pullCost);
    return min(threshold(), max(first, b.standing().collected));
  }

  function trusted(account: string, b = books(account)): boolean {
    const s = b.standing();
    return s.collected >= p.trustAfterCollected
      && s.firstChargeAt !== undefined && Math.floor(now() / 1000) - s.firstChargeAt >= p.trustAfterSeconds
      && s.lastCollection !== "failed";
  }

  /** The debt cap an account gets to once some of its fees were collected. */
  function fullDebtCap(account: string, b = books(account)): bigint {
    const t = threshold();
    return trusted(account, b) ? max(p.trustedCapMin, p.trustedCapMultiple * t) : max(p.newAccountCapMin, (t * p.newAccountCapNum) / p.newAccountCapDen);
  }

  /** What a new account may owe grows with what it has paid. */
  function debtCap(account: string, b = books(account)): bigint {
    const full = fullDebtCap(account, b);
    if (trusted(account, b)) return full;
    // On top of it its largest unpaid fee: a single dear one that fits no grant must not shut the shop.
    return min(full, (b.debt().largest ?? 0n) + max(p.firstCapMultiple * thresholdOf(account, b), p.growCapMultiple * b.standing().collected));
  }

  /** Debt: computed unpaid fees + an estimate for uncomputed ones + in-flight settlements. */
  function exposure(account: string, maxFee: bigint, b = books(account)): bigint {
    const d = b.debt();
    return d.computed + (d.openShares ?? 0n) + BigInt(d.uncomputed) * maxFee + (reserved.get(account) ?? 0n) + (reservedShares.get(account) ?? 0n);
  }
  const shares = (account: string, b: Books): bigint => (b.debt().shares ?? 0n) + (reservedShares.get(account) ?? 0n);

  type Refusal = { ok: false; reason: string; limit: bigint; exposure: bigint };
  /**
   * Is there room for one more settlement costing at most `fee` (default: the gas estimate)? Synchronous on purpose: `reserve`
   * must take the room in the same step, or two settlements arriving together would both be given the last of it.
   */
  function check(account: string, caps: GrantCapacity[], fee?: bigint, share = 0n): { ok: true; fee: bigint } | Refusal {
    const { maxFee } = estimates();
    const capacity = caps.reduce((s, c) => s + c.cap, 0n);
    const b = books(account);
    const cap = debtCap(account, b);
    const limit = min(capacity, cap);
    const mine = fee ?? maxFee;
    const exposed = exposure(account, maxFee, b);
    // One fee is collected from one grant, so a sale's share has to fit into the best of them, not into all together
    const best = caps.reduce((m, c) => max(m, c.cap), 0n);
    const fitsOne = share === 0n || mine + share <= best;
    const fitsCap = exposed - shares(account, b) + mine <= cap;
    if (exposed + mine + share <= capacity && fitsCap && fitsOne) return { ok: true, fee: mine };
    const reason = caps.length === 0
      ? "no fee grant (give Allotr a fee grant in the panel)"
      : capacity < cap || fitsCap || !fitsOne
        ? "not enough left in the fee grant (grant limit, USDC balance or allowance)"
        : "unpaid fees reached the debt cap (waiting for collection)";
    return { ok: false, reason, limit, exposure: exposed };
  }

  /** Are this account's fees of this sum and age worth a transaction: they reach its threshold, or the oldest one has waited long enough. */
  function ripe(account: string, sum: bigint, oldest: number | undefined): boolean {
    if (sum === 0n) return false;
    if (sum >= thresholdOf(account)) return true;
    // Below the smallest ordinary fee, collecting costs more than it brings (fees of tiny Gateway payments): it waits.
    if (sum < o.fee.min) return false;
    return oldest !== undefined && Math.floor(now() / 1000) - oldest >= p.maxAgeSeconds;
  }

  /**
   * For an account with a fee that fits no grant: are the ones that do fit (`sum`, the oldest from `oldest`; `room`: what the grants
   * have left) worth collecting without it? As for any account, at the threshold or after a day; and before they shut the shop:
   * the stuck fee keeps part of the grants and of the debt cap. When that leaves less than the threshold for all others, they are
   * collected once they take half of it, otherwise payments would be refused until the day is over. Never for a handful of dust.
   */
  function worthApart(account: string, sum: bigint, oldest: number | undefined, room: bigint): boolean {
    if (ripe(account, sum, oldest)) return true;
    if (sum >= o.fee.min && sum * 2n >= room) return true; // the grants themselves are the limit: a day's allowance would go unused
    const d = o.store.debt(account);
    const free = min(room - d.computed, debtCap(account) - (d.computed - (d.shares ?? 0n)));
    return sum >= o.fee.min * 5n && sum >= free && sum + free < threshold();
  }

  return {
    capacities,
    threshold,
    thresholdOf: (account: string) => thresholdOf(account),
    worthApart,
    debtCap: (account: string) => debtCap(account),
    fullDebtCap: (account: string) => fullDebtCap(account),
    trusted: (account: string) => trusted(account),

    /**
     * Before a settlement: if there's room, reserves room for this settlement's largest fee and returns a release function
     * (to be called when the settlement ends — after the fee is written to the ledger). Without room, the reason.
     * `fee`: the most this settlement can cost, when that is known up front (a Circle Gateway payment); default the gas estimate.
     * `share`: our share of the sale, for a payment through the sell proxy.
     */
    async reserve(account: string, fee?: bigint, share = 0n): Promise<{ ok: true; release: () => void } | Refusal> {
      const caps = await capacities(account);
      const r = check(account, caps, fee, share); // no await from here until the room is taken
      if (!r.ok) return r;
      const mine = r.fee;
      reserved.set(account, (reserved.get(account) ?? 0n) + mine);
      if (share > 0n) reservedShares.set(account, (reservedShares.get(account) ?? 0n) + share);
      let done = false;
      return {
        ok: true,
        release: () => {
          if (done) return;
          done = true;
          const left = (reserved.get(account) ?? 0n) - mine;
          if (left > 0n) reserved.set(account, left);
          else reserved.delete(account);
          if (share <= 0n) return;
          const leftShares = (reservedShares.get(account) ?? 0n) - share;
          if (leftShares > 0n) reservedShares.set(account, leftShares);
          else reservedShares.delete(account);
        },
      };
    },

    /** The same check without reserving anything (keyed /verify: the seller learns before doing the work). */
    async room(account: string, fee?: bigint, share = 0n): Promise<{ ok: true } | Refusal> {
      const r = check(account, await capacities(account), fee, share);
      return r.ok ? { ok: true } : r;
    },

    /** The last read, however old (undefined after `invalidate`). Never asks the chain. */
    lastRead: (account: string): GrantCapacity[] | undefined => cache.get(account)?.grants,

    /** The most our share of one sale can be right now: what the best single grant has, less the largest settlement fee. */
    async largestSaleShare(account: string): Promise<bigint> {
      const best = (await capacities(account)).reduce((m, c) => max(m, c.cap), 0n);
      return max(best - estimates().maxFee, 0n);
    },

    /** Is a collection due: the debt passed the threshold or the oldest unpaid fee is too old. */
    due(account: string): boolean {
      const d = o.store.debt(account);
      return ripe(account, d.computed, d.oldestUncollected);
    },

    invalidate: (account: string) => {
      cache.delete(account);
      reading.delete(account); // the next caller starts a fresh read instead of joining one that began before
      epochs.set(account, (epochs.get(account) ?? 0) + 1);
      capMap(epochs, MAX_LIMITER_KEYS);
    },
  };
}

export type Credit = ReturnType<typeof createCredit>;

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const max = (a: bigint, b: bigint) => (a > b ? a : b);
