// Batch collection: accumulated fees are pulled from the seller's fee grant with a `topUp(grantId, amount)` the fee
// collector wallet sends ITSELF (a transaction the agent sends itself is free in the contract; money goes owner → collector).
//
// Safety order (better to under-collect than to collect twice):
//   1. a collection record is opened and the fee rows are linked to it (in one database transaction)  → pending
//   2. the transaction is sent, the hash is written                                                  → sent
//   3. the receipt is verified to show the EXACT amount going from the owner to the collector        → success
//   send error / failed on-chain → failed (rows released, they go into the next collection)
//   a half-finished record without a hash (the process crashed while sending) → unknown (rows stay linked, reviewed by hand)
// Collections run one by one (sequentially): so the collector wallet's nonces don't clash and an account has one collection at a time.

import { failedBeforeBroadcast } from "@allotrxyz/shared";
import type { Address, Hex } from "viem";
import type { Credit } from "./credit.ts";
import type { BillingStore, Collection } from "./store.ts";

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

  async function collectAccount(account: string): Promise<{ collected: bigint; collections: number }> {
    let collected = 0n;
    let collections = 0;
    const charges = o.store.collectableCharges(account);
    if (charges.length === 0) return { collected, collections };
    const caps = (await o.credit.capacities(account, true)).filter((c) => c.cap > 0n);
    let i = 0;
    for (const { grant, cap } of caps) {
      // The longest oldest-first run that fits this grant (fees are small, order is kept).
      const take: Hex[] = [];
      let sum = 0n;
      while (i < charges.length && sum + charges[i]!.fee <= cap) {
        sum += charges[i]!.fee;
        take.push(charges[i]!.txHash);
        i++;
      }
      if (take.length === 0) continue;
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
    if (i < charges.length) log(`account ${account}: ${charges.length - i} fees didn't fit the grant capacity (retried later)`);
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
      if (busy.has(account) || !o.credit.due(account)) continue;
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
  };
}

export type Collector = ReturnType<typeof createCollector>;
