// Batch collection: accumulated fees are pulled from the seller's fee grant with a `topUp(grantId, amount)` the fee
// collector wallet sends ITSELF (a transaction the agent sends itself is free in the contract; money goes owner → collector).
//
// Safety order (better to under-collect than to collect twice):
//   1. a collection record is opened and the fee rows are linked to it (in one database transaction)  → pending
//   2. the transaction is sent, the hash is written                                                  → sent
//   3. the receipt is verified to show the EXACT amount going from the owner to the collector        → success
//   send error / failed on-chain → failed (rows released, they go into the next collection)
//   a half-finished record without a hash (the process crashed while sending) → unknown (rows stay linked, reviewed by hand)
// Before each collection the ledger is compared with the chain: what was ever taken from a grant is written in the grant itself. The ledger
// knows of less when an older copy of the database was restored; what it lost counts as paid then, instead of being taken a second time.
// A fee that doesn't fit what a grant has left today is passed over, so one large sale's share can't hold up the others; they are
// collected on their own terms (the threshold, a day, or before they would shut the account: credit.worthApart).
// An account whose grants can't cover its fees, or too few of them, is asked again after 5, 15 and then every 60 minutes (each try reads the
// chain several times), and at once when it gives another grant or a settlement's own reading shows that enough fits.
// Fees that reach the threshold are collected right away (`wanted`, `createRounds`); the minute's round finds everything else.
// Collections run one by one (sequentially): so the collector wallet's nonces don't clash and an account has one collection at a time.

import { failedBeforeBroadcast } from "@allotrxyz/shared";
import type { Address, Hex } from "viem";
import type { Credit, GrantCapacity } from "./credit.ts";
import type { BillingStore, Collection } from "./store.ts";

const WAITS_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000];

export interface CollectorChain {
  /** Sends topUp from the collector wallet; the transaction hash. */
  topUp(grantId: bigint, amount: bigint): Promise<Hex>;
  /** Did the transaction succeed with exactly `amount` USDC transferred `from → collector` in the receipt? Null without a receipt. */
  confirm(txHash: Hex, from: Address, amount: bigint): Promise<boolean | null>;
}

export function createCollector(o: {
  store: BillingStore;
  credit: Credit;
  chain: CollectorChain;
  now?: () => number; // ms
  staleMs?: number; // a 'pending' record without a hash older than this becomes 'unknown' (default 2 min)
  sentTimeoutMs?: number; // if a 'sent' record's receipt doesn't arrive within this, 'unknown' (default 1 h)
  log?: (m: string) => void;
  onCollected?: (c: Collection) => void; // successful collection (webhook fees.collected)
}) {
  const now = o.now ?? Date.now;
  const staleMs = o.staleMs ?? 120_000;
  const sentTimeoutMs = o.sentTimeoutMs ?? 3_600_000;
  const log = o.log ?? ((m) => console.log(`[facilitator/collect] ${m}`));
  let running: Promise<{ collected: bigint; collections: number }> | undefined;

  async function settleOpen(c: Collection, owner: Address | undefined): Promise<void> {
    if (c.status === "pending") {
      // No hash: either about to be sent (this process) or crashed while sending. If it's old, the outcome is unknown.
      if (now() - c.createdAt * 1000 > staleMs) {
        o.store.markCollectionUnknown(c.id, "left half-finished before the hash was written; check on-chain by hand");
        log(`!!! ${c.id} (account ${c.account}, grant #${c.grantId}, ${c.amount}) outcome unknown: check by hand (its fees are left out of the account's debt until reviewed)`);
      }
      return;
    }
    if (c.status !== "sent" || !c.txHash) return;
    if (!owner) {
      // The fee grant is no longer bound to this account (removed or moved): its receipt can't be checked against an owner.
      // Without this it would stay "sent" for good and block the account's collections; leave it for review instead.
      if (now() - c.updatedAt * 1000 > sentTimeoutMs) {
        o.store.markCollectionUnknown(c.id, `fee grant #${c.grantId} is no longer bound to the account (${c.txHash})`);
        log(`!!! ${c.id}: fee grant #${c.grantId} unbound while the collection was open (${c.txHash}): check by hand`);
      }
      return;
    }
    const ok = await o.chain.confirm(c.txHash, owner, c.amount);
    if (ok === null) {
      // No receipt yet; next round. If it's been missing for very long (the transaction may have dropped), leave it for review:
      // the rows stay linked, the account opens up for new collections.
      if (now() - c.updatedAt * 1000 > sentTimeoutMs) {
        o.store.markCollectionUnknown(c.id, `receipt didn't arrive within ${Math.round(sentTimeoutMs / 60_000)} min (${c.txHash})`);
        log(`!!! ${c.id} receipt never arrived (${c.txHash}): check by hand (its fees are left out of the account's debt until reviewed)`);
      }
      return;
    }
    if (ok) {
      o.store.markCollectionSuccess(c.id);
      o.credit.invalidate(c.account);
      try { o.onCollected?.({ ...c, status: "success" }); } catch (e) { log(`${c.id} notification: ${(e as Error).message}`); }
      log(`${c.id}: account ${c.account} grant #${c.grantId} → ${c.amount} µUSDC collected (${c.txHash})`);
    } else {
      o.store.markCollectionFailed(c.id, `transaction failed or the expected transfer is missing (${c.txHash})`);
      o.credit.invalidate(c.account);
      log(`${c.id}: collection failed (${c.txHash}); the fees wait for the next collection`);
    }
  }

  const ownerOf = (account: string, grantId: bigint) => o.store.listFeeGrants(account).find((g) => g.grantId === grantId)?.owner;

  type Charges = ReturnType<BillingStore["collectableCharges"]>;
  /**
   * What each grant would pay: oldest first, as many as fit; one that doesn't fit is left for the next grant or another day.
   * `worth`: is that worth sending? A fee that fits nowhere keeps the account's debt due for as long as it is stuck, so the fees
   * that do fit are judged on their own, or every new one of them would be collected alone, for more gas than it brings.
   */
  function plan(account: string, all: Charges, caps: GrantCapacity[]) {
    let rest = all, sum = 0n, room = 0n;
    let oldest: number | undefined;
    const takes: { grant: GrantCapacity["grant"]; take: Hex[] }[] = [];
    for (const { grant, cap } of caps) {
      const take: Hex[] = [];
      let mine = 0n;
      let first: number | undefined; // the charges come oldest first
      room += cap;
      const left = rest.filter((c) => {
        if (mine + c.fee > cap) return true;
        mine += c.fee;
        first ??= c.createdAt;
        take.push(c.txHash);
        return false;
      });
      if (mine === 0n) continue; // only fees rounded down to nothing: a transfer of 0 is refused on-chain, they go with the next real one
      rest = left;
      oldest = Math.min(oldest ?? first!, first!);
      sum += mine;
      takes.push({ grant, take });
    }
    return { takes, left: rest.length, worth: takes.length > 0 && (rest.length === 0 || o.credit.worthApart(account, sum, oldest, room)) };
  }

  const waits = new Map<string, { until: number; step: number; grants: string }>();
  const grantsOf = (account: string) => o.store.listFeeGrants(account).map((g) => g.grantId).join();
  /** Nothing was worth collecting last time and nothing we know of has changed since. */
  function waiting(account: string): boolean {
    const w = waits.get(account);
    if (!w || now() >= w.until) return false;
    if (w.grants !== grantsOf(account)) return waits.delete(account), false;
    return !plan(account, o.store.collectableCharges(account), o.credit.lastRead(account) ?? []).worth;
  }

  async function collectAccount(account: string): Promise<{ collected: bigint; collections: number }> {
    let collected = 0n;
    let collections = 0;
    if (o.store.collectableCharges(account).length === 0) return { collected, collections };
    const caps = await o.credit.capacities(account, true);
    let restored = false;
    for (const { grant, spent } of caps) {
      const lost = spent === undefined ? 0n : spent - o.store.takenFrom(grant.grantId);
      if (lost <= 0n) continue;
      restored = true;
      const { id, charges } = o.store.recordTaken(account, grant.grantId, lost);
      log(`!!! ${id}: account ${account}: ${lost} µUSDC more were collected from grant #${grant.grantId} than the ledger knows (was an older copy of it restored?); counted as paid, with ${charges} fees`);
    }
    if (restored) o.credit.invalidate(account);
    if (restored && !o.credit.due(account)) return { collected, collections };
    const { takes, left, worth } = plan(account, o.store.collectableCharges(account), caps);
    if (!worth) {
      const step = Math.min((waits.get(account)?.step ?? -1) + 1, WAITS_MS.length - 1);
      waits.set(account, { until: now() + WAITS_MS[step]!, step, grants: grantsOf(account) });
      log(`account ${account}: ${left} fees don't fit the grant capacity (retried later)`);
      return { collected, collections };
    }
    waits.delete(account);
    for (const { grant, take } of takes) {
      const c = o.store.createCollection(account, grant.grantId, take);
      if (!c) continue; // another collection linked them in the meantime
      let hash: Hex;
      try {
        hash = await o.chain.topUp(grant.grantId, c.amount);
      } catch (e) {
        const msg = ((e as { shortMessage?: string }).shortMessage ?? (e as Error).message).split("\n")[0]!;
        if (failedBeforeBroadcast(e)) {
          o.store.markCollectionFailed(c.id, msg);
          log(`${c.id}: couldn't send (account ${account}, grant #${grant.grantId}): ${msg}`);
        } else {
          // A timeout or a dropped connection: the transaction may be on-chain. Freeing the fees would collect them twice.
          o.store.markCollectionUnknown(c.id, `send outcome unknown (${msg}); check the collector's transactions on-chain`);
          log(`!!! ${c.id}: send outcome unknown (account ${account}, grant #${grant.grantId}): ${msg}; review it by hand`);
        }
        o.credit.invalidate(account);
        continue;
      }
      o.store.markCollectionSent(c.id, hash);
      await settleOpen({ ...c, status: "sent", txHash: hash }, grant.owner);
      const after = o.store.listCollections(account, 5).find((x) => x.id === c.id);
      if (after?.status === "success") {
        collected += c.amount;
        collections++;
      }
    }
    if (left) log(`account ${account}: ${left} fees didn't fit the grant capacity (retried later)`);
    return { collected, collections };
  }

  async function tick(): Promise<{ collected: bigint; collections: number }> {
    // 1. Reconcile half-finished ones; no new collection for an account with an open one.
    const busy = new Set<string>();
    for (const c of o.store.openCollections()) {
      try {
        await settleOpen(c, ownerOf(c.account, c.grantId));
      } catch (e) {
        log(`${c.id} couldn't be reconciled: ${(e as Error).message.split("\n")[0]}`);
      }
      busy.add(c.account);
    }
    for (const c of o.store.openCollections()) busy.add(c.account);
    // 2. Collect from accounts that are due.
    let collected = 0n;
    let collections = 0;
    for (const account of o.store.accountsWithCollectable()) {
      if (busy.has(account) || !o.credit.due(account) || waiting(account)) continue;
      try {
        const r = await collectAccount(account);
        collected += r.collected;
        collections += r.collections;
      } catch (e) {
        log(`account ${account} collection: ${(e as Error).message.split("\n")[0]}`);
      }
    }
    return { collected, collections };
  }

  return {
    /** One round (one round at a time; a call waits for the running round). */
    run(): Promise<{ collected: bigint; collections: number }> {
      running ??= tick().finally(() => (running = undefined));
      return running;
    },

    /** Worth a round now, not at the next minute? After a failed collection the minute is soon enough: each try may cost gas. */
    wanted: (account: string): boolean => o.credit.due(account) && o.store.standing(account).lastCollection !== "failed" && !waiting(account),
  };
}

export type Collector = ReturnType<typeof createCollector>;

/**
 * The minute's round (`full`, collecting included) and rounds that only collect, never two at once: they share a wallet. What is asked
 * for during a round runs after it, once; a minute's round that finds the last one still running is skipped.
 */
export function createRounds(o: { full: () => Promise<unknown>; collect: () => Promise<unknown>; log?: (m: string) => void }) {
  let running: "full" | "collect" | undefined;
  let next: "full" | "collect" | undefined;
  async function start(kind: "full" | "collect"): Promise<void> {
    running = kind;
    try {
      await o[kind]();
    } catch (e) {
      (o.log ?? console.error)(`[facilitator] periodic job: ${(e as Error).message}`);
    }
    running = undefined;
    const then = next;
    next = undefined;
    if (then) await start(then);
  }
  return {
    async full(): Promise<void> {
      if (!running) return start("full");
      if (running === "collect") next = "full";
    },
    async soon(): Promise<void> {
      if (!running) return start("collect");
      next ??= "collect";
    },
  };
}
