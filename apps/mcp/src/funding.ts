// Root budget from several grants: a grant index (from the chain) + top-ups and refunds across grants.
//
// In the hosted version several wallets can be linked to an account and each gives the account's orchestrator its own
// SpendController grant. The orchestrator's spending wallet is fed from the TOTAL of these grants:
//   - Order: the user's wallet order (account setting), a wallet's grants from oldest to newest.
//   - Toppable = the sum of each grant's on-chain remaining (`available`, 0 if revoked/expired).
//   - A top-up is split across the grants in order; if one fails (e.g. the owner's balance/allowance isn't enough) it moves on
//     to the next. Each successful part is kept in the credit as its grant's lot (credit.ts, LotCredit).
//   - Refunds go through the lots FIFO, sending each part to ITS OWN grant's owner; it stops at the first error (returns the partial
//     refund amount, the remaining lots wait for the next refund).
// To find grants, all on-chain grants are read once and indexed in the database (GrantIndexer); later
// rounds only read new grants. The "revoked" flag in the index is only a filtering convenience: the real decision is
// the `available` read from the chain every time.

import type { Address } from "viem";
import type { GrantIndexStore, IndexedGrant } from "./sqlite.ts";
import type { LotCredit } from "./credit.ts";

/**
 * Binds the database to a single SpendController address. The grant index, credit lots and refunds are kept by grant id
 * (`spend:<id>`); ids are contract-specific. In a database opened with another contract, old ids would get mixed up with the new
 * contract's grants (refund to the wrong owner, top-up from the wrong grant). So it won't open if the address changed.
 * On first open the address is saved.
 */
export function bindSpendController(kv: { get(ns: string, key: string): string | undefined; set(ns: string, key: string, value: string): void }, address: Address) {
  const stored = kv.get("meta", "spend-controller");
  if (!stored) return kv.set("meta", "spend-controller", address.toLowerCase());
  if (stored !== address.toLowerCase())
    throw new Error(
      `This database was used with another SpendController contract (${stored}, now ${address.toLowerCase()}). ` +
        "Grant ids are contract-specific so it won't open: refund the remaining buffer on the old contract and start with a new database.",
    );
}

/** Reading grants from the chain (with viem in main; fake in tests). */
export interface GrantReader {
  count(): Promise<bigint>;
  grants(ids: bigint[]): Promise<{ owner: Address; agent: Address; parent: bigint; expiry: number; revoked: boolean }[]>;
}

export class GrantIndexer {
  readonly #reader: GrantReader;
  readonly #store: GrantIndexStore;
  readonly #batch: number;
  #running: Promise<number> | undefined;

  constructor(o: { reader: GrantReader; store: GrantIndexStore; batch?: number }) {
    this.#reader = o.reader;
    this.#store = o.store;
    this.#batch = o.batch ?? 200;
  }

  /** Adds new grants to the index; returns how many were added. Concurrent calls share one read. */
  sync(): Promise<number> {
    this.#running ??= this.#sync().finally(() => (this.#running = undefined));
    return this.#running;
  }

  async #sync(): Promise<number> {
    const count = Number(await this.#reader.count());
    let cursor = this.#store.cursor();
    const start = cursor;
    while (cursor < count) {
      const ids = Array.from({ length: Math.min(this.#batch, count - cursor) }, (_, i) => BigInt(cursor + i + 1));
      const got = await this.#reader.grants(ids);
      const rows: IndexedGrant[] = got.map((g, i) => ({
        id: Number(ids[i]), owner: g.owner, agent: g.agent, parent: Number(g.parent), expiry: g.expiry, revoked: g.revoked,
      }));
      cursor += ids.length;
      this.#store.upsert(rows, cursor); // each batch in its own transaction: if interrupted it resumes where it left off
    }
    return cursor - start;
  }

  /**
   * Refreshes from the chain the revoked status of this agent's grants that still look live in the index. `sync` only adds NEW grants;
   * if a grant is revoked later (from the panel, the relay or a block explorer) the index only learns it here.
   * Returns the number changed. Throws on a read error; the caller may swallow it (the old state stays, a top-up is still rejected on-chain).
   */
  async refresh(agent: Address, now: number): Promise<number> {
    const live = this.#store.byAgent(agent).filter((g) => !g.revoked && g.expiry >= now);
    let changed = 0;
    for (let i = 0; i < live.length; i += this.#batch) {
      const part = live.slice(i, i + this.#batch);
      const got = await this.#reader.grants(part.map((g) => BigInt(g.id)));
      got.forEach((g, j) => {
        if (g.revoked) (this.#store.setRevoked(part[j]!.id, true), changed++);
      });
    }
    return changed;
  }

  /** Grants given to this address whose owner is in `owners`, not revoked and not expired, in `owners` order. */
  grantsFor(agent: Address, owners: Address[], now: number): FundingGrant[] {
    const rank = new Map(owners.map((o, i) => [o.toLowerCase(), i]));
    return this.#store
      .byAgent(agent)
      .filter((g) => rank.has(g.owner) && !g.revoked && g.expiry >= now)
      .sort((a, b) => rank.get(a.owner)! - rank.get(b.owner)! || a.id - b.id)
      .map((g) => ({ id: BigInt(g.id), owner: g.owner as Address }));
  }
}

export type FundingGrant = { id: bigint; owner: Address };

/**
 * A grant's daily limit: the periodic limit converted to a day (e.g. 1 per hour → 24 per day, 7 per week → 1 per day). Without a periodic
 * limit the total limit (all of it can be spent in one day), without either 0 (unknown).
 */
export function dailyLimitOf(g: { periodLimit: bigint; period: number; totalLimit: bigint }): bigint {
  if (g.periodLimit > 0n && g.period > 0) return (g.periodLimit * 86_400n) / BigInt(g.period);
  return g.totalLimit;
}

export type BufferCapRule = { ratioPct: number; min: bigint; max: bigint };

/**
 * Buffer cap = ratioPct% of the grants' total daily limit, within [min, max]. The buffer isn't a daily limit
 * (it refills during the day); it's the money waiting in the orchestrator wallet, at risk if the server is compromised. For large grants
 * fewer top-ups, for small ones a small risk.
 */
export function bufferCap(daily: bigint, r: BufferCapRule): bigint {
  const v = (daily * BigInt(Math.round(r.ratioPct * 100))) / 10_000n;
  return v < r.min ? r.min : v > r.max ? r.max : v;
}

/** Chain actions on a single grant (via the relay; with spend-controller helpers in main). */
export interface GrantOps {
  available(id: bigint): Promise<bigint>;
  // Also covers the remaining on-chain fee (amount + fee ≤ remaining): the largest amount toppable after the fee is deducted.
  // If omitted, the fee is ignored.
  net?(gross: bigint): Promise<bigint>;
  dailyLimit?(id: bigint): Promise<bigint>; // the grant's daily limit (for the buffer cap; 0 if revoked/expired)
  topUp(g: FundingGrant, amount: bigint): Promise<{ txHash: string; via?: string; fee?: bigint }>;
  // fee: the accumulated usage fee going to the fee recipient before the refund (if given, the relay sends it first)
  refund(g: FundingGrant, amount: bigint, fee?: { amount: bigint; recipient: Address }): Promise<{ txHash: string }>;
  // The accumulated usage fee to deduct on refund (omitted or 0 if the relay has no usage tariff)
  /** `surcharge`: the refund-minimum part of `fee` (not a usage fee: not reported to `feePaid`). */
  refundFee?(): Promise<{ fee: bigint; recipient: Address | null; surcharge?: bigint }>;
  // A usage fee paid at a refund was confirmed (the fee source counts it toward its cap across calls)
  feePaid?(fee: bigint): void;
}

export const grantKey = (id: bigint) => `spend:${id}`;

export class GrantFunding {
  readonly #grants: () => Promise<FundingGrant[]>;
  readonly #ops: GrantOps;
  readonly #credit: LotCredit;
  readonly #log: (line: string) => void;

  constructor(o: { grants: () => Promise<FundingGrant[]>; ops: GrantOps; credit: LotCredit; log?: (line: string) => void }) {
    this.#grants = o.grants;
    this.#ops = o.ops;
    this.#credit = o.credit;
    this.#log = o.log ?? (() => {});
  }

  /** The grants in order and the largest amount toppable from each (after the fee is deducted). */
  async plan(): Promise<{ grant: FundingGrant; available: bigint }[]> {
    const grants = await this.#grants();
    const net = this.#ops.net;
    const avail = await Promise.all(
      grants.map(async (g) => {
        const gross = await this.#ops.available(g.id).catch(() => 0n);
        return net ? net(gross).catch(() => 0n) : gross;
      }),
    );
    return grants.map((grant, i) => ({ grant, available: avail[i] }));
  }

  async available(): Promise<bigint> {
    return (await this.plan()).reduce((s, p) => s + p.available, 0n);
  }

  /** Total daily limit of usable grants (an unreadable grant counts as 0). */
  async dailyLimit(): Promise<bigint> {
    const read = this.#ops.dailyLimit;
    if (!read) return 0n;
    const grants = await this.#grants();
    const limits = await Promise.all(grants.map((g) => read(g.id).catch(() => 0n)));
    return limits.reduce((s, x) => s + x, 0n);
  }

  /** Tries to top up `amount`; returns what was actually transferred. Error if nothing could be transferred from any grant. */
  async topUp(amount: bigint): Promise<{ txHash: string; via: string; amount: bigint; fee: bigint }> {
    let left = amount;
    let fee = 0n;
    const txs: string[] = [];
    const errors: string[] = [];
    for (const { grant, available } of await this.plan()) {
      if (left <= 0n) break;
      if (available <= 0n) continue;
      const part = available < left ? available : left;
      try {
        const r = await this.#ops.topUp(grant, part);
        this.#credit.addLot(grantKey(grant.id), grant.owner, part); // money arrived: write the lot right away (the fee isn't part of the lot)
        fee += r.fee ?? 0n;
        txs.push(r.txHash);
        left -= part;
      } catch (e) {
        errors.push(`#${grant.id}: ${(e as Error).message}`);
        this.#log(`grant #${grant.id} top-up error, moving to the next: ${(e as Error).message}`);
      }
    }
    const got = amount - left;
    if (got === 0n) throw new Error(errors.length ? `couldn't top up from any grant (${errors.join("; ")})` : "no grant to top up from");
    return { txHash: txs[txs.length - 1], via: txs.length > 1 ? `${txs.length} grants` : "1 grant", amount: got, fee };
  }

  /**
   * Out of the wallet up to `amount`: lots FIFO, each part to its own grant's owner. If there's an accumulated usage fee
   * (bps% of spent, not yet paid) the WHOLE debt (capped by `amount`, which never exceeds the wallet balance) is paid on the
   * FIRST refund call, independent of lot size: the relay asks that the debt be covered before anything is refunded, so splitting it
   * across small lots would 402 forever. In FIFO terms the fee consumes the oldest lots first; the refund parts follow.
   * On a 402 from the first call (the debt grew meanwhile; the body carries `owed`) the plan is rebuilt once with the new debt.
   * The returned `amount` is what was refunded to owners, `fee` what went to the fee recipient (only from confirmed calls). DOESN'T
   * change the credit: the caller deducts the sum of both with `credit.sub` (same FIFO order, same lots). Stops at the first error.
   */
  async refund(amount: bigint): Promise<{ txHash: string; amount: bigint; fee: bigint }> {
    let owed = 0n;
    let surcharge = 0n;
    let feeTo: Address | null = null;
    if (this.#ops.refundFee) {
      const q = await this.#ops.refundFee();
      feeTo = q.recipient;
      owed = feeTo ? q.fee : 0n;
      surcharge = feeTo ? (q.surcharge ?? 0n) : 0n;
    }
    const lots = mergeByGrant(this.#credit.lots());
    // Calls in order: the fee (≤ amount) eats the head of the FIFO, the rest is refunded lot by lot. The first call carries the fee.
    const plan = (debt: bigint) => {
      const fee = debt < amount ? debt : amount;
      let feeLeft = fee;
      let left = amount - fee;
      const calls: { lot: (typeof lots)[number]; value: bigint }[] = [];
      let lastConsumed: (typeof lots)[number] | undefined;
      let budget = amount;
      for (const lot of lots) {
        if (budget <= 0n) break;
        const take = lot.amount < budget ? lot.amount : budget;
        budget -= take;
        const toFee = feeLeft < take ? feeLeft : take;
        feeLeft -= toFee;
        const value = take - toFee < left ? take - toFee : left;
        left -= value;
        if (value > 0n) calls.push({ lot, value });
        else lastConsumed = lot;
      }
      if (calls.length === 0 && fee > 0n && lastConsumed) calls.push({ lot: lastConsumed, value: 0n }); // fee only
      return { fee: fee - feeLeft, calls };
    };
    let { fee, calls } = plan(owed);
    let feePaid = 0n;
    let refunded = 0n;
    const txs: string[] = [];
    let failure: string | undefined;
    let retried = false;
    for (let i = 0; i < calls.length; i++) {
      const { lot, value } = calls[i]!;
      const callFee = i === 0 ? fee : 0n;
      try {
        const g = { id: BigInt(lot.grant.slice("spend:".length)), owner: lot.owner as Address };
        const r = await this.#ops.refund(g, value, callFee > 0n ? { amount: callFee, recipient: feeTo! } : undefined);
        txs.push(r.txHash);
        refunded += value;
        feePaid += callFee;
        // The refund-minimum surcharge rides on the fee but isn't a usage fee (the client's usage cap must not count it).
        const usagePaid = callFee > surcharge ? callFee - surcharge : 0n;
        if (usagePaid > 0n) this.#ops.feePaid?.(usagePaid);
      } catch (e) {
        const newOwed = (e as { owed?: unknown }).owed;
        if (i === 0 && !retried && typeof newOwed === "bigint" && feeTo) {
          // The relay asks for a larger fee than we read (a payment settled meanwhile): rebuild once with its figure, but never
          // above what the fee source accepts under the client's cap (a fresh read of the debt).
          retried = true;
          let debt = newOwed;
          if (this.#ops.refundFee) {
            const fresh = await this.#ops.refundFee().catch(() => null);
            if (!fresh) {
              failure = `${lot.grant}: ${(e as Error).message}`;
              break;
            }
            if (fresh.fee < debt) debt = fresh.fee;
            surcharge = fresh.surcharge ?? 0n;
          }
          ({ fee, calls } = plan(debt));
          i = -1;
          continue;
        }
        failure = `${lot.grant}: ${(e as Error).message}`;
        break;
      }
    }
    if (refunded + feePaid === 0n) throw new Error(failure ? `refund failed (${failure})` : "no lot to refund");
    if (failure) this.#log(`partial refund: ${refunded} sent, stopped (${failure})`);
    return { txHash: txs[txs.length - 1]!, amount: refunded, fee: feePaid };
  }

  /** Owners of grants with credit (informational). */
  owners(): Address[] {
    return [...new Set(this.#credit.lots().map((l) => l.owner))] as Address[];
  }
}

// Merges consecutive lots of the same grant (FIFO order kept; doesn't merge if another grant is in between).
function mergeByGrant(lots: { grant: string; owner: string; amount: bigint }[]) {
  const out: typeof lots = [];
  for (const l of lots) {
    const last = out[out.length - 1];
    if (last && last.grant === l.grant) last.amount += l.amount;
    else out.push({ ...l });
  }
  return out;
}
