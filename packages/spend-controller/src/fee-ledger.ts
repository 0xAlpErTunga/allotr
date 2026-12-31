// Usage fee ledger: the relay charges its top-up fee on what the agent SPENDS, not on the amount topped up.
//
//   spent = USDC leaving the agent's wallet, excluding transfers to the grant owners (refunds) and the fees it paid
//   owed  = floor(bps% × spent) − fees paid (from the grant at top-ups + from the wallet at refunds)
//
// Fees paid are kept per transaction hash. The relay records a fee as soon as its transaction is confirmed (so the next
// operation sees it at once), and the scan records every fee it finds on-chain: top-up fees from the SpendController's
// `FeePaid` + `ToppedUp` events of the same transaction, refund fees from agent → fee recipient transfers in a transaction
// the relay wallet sent (`relayers` + `UsageLogs.senderOf`). Same hash = the same fee, never counted twice; a fee the relay
// failed to record (a crash, a confirmation timeout) is still found by the scan, so the user is never charged twice.
//
// An agent → fee recipient transfer is NOT a fee by itself: the fee recipient can also be a seller (our own demo API is paid
// at the treasury address). Only a transfer the relay recorded as a fee, or one in a transaction the relay wallet sent, is a
// fee; any other is ordinary spending, charged like every payment (kept under the recipient's "+spent" key, apart from the
// fees, so records written before this rule keep their meaning).
//
// Outgoing transfers are read from the chain: the relay scans USDC Transfer events leaving the agents it knows with a single
// getLogs call, in the background every few minutes (`tick`) and right before a fee is quoted or charged (`catchUp`): the debt
// only matters at that moment, so that is when it must be current. It doesn't matter who sent the transfers: a refund sent to
// the owner by bypassing the relay still counts as a refund; self-sent top-ups never interfere (only outflows count).
// No fee falls on money waiting in the buffer or refunded.
//
// Why continuous scanning: some RPCs (e.g. the public sepolia.base.org) cap eth_getLogs at 200 blocks; scanning history
// after the fact would mean millions of blocks. With continuous scanning each call only covers the blocks since the last one
// (5 minutes on Base = 1,500 blocks: one range where the provider allows 9,500 blocks, eight where it allows 200).
//
// Cumulative: an under-collected fee isn't dropped but carries over to the next top-up/refund; rounded down, never over-collected.
// The scan stops a few blocks before the head (and one that ran seconds ago is reused): a payment made just now is charged on the
// next operation (a delay in the user's favour).
// First sight: the agent's record starts at the chain head of that moment (a relay record: when its first top-up or refund is
// confirmed), so nothing the agent did before is charged (no retroactive debt). If the record is lost, it starts again.
// Owners: the owners of the grants the relay has carried for this agent. Only money sent to the owner of a grant used
// without the relay counts as spent (if that grant never went through the relay, the relay can't know about it).
//
// Per-plan rates (Pro = 0.10% instead of 0.25%): each outgoing transfer is written with the rate that applies to the agent
// WHEN THE SCAN SEES IT (`rateOf`), so changing plans never re-prices past spending: spending at the base rate stays in
// `out`, spending at any other rate goes to `outRated[bps]`. owed = floor(Σ spent_i × bps_i) − paid. The scan runs up to
// a few minutes behind the chain, so `rateOf` is asked for the time of the transfer (a plan that ended meanwhile still covers what
// was spent before its end), and whoever changes the rates catches up first (the relay's plan list, usage-store.ts).
//
// Refund minimum: every "top-up → refund" cycle pays at least `refundMin` (0.005 USDC; 0.01 until 2026-12-31) in fees, or what its
// transactions cost the relay if that's more (`owed`'s `cost`, from the top-ups counted in `cycleTopUps`). The relay
// pays the gas of both transactions; topping up and refunding with almost no spending would otherwise cost it gas for a fee of ~0.
// A relay-confirmed top-up opens the agent's cycle; at the refund, if the fees paid since the last refund plus the debt being
// paid now are below the minimum, the difference (`surcharge`) is charged on top, from the refunded money; the refund closes the
// cycle. Spending 2 USDC (0.25% × 2 = 0.005) in a cycle means no surcharge at usual gas prices. A surcharge is NOT a usage fee: it's kept per
// transaction apart from the usage fees (`surcharges`), so it never lowers a later usage debt nor counts toward the client's
// usage cap. (If the relay crashes before recording one, the scan counts that transfer as a usage fee: in the user's favour.)

//
// Circle Gateway (`gateway`): a transfer to Circle's wallet contract isn't spending, it moves the agent's money into its balance
// there, from which tiny payments are taken without a transaction the scan could see. So
//   spent through Gateway = deposited − taken back to the agent's wallet − what the contract still holds for the agent,
// the last one read from the chain when the debt is computed. Circle books payments on-chain in batches (about every half hour),
// so they're charged that much later. Withdrawals are recorded by the relay, which sends them (kept under the Gateway wallet's
// "+back" key); Circle's fee for a withdrawal counts as spent.

import { getAddress, type Address, type Hex, type PublicClient } from "viem";

/**
 * Per-agent record. `out`: how much went to whom (lowercase address → total). Ordinary payments to the fee recipient are kept
 * under `spentKey(recipient)` (the address + "+spent"); the plain recipient key holds only fees.
 */
export type UsageRecord = {
  since: bigint; // transfers AFTER this block are counted
  /** Fees recorded before fees were kept per transaction (a fixed baseline for old records; 0 for new ones). */
  feesPaid: bigint;
  /** Fees paid, per transaction hash (lowercase). */
  fees: Record<string, bigint>;
  owners: Address[];
  /** Spending at the base rate (`bps` of the ledger): recipient → total. */
  out: Record<string, bigint>;
  /** Spending at another rate (e.g. Pro): bps (as a string) → recipient → total. Missing on records that never had one. */
  outRated?: Record<string, Record<string, bigint>>;
  /** Refund-minimum surcharges, per fee transaction hash (lowercase): the part of that fee that isn't a usage fee. */
  surcharges?: Record<string, bigint>;
  /** A relay-confirmed top-up happened since the last refund (the cycle a refund minimum applies to). */
  cycleOpen?: boolean;
  /** The top-ups the relay sent in this cycle: grant id → how many (what the cycle cost it in gas); under DEPOSITS, the deposits at Circle. Missing on cycles opened before this was kept. */
  cycleTopUps?: Record<string, number>;
  /** All fees paid (usage + surcharges) when the last refund closed the cycle. */
  cycleBase?: bigint;
};

/** The key of deposits at Circle in `cycleTopUps`; grant ids are numbers. */
const DEPOSITS = "circle";

/** `bps`: the rate this transfer is charged at when it isn't the ledger's base rate. `to`: an address, or a `spentKey`. */
export type ScanDelta = { agent: Address; to: Address; value: bigint; bps?: number };
/** A fee found on-chain (or recorded by the relay) for the agent, keyed by its transaction. */
export type FeeEvent = { agent: Address; tx: Hex; fee: bigint };

export interface UsageStore {
  get(agent: Address): UsageRecord | undefined;
  set(agent: Address, r: UsageRecord): void;
  agents(): { agent: Address; since: bigint }[];
  cursor(): bigint | undefined;
  /** Writes a range's transfers, its fees and the new cursor in ONE go (if interrupted, nothing is written: no double counting). */
  applyScan(cursor: bigint, deltas: ScanDelta[], fees?: FeeEvent[]): void;
}

const key = (a: Address) => a.toLowerCase();
const SPENT_SUFFIX = "+spent";
const BACK_SUFFIX = "+back";
/** The `out` key of ordinary payments to an address that is also the fee recipient (the stores treat keys as opaque text). */
export const spentKey = (a: Address): string => `${key(a)}${SPENT_SUFFIX}`;
const cloneRated = (m: UsageRecord["outRated"]) =>
  m && Object.fromEntries(Object.entries(m).map(([bps, out]) => [bps, { ...out }]));
const clone = (r: UsageRecord): UsageRecord => ({
  ...r, fees: { ...r.fees }, owners: [...r.owners], out: { ...r.out }, ...(r.outRated && { outRated: cloneRated(r.outRated) }),
  ...(r.surcharges && { surcharges: { ...r.surcharges } }), ...(r.cycleTopUps && { cycleTopUps: { ...r.cycleTopUps } }),
});
/** Adds a transfer to the right bucket of a record (in place). */
export function addSpend(r: UsageRecord, to: Address | string, value: bigint, bps?: number): void {
  const k = to.toLowerCase();
  if (bps === undefined) {
    r.out[k] = (r.out[k] ?? 0n) + value;
    return;
  }
  const bucket = ((r.outRated ??= {})[String(bps)] ??= {});
  bucket[k] = (bucket[k] ?? 0n) + value;
}

export class MemoryUsageStore implements UsageStore {
  readonly #m = new Map<string, UsageRecord>();
  #cursor: bigint | undefined;
  get(agent: Address) {
    const r = this.#m.get(key(agent));
    return r && clone(r);
  }
  set(agent: Address, r: UsageRecord) {
    this.#m.set(key(agent), clone(r));
  }
  agents() {
    return [...this.#m].map(([a, r]) => ({ agent: getAddress(a), since: r.since }));
  }
  cursor() {
    return this.#cursor;
  }
  applyScan(cursor: bigint, deltas: ScanDelta[], fees: FeeEvent[] = []) {
    for (const d of deltas) {
      const r = this.#m.get(key(d.agent));
      if (r) addSpend(r, d.to, d.value, d.bps);
    }
    for (const f of fees) {
      const r = this.#m.get(key(f.agent));
      if (r) r.fees[f.tx.toLowerCase()] = f.fee;
    }
    this.#cursor = cursor;
  }
}

/** `surcharge`: what a refund right now must pay on top of `owed` (refund minimum; only with `refundMin`). */
/**
 * `surcharge`: what a refund pays on top of the whole debt to reach the refund minimum. `cycleShort`: how far the fees paid
 * this top-up → refund cycle are below the minimum (the debt not counted): a refund's fee must reach it, however much of
 * the debt it leaves in the wallet.
 */
export type UsageFee = { spent: bigint; paid: bigint; owed: bigint; surcharge?: bigint; cycleShort?: bigint };

/** The transactions of a cycle: top-ups, and the grants they came from (each gets its own refund). */
export type CycleSize = { topUps: number; grants: number };
/** What a cycle's transactions cost the relay, in token units. */
export type CycleCost = (c: CycleSize) => bigint;

/** Debt from total spent and fees paid (rounded down: the user is never over-charged). */
export function usageFeeOwed(spent: bigint, paid: bigint, bps: number): bigint {
  return usageFeeOwedRated([{ spent, bps }], paid);
}

/** Debt over spending at several rates: floor(Σ spent_i × bps_i / 10 000) − paid (one rounding for the whole sum). */
export function usageFeeOwedRated(parts: { spent: bigint; bps: number }[], paid: bigint): bigint {
  const due = parts.reduce((a, p) => a + p.spent * BigInt(p.bps), 0n) / 10_000n;
  return due > paid ? due - paid : 0n;
}

export type AgentTransfer = { from: Address; to: Address; value: bigint; block: bigint; tx?: Hex };
export type TopUpFee = { agent: Address; fee: bigint; block: bigint; tx: Hex };

/** Chain reads (viem implementation `viemUsageLogs`; a fake in tests). Ranges are inclusive. */
export interface UsageLogs {
  latestBlock(): Promise<bigint>;
  /** USDC Transfer events, from ∈ agents. */
  transfersFrom(agents: Address[], fromBlock: bigint, toBlock: bigint): Promise<AgentTransfer[]>;
  /** SpendController top-up fees paid to `recipient` for top-ups to these agents (FeePaid + ToppedUp of the same transaction). */
  topUpFees?(agents: Address[], recipient: Address, fromBlock: bigint, toBlock: bigint): Promise<TopUpFee[]>;
  /**
   * Who sent a transaction (undefined if it can't be found). Asked only for agent → fee recipient transfers the relay didn't
   * record, to tell a fee the relay submitted from a payment to a seller that shares the address. Throws on a read error.
   */
  senderOf?(tx: Hex): Promise<Address | undefined>;
}

/** Every fee paid (usage fees + refund surcharges). */
const sumFees = (r: UsageRecord) => Object.values(r.fees).reduce((a, b) => a + b, r.feesPaid);
const sumSurcharges = (r: UsageRecord) => Object.values(r.surcharges ?? {}).reduce((a, b) => a + b, 0n);

/** `catchUp`: a scan that read the head this recently isn't repeated (the several fee reads of one top-up or refund share it). */
export const CATCH_UP_FRESH_MS = 10_000;
/** `catchUp`: how long an operation waits for the scan before it goes on with the ledger as it is. */
export const CATCH_UP_WAIT_MS = 8_000;
const CATCH_UP_RETRY_MS = 5_000;
/** The scan stays this far behind the head. */
const CONFIRM_SECONDS = 6;

export function usageFeeLedger(o: {
  store: UsageStore;
  logs: UsageLogs;
  bps: number;
  recipient: Address;
  /**
   * The relay wallet(s) that submit fee transfers. An agent → fee recipient transfer the relay didn't record counts as a fee
   * only when `logs.senderOf` says one of these sent its transaction; without them (or without `senderOf`) such a transfer
   * is ordinary spending.
   */
  relayers?: Address[];
  /**
   * The agent's rate in bps (e.g. Pro), `secondsAgo` seconds ago (estimated from the transfer's block; 0 = now). Called by the
   * scan for every outgoing transfer it counts; a value equal to `bps` (or undefined) means the base rate. Without it everyone
   * pays `bps`.
   */
  rateOf?: (agent: Address, secondsAgo: number) => number | undefined;
  /** Refund minimum: the least a top-up → refund cycle pays in fees (token units). Without it there's no surcharge. */
  refundMin?: bigint;
  chunk?: bigint; // block range of a single getLogs request (default 200 for providers capped at 200)
  maxChunksPerTick?: number; // at most this many requests per round when catching up after a long outage
  agentsPerCall?: number; // number of agent addresses per request (topic list)
  /** Circle Gateway: its wallet contract, and what that holds for an agent right now (throws when it can't be read). */
  gateway?: { wallet: Address; heldFor(agent: Address): Promise<bigint> };
  /**
   * The scan stops this many blocks before the head, so that a reorg can't move a counted transfer and a log node a little behind
   * the others can't miss one. Default: as many blocks as the chain makes in 6 s, at least 3.
   */
  confirmations?: bigint;
  /** Seconds per block (default 0.2, Base): to tell a transfer's time from its block, and time from blocks. A function is asked every time (`blockPace`). */
  blockSeconds?: number | (() => number);
  now?: () => number; // ms
}) {
  const recipient = getAddress(o.recipient);
  const relayers = new Set((o.relayers ?? []).map(key));
  const chunk = o.chunk ?? 200n;
  const maxChunks = o.maxChunksPerTick ?? 50;
  const perCall = o.agentsPerCall ?? 100;
  const blockSeconds = () => (typeof o.blockSeconds === "function" ? o.blockSeconds() : (o.blockSeconds ?? 0.2));
  const depth = () => o.confirmations ?? BigInt(Math.max(3, Math.ceil(CONFIRM_SECONDS / blockSeconds())));
  const now = o.now ?? Date.now;
  let ticking: Promise<number> | undefined;
  let scannedAt: number | undefined; // when the last scan that reached the head read it (ms): the ledger is current as of then
  let reachedHead = false; // did the last round get there, or stop at `maxChunks`
  let failedAt: number | undefined; // the last round failed (cleared by a good one)
  let seen: { block: bigint; at: number } | undefined; // the last head read

  const rateOf = (agent: Address, secondsAgo = 0): number | undefined => {
    const r = o.rateOf?.(agent, secondsAgo);
    return r === undefined || r === o.bps ? undefined : r;
  };
  const gwKey = o.gateway && key(o.gateway.wallet);
  const depositedOf = (r: UsageRecord) => (gwKey ? [r.out, ...Object.values(r.outRated ?? {})].reduce((a, out) => a + (out[gwKey] ?? 0n), 0n) : 0n);
  // `held`: what Circle's contract holds for the agent (only read for agents that deposited)
  const usage = (r: UsageRecord, held = 0n, cost?: CycleCost): UsageFee => {
    // Not spending: money back to a grant owner (also when the owner happens to be the fee recipient) and fees.
    const owners = new Set(r.owners.map(key));
    const skip = (to: string) => to === key(recipient) || (!!gwKey && (to === gwKey || to === gwKey + BACK_SUFFIX)) || owners.has(to.endsWith(SPENT_SUFFIX) ? to.slice(0, -SPENT_SUFFIX.length) : to);
    const sum = (out: Record<string, bigint>) => Object.entries(out).reduce((a, [to, v]) => (skip(to) ? a : a + v), 0n);
    // Deposits count only as far as they're neither back nor still there (never below 0: money can also reach the balance from elsewhere)
    let notSpent = gwKey ? held + (r.out[gwKey + BACK_SUFFIX] ?? 0n) : 0n;
    const throughGateway = (out: Record<string, bigint>) => {
      const deposited = gwKey ? (out[gwKey] ?? 0n) : 0n;
      const off = notSpent < deposited ? notSpent : deposited;
      notSpent -= off;
      return deposited - off;
    };
    const parts = [{ spent: sum(r.out) + throughGateway(r.out), bps: o.bps }];
    for (const [bps, out] of Object.entries(r.outRated ?? {})) parts.push({ spent: sum(out) + throughGateway(out), bps: Number(bps) });
    const spent = parts.reduce((a, p) => a + p.spent, 0n);
    const all = sumFees(r);
    const paid = all - sumSurcharges(r);
    const owed = usageFeeOwedRated(parts, paid);
    if (o.refundMin === undefined) return { spent, paid, owed };
    const cycleFees = all - (r.cycleBase ?? 0n); // fees paid this cycle
    const { [DEPOSITS]: deposits = 0, ...perGrant } = r.cycleTopUps ?? { "": 1 };
    const topUps = Object.values(perGrant);
    // A deposit costs about as much gas as a top-up, and so does bringing back what's left: once, before the refund
    const atCircle = deposits && deposits + 1;
    // A minimum of 0 = off: the relay charges nothing for its gas either
    const spentOnGas = r.cycleOpen && cost && o.refundMin > 0n ? cost({ topUps: topUps.reduce((a, n) => a + n, atCircle), grants: topUps.length }) : 0n;
    const least = spentOnGas > o.refundMin ? spentOnGas : o.refundMin;
    const cycleShort = r.cycleOpen && cycleFees < least ? least - cycleFees : 0n;
    const surcharge = cycleShort > owed ? cycleShort - owed : 0n; // on top of paying the whole debt now
    return { spent, paid, owed, surcharge, cycleShort };
  };
  const ensure = async (agent: Address): Promise<UsageRecord> => {
    let r = o.store.get(agent);
    if (r) return r;
    const since = await o.logs.latestBlock();
    r = o.store.get(agent); // written meanwhile (a confirmed top-up): never overwritten
    if (!r) o.store.set(agent, (r = { since, feesPaid: 0n, fees: {}, owners: [], out: {} }));
    return r;
  };
  // Where the chain should be by now, from the last head read (rounded up: a few blocks too many are in the user's favour).
  const estimatedHead = (): bigint => {
    const cursor = o.store.cursor() ?? 0n;
    const head = seen ? seen.block + BigInt(Math.max(0, Math.ceil((now() - seen.at) / 1000 / blockSeconds()))) : 0n;
    return head > cursor ? head : cursor;
  };
  // A record created here (the relay's first confirmed top-up or refund for the agent) starts at `block`, else at the chain
  // head, else (the head can't be read) at an estimate of it: never at 0 or at the scan's cursor, which would charge whatever the
  // agent did between the cursor (minutes old) and now. The read happens before the record is touched, so two notes for one
  // agent can't overwrite each other.
  const note = async (agent: Address, owner: Address | undefined, fee: bigint, tx: Hex | undefined, cycle?: "open" | "close", surcharge = 0n, block?: bigint, grant = "") => {
    const a = getAddress(agent);
    if (fee > 0n && !tx) throw new Error("a fee is recorded with its transaction hash");
    const start = o.store.get(a) ? 0n : (block ?? (await o.logs.latestBlock().catch(estimatedHead)));
    const r = o.store.get(a) ?? { since: start, feesPaid: 0n, fees: {}, owners: [], out: {} };
    if (fee > 0n && tx) {
      r.fees[tx.toLowerCase()] = fee;
      if (surcharge > 0n) (r.surcharges ??= {})[tx.toLowerCase()] = surcharge > fee ? fee : surcharge;
    }
    if (owner && !r.owners.some((x) => key(x) === key(owner))) r.owners.push(getAddress(owner));
    if (cycle === "open") {
      const before = r.cycleTopUps ?? (r.cycleOpen ? { "": 1 } : {});
      r.cycleOpen = true;
      r.cycleTopUps = { ...before, [grant]: (before[grant] ?? 0) + 1 };
    }
    if (cycle === "close") (r.cycleOpen = false), (r.cycleBase = sumFees(r)), delete r.cycleTopUps;
    o.store.set(a, r);
  };

  async function relayFeeTx(agent: Address, tx: Hex): Promise<boolean> {
    if (o.store.get(agent)?.fees[tx.toLowerCase()] !== undefined) return true;
    if (!relayers.size || !o.logs.senderOf) return false;
    const sender = await o.logs.senderOf(tx);
    return !!sender && relayers.has(key(sender));
  }

  /** One scan round: from the cursor to the latest block (at most maxChunks ranges). Returns the number of ranges scanned. */
  async function scanOnce(): Promise<number> {
    const startedAt = now();
    try {
      const n = await scanRanges(startedAt);
      if (reachedHead) scannedAt = startedAt;
      failedAt = undefined;
      return n;
    } catch (e) {
      failedAt = now();
      throw e;
    }
  }
  async function scanRanges(startedAt: number): Promise<number> {
    reachedHead = false;
    const head = await o.logs.latestBlock();
    seen = { block: head, at: startedAt };
    const behind = depth();
    const latest = head > behind ? head - behind : 0n;
    const saved = o.store.cursor();
    if (saved === undefined) {
      // First start: history isn't scanned (agents' records start at the block where they were first seen).
      o.store.applyScan(latest, []);
      reachedHead = true;
      return 0;
    }
    if (!o.store.agents().length) {
      o.store.applyScan(latest, []); // no agents tracked: the cursor jumps straight ahead
      reachedHead = true;
      return 0;
    }
    let cursor: bigint = saved;
    let n = 0;
    while (cursor < latest && n < maxChunks) {
      const from: bigint = cursor + 1n;
      const to: bigint = from + chunk - 1n < latest ? from + chunk - 1n : latest;
      const agents = o.store.agents();
      const since = new Map(agents.map((a) => [key(a.agent), a.since]));
      const deltas: ScanDelta[] = [];
      const fees: FeeEvent[] = [];
      const counted = (a: Address, block: bigint) => block > (since.get(key(a)) ?? to);
      for (let i = 0; i < agents.length; i += perCall) {
        const batch = agents.slice(i, i + perCall).map((a) => a.agent);
        for (const t of await o.logs.transfersFrom(batch, from, to)) {
          // A zero-value transfer moves nothing (anyone can emit one "from" an agent): it's neither spending nor a fee.
          if (t.value === 0n || !counted(t.from, t.block)) continue;
          const bps = rateOf(t.from, head > t.block ? Number(head - t.block) * blockSeconds() : 0);
          // To the fee recipient: a fee only if the relay recorded this transaction as one, or the relay wallet sent it (a fee
          // it submitted but didn't get to record). Anything else is a payment to a seller at that address: ordinary spending.
          const isFee = key(t.to) === key(recipient) && !!t.tx && (await relayFeeTx(t.from, t.tx));
          const to = key(t.to) === key(recipient) && !isFee ? (spentKey(recipient) as Address) : t.to;
          deltas.push({ agent: t.from, to, value: t.value, ...(bps !== undefined && { bps }) });
          if (isFee) fees.push({ agent: t.from, tx: t.tx!, fee: t.value }); // a refund fee
        }
      }
      // Once per range, not per batch: the FeePaid query depends only on the recipient (agents are matched locally).
      for (const f of (await o.logs.topUpFees?.(agents.map((a) => a.agent), recipient, from, to)) ?? [])
        if (counted(f.agent, f.block)) fees.push({ agent: f.agent, tx: f.tx, fee: f.fee });
      o.store.applyScan(to, deltas, fees);
      cursor = to;
      n++;
    }
    reachedHead = cursor >= latest;
    return n;
  }

  /** One round at a time: a call while one runs shares it. */
  const tick = (): Promise<number> => {
    ticking ??= scanOnce().finally(() => (ticking = undefined));
    return ticking;
  };
  const scanAge = (): number | undefined => (scannedAt === undefined ? undefined : Math.max(0, now() - scannedAt));

  return {
    bps: o.bps,
    recipient,
    /** The rate the agent's spending is charged at right now (bps). */
    rateFor(agent: Address): number {
      return rateOf(getAddress(agent)) ?? o.bps;
    },
    /** `cost`: at the prices right now, what a cycle costs the relay; a refund then pays at least that.
     * The agent's current debt. If it has no record, tracking starts from the current head (the relay wraps this so reads create none). */
    async owed(agent: Address, cost?: CycleCost): Promise<UsageFee> {
      const a = getAddress(agent);
      const r = await ensure(a);
      if (depositedOf(r) === 0n) return usage(r, 0n, cost);
      const held = await o.gateway!.heldFor(a);
      return usage(o.store.get(a) ?? r, held, cost);
    },
    /**
     * A top-up sent by the relay and confirmed: the fee paid from the grant (with its transaction, so the scan finding the same
     * fee doesn't count it again); the grant owner is learned as a refund address. `block`: the top-up's block, where a new
     * record starts (the chain head if omitted).
     */
    recordTopUp(agent: Address, owner: Address, fee: bigint, tx?: Hex, block?: bigint, grantId?: bigint): Promise<void> {
      return note(agent, owner, fee, tx, "open", 0n, block, grantId?.toString());
    },
    /**
     * A refund sent by the relay and confirmed, and/or the fee deducted at the refund (with the fee transaction's hash;
     * `surcharge` = the refund-minimum part of that fee). Closes the agent's top-up → refund cycle.
     */
    recordRefund(agent: Address, owner: Address, fee: bigint, tx?: Hex, surcharge = 0n): Promise<void> {
      return note(agent, owner, fee, tx, "close", surcharge);
    },
    /**
     * Starts following an agent without recording a fee or opening a cycle (the owner is learned): for a top-up the relay sent
     * but couldn't confirm in time. If it lands, the scan finds its fee and the agent's later spending by itself.
     */
    track(agent: Address, owner: Address): Promise<void> {
      return note(agent, owner, 0n, undefined);
    },
    /** A deposit to the agent's Circle Gateway balance the relay sent: followed as above, and its gas counts in an open cycle. */
    async recordGatewayDeposit(agent: Address, owner: Address): Promise<void> {
      await note(agent, owner, 0n, undefined);
      const a = getAddress(agent);
      const r = o.store.get(a)!;
      if (!r.cycleOpen) return;
      const before = r.cycleTopUps ?? { "": 1 };
      r.cycleTopUps = { ...before, [DEPOSITS]: (before[DEPOSITS] ?? 0) + 1 };
      o.store.set(a, r);
    },
    /** Money the relay moved back from the agent's Circle Gateway balance to its wallet: that part of its deposits wasn't spent. */
    recordGatewayBack(agent: Address, value: bigint): void {
      const a = getAddress(agent);
      const r = o.store.get(a);
      if (!r || !gwKey || value <= 0n) return; // an unknown agent has no counted deposits either
      r.out[gwKey + BACK_SUFFIX] = (r.out[gwKey + BACK_SUFFIX] ?? 0n) + value;
      o.store.set(a, r);
    },
    refundMin: o.refundMin,
    /** Background scan (one round at a time). Throws; the caller logs it and the cursor doesn't move. */
    tick,
    /** Whether the ledger follows this agent (an unknown one owes nothing: no reason to scan for it). */
    tracks: (agent: Address): boolean => o.store.get(getAddress(agent)) !== undefined,
    /** How long ago (ms) the ledger was level with the chain; undefined before the first complete scan. */
    scanAge,
    /**
     * Brings the ledger level with the chain before a fee is quoted or charged. true = it is (a scan that read the head at most
     * `CATCH_UP_FRESH_MS` ago is good enough, a running one is shared). false = it couldn't be, or not within
     * `CATCH_UP_WAIT_MS` (the scan goes on by itself): the ledger still holds everything recorded so far, and the caller decides.
     * Never throws. After a failed scan the next few seconds answer false at once, so one operation's several reads don't each
     * wait for a dead RPC. `allow`: asked only when a new scan would start (a caller's own cap); false = don't.
     */
    async catchUp(opts: { allow?: () => boolean } = {}): Promise<boolean> {
      const fresh = () => {
        const age = scanAge();
        return age !== undefined && age < CATCH_UP_FRESH_MS;
      };
      if (fresh()) return true;
      const joined = !!ticking;
      if (!joined && failedAt !== undefined && now() - failedAt < CATCH_UP_RETRY_MS) return false;
      if (!joined && opts.allow && !opts.allow()) return false;
      const scan = async () => {
        try {
          await tick();
          // The round that was already running may have read the head long ago (a long catch-up): one more covers the rest.
          if (joined && reachedHead && !fresh()) await tick();
          return reachedHead;
        } catch {
          return false;
        }
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), CATCH_UP_WAIT_MS);
      });
      try {
        return await Promise.race([scan(), late]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export type UsageFeeLedger = ReturnType<typeof usageFeeLedger>;

// ── viem implementation ────────────────────────────────────────────────

const transferEvent = {
  type: "event", name: "Transfer",
  inputs: [
    { name: "from", type: "address", indexed: true },
    { name: "to", type: "address", indexed: true },
    { name: "value", type: "uint256", indexed: false },
  ],
} as const;

const toppedUpEvent = {
  type: "event", name: "ToppedUp",
  inputs: [
    { name: "grantId", type: "uint256", indexed: true },
    { name: "agent", type: "address", indexed: true },
    { name: "amount", type: "uint256", indexed: false },
  ],
} as const;

const feePaidEvent = {
  type: "event", name: "FeePaid",
  inputs: [
    { name: "grantId", type: "uint256", indexed: true },
    { name: "recipient", type: "address", indexed: true },
    { name: "fee", type: "uint256", indexed: false },
  ],
} as const;

/**
 * How fast the chain makes blocks (seconds per block), measured over its last 2,000 blocks: networks speed up, and the ledger's distance
 * to the head and the age of a transfer both follow from it. Starts with `initial`, measures now and every hour; a failed
 * measurement keeps the last value and is repeated a minute later.
 */
export function blockPace(pub: Pick<PublicClient, "getBlock">, initial: number): { seconds(): number; measure(): Promise<void>; stop(): void } {
  let pace = initial;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const again = (ms: number) => {
    if (!stopped) (timer = setTimeout(() => void measure(), ms)).unref();
  };
  const measure = async () => {
    clearTimeout(timer);
    try {
      const last = await pub.getBlock();
      const back = last.number > 2_000n ? 2_000n : last.number;
      const older = back > 0n ? await pub.getBlock({ blockNumber: last.number - back }) : last;
      const s = back > 0n ? Number(last.timestamp - older.timestamp) / Number(back) : 0;
      if (s > 0) pace = Math.min(60, Math.max(0.05, s));
      again(3_600_000);
    } catch {
      again(60_000);
    }
  };
  void measure();
  return { seconds: () => pace, measure, stop: () => ((stopped = true), clearTimeout(timer)) };
}

/** `controller`: the SpendController whose top-up fees are read (without it only refund fees are found by the scan). */
export function viemUsageLogs(pub: Pick<PublicClient, "getBlockNumber" | "getLogs"> & Partial<Pick<PublicClient, "getTransaction">>, usdc: Address, controller?: Address): UsageLogs {
  return {
    latestBlock: () => pub.getBlockNumber(),
    ...(pub.getTransaction && {
      // The transaction emitted a log, so it exists: a node that can't find it is lagging. That throws like any read error,
      // the scan round fails and is retried; a transfer is never classified on a guess.
      senderOf: async (tx: Hex): Promise<Address | undefined> => getAddress((await pub.getTransaction!({ hash: tx })).from),
    }),
    async transfersFrom(agents, fromBlock, toBlock) {
      if (!agents.length) return [];
      const logs = await pub.getLogs({ address: usdc, event: transferEvent, args: { from: agents }, fromBlock, toBlock });
      return logs.map((l) => ({
        from: getAddress(l.args.from!), to: getAddress(l.args.to!), value: l.args.value!, block: l.blockNumber! as bigint, tx: l.transactionHash! as Hex,
      }));
    },
    ...(controller && {
      async topUpFees(agents: Address[], recipient: Address, fromBlock: bigint, toBlock: bigint): Promise<TopUpFee[]> {
        if (!agents.length) return [];
        const fees = await pub.getLogs({ address: controller, event: feePaidEvent, args: { recipient }, fromBlock, toBlock });
        if (!fees.length) return [];
        // Only the blocks that paid us a fee, without an agent filter (the agent list can be long; top-ups in a few blocks are few),
        // then matched against the known agents here.
        const known = new Set(agents.map((a) => a.toLowerCase()));
        const blocks = fees.map((f) => f.blockNumber! as bigint);
        const lo = blocks.reduce((a, b) => (b < a ? b : a));
        const hi = blocks.reduce((a, b) => (b > a ? b : a));
        const tops = (await pub.getLogs({ address: controller, event: toppedUpEvent, fromBlock: lo, toBlock: hi }))
          .filter((t) => known.has(t.args.agent!.toLowerCase()));
        // A grant creation pays a fee too, but without a ToppedUp in the same transaction: only top-up fees match.
        const byTx = new Map(tops.map((t) => [`${t.transactionHash}:${t.args.grantId}`, t]));
        // The events don't name the token: a grant in a worthless token of the agent's own could "pay" any fee. A fee only counts
        // when the same transaction moved exactly that much USDC to the recipient (each USDC transfer backs one fee).
        const paid = new Map<string, number>();
        for (const t of await pub.getLogs({ address: usdc, event: transferEvent, args: { to: recipient }, fromBlock: lo, toBlock: hi })) {
          const k = `${t.transactionHash}:${t.args.value}`;
          paid.set(k, (paid.get(k) ?? 0) + 1);
        }
        const out: TopUpFee[] = [];
        for (const f of fees) {
          const t = byTx.get(`${f.transactionHash}:${f.args.grantId}`);
          if (!t) continue;
          const k = `${f.transactionHash}:${f.args.fee}`;
          const n = paid.get(k) ?? 0;
          if (n === 0) continue;
          paid.set(k, n - 1);
          out.push({ agent: getAddress(t.args.agent!), fee: f.args.fee!, block: f.blockNumber! as bigint, tx: f.transactionHash! as Hex });
        }
        return out;
      },
    }),
  };
}

