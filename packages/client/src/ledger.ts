// Budget ledger: "reserve and reconcile".
//
// Every signed check enters the ledger as a row:
//   reserved → signed, result not known yet. Counted as DEDUCTED from the budget.
//   spent    → the money definitely left (the server gave a receipt or the nonce is used on-chain).
//   released → the check expired and was verified unused on-chain. Returned to the budget.
//
// Why not give it back immediately on a failed request? A signed check is valid until validBefore. A malicious
// server could return 404, keep the check and cash it before it expires. Only AFTER expiry can we look at the
// chain and say "this nonce is unused"; from then on the check is worthless.

import type { Address, Hex } from "viem";

export type LedgerStatus = "reserved" | "spent" | "released";

export type LedgerEntry = {
  id: string; // payer:nonce
  payer: Address;
  nonce: Hex;
  network: string;
  asset: Address;
  payTo: Address;
  amount: string; // string to carry the bigint losslessly in JSON
  url: string;
  status: LedgerStatus;
  createdAt: number; // unix seconds
  validBefore: number; // unix seconds; the check can't be used after this time
  txHash?: string;
  // The server gave no successful receipt but gave a hash saying "transaction in flight" (e.g. settlement_pending).
  // If the check later turns out to be used on-chain, this hash may prove an honest delay.
  claimedTx?: string;
  // The request carrying the signed check failed at the transport level (timeout, connection reset, response too large): we never
  // saw the seller's answer, or this process stopped before it came. If the check turns out cashed, that's a soft signal, not proof of non-delivery (see blocklist.ts).
  transportError?: string;
  note?: string;
  /** How it was paid: missing = an ordinary USDC check; "gateway" = from the agent's Circle Gateway balance (`txHash` is then Circle's transfer id). */
  via?: "gateway";
};

export interface LedgerStore {
  load(): Promise<LedgerEntry[]>;
  /**
   * `entries` is the whole ledger. `changes` is what differs from the last save that succeeded (null = removed), for a store that
   * can write single rows; one that ignores it keeps working.
   */
  save(entries: LedgerEntry[], changes?: ReadonlyMap<string, LedgerEntry | null>): Promise<void>;
}

export class MemoryLedgerStore implements LedgerStore {
  #entries: LedgerEntry[] = [];
  async load() {
    return this.#entries.map((e) => ({ ...e }));
  }
  async save(entries: LedgerEntry[]) {
    this.#entries = entries.map((e) => ({ ...e }));
  }
}

// Asks the chain whether a check has been used (USDC's authorizationState function).
export type AuthorizationChecker = (asset: Address, payer: Address, nonce: Hex) => Promise<boolean>;

export class BudgetExceededError extends Error {
  readonly limit: bigint;
  readonly used: bigint;
  readonly requested: bigint;
  constructor(limit: bigint, used: bigint, requested: bigint) {
    super(`budget exceeded: used ${used} + requested ${requested} > limit ${limit}`);
    this.name = "BudgetExceededError";
    this.limit = limit;
    this.used = used;
    this.requested = requested;
  }
}

// Is the hash the server gave really THIS check's settlement? (verified on-chain via the AuthorizationUsed event)
// false = definitely not; when the chain can't be read it must throw (the check then stays pending, nobody is blamed).
export type SettlementVerifier = (entry: LedgerEntry, txHash: string) => Promise<boolean>;

/**
 * Asks Circle whether a Gateway payment went through: the transfer's id, or null if there is none (or it failed). Must throw when
 * there's no clear answer.
 */
export type GatewayLookup = (entry: LedgerEntry) => Promise<string | null>;

export type ReconcileResult = {
  released: LedgerEntry[]; // expired, unused → returned to the budget
  settledLate: LedgerEntry[]; // no receipt came but the server's proof was verified → honest delay
  spent: LedgerEntry[]; // neither receipt nor proof but the check was cashed → suspicious (strike candidate; soft if transportError)
  stillPending: LedgerEntry[]; // not expired yet, or the chain couldn't be read for it (retried next round)
};

// reconcile() looks at a check only this long after its validBefore: a check cashed in the last valid block can still be
// invisible to a lagging RPC node, and our clock can run a little ahead of the chain's. Releasing it then would hand the budget
// back although the money left.
export const DEFAULT_RECONCILE_MARGIN_SECONDS = 30;

// With `keepSettled`: an entry stays at least this long, however many there are.
const SETTLED_KEPT_SECONDS = 600;

// A Gateway payment is valid for 7 days, but Circle can say much earlier that it was taken. Asked from 5 minutes after signing
// (the request itself is long over), then at growing intervals: about 80 questions over the 7 days.
const GATEWAY_FIRST_LOOK_SECONDS = 300;

export class Ledger {
  #store: LedgerStore;
  #entries: LedgerEntry[] | null = null;
  readonly #changes = new Map<string, LedgerEntry | null>(); // not saved yet
  #lock: Promise<unknown> = Promise.resolve();
  #reconciling: Promise<ReconcileResult> | undefined;
  readonly #lookedAt = new Map<string, number>(); // Gateway payments still open: when Circle was last asked
  readonly limit?: bigint;
  readonly window: "24h" | "total";
  readonly #keepSettled: number;
  #now: () => number;
  #margin: number;

  constructor(opts: { store?: LedgerStore; budget?: { limit: bigint; window: "24h" | "total" }; now?: () => number; reconcileMarginSeconds?: number; keepSettled?: number } = {}) {
    this.#store = opts.store ?? new MemoryLedgerStore();
    this.limit = opts.budget?.limit;
    this.window = opts.budget?.window ?? "total";
    this.#keepSettled = this.limit === undefined ? (opts.keepSettled ?? Infinity) : Infinity; // a budget is counted from all entries
    this.#now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.#margin = opts.reconcileMarginSeconds ?? DEFAULT_RECONCILE_MARGIN_SECONDS;
  }

  // Every ledger change is queued so that two concurrent payments can't interleave their "check → reserve" steps
  // and exceed the limit together (the same idea as the facilitator's SendQueue).
  // `write`: whether to save afterwards (false for reads; a function decides from the result, e.g. reconcile changed nothing).
  #exclusive<T>(fn: (entries: LedgerEntry[]) => Promise<T> | T, write: boolean | ((r: T) => boolean) = true): Promise<T> {
    const run = async () => {
      this.#entries ??= await this.#store.load();
      const result = await fn(this.#entries);
      if (typeof write === "function" ? write(result) : write) {
        this.#dropOld(this.#entries);
        if (this.#changes.size) await this.#store.save(this.#entries, this.#changes);
        this.#changes.clear(); // a save that failed leaves them for the next one
      }
      return result;
    };
    const p = this.#lock.then(run, run);
    this.#lock = p.catch(() => {});
    return p;
  }

  #change(e: LedgerEntry, change: Partial<LedgerEntry>) {
    Object.assign(e, change);
    this.#changes.set(e.id, e);
  }

  // Long lists make every payment slower: above `keepSettled` entries the oldest settled ones go. Open ones always
  // stay, and one settled just now stays until a later save.
  #dropOld(entries: LedgerEntry[]) {
    const before = this.#now() - SETTLED_KEPT_SECONDS;
    let over = entries.length - this.#keepSettled;
    for (let i = 0; over > 0 && i < entries.length && entries[i]!.createdAt < before; ) {
      const e = entries[i]!;
      if (e.status === "reserved" || this.#changes.has(e.id)) {
        i++;
        continue;
      }
      entries.splice(i, 1);
      this.#changes.set(e.id, null);
      over--;
    }
  }

  // Amount counted against the budget: "reserved" + "spent" (within the window).
  #used(entries: LedgerEntry[]): bigint {
    const since = this.window === "24h" ? this.#now() - 24 * 3600 : -Infinity;
    return entries
      .filter((e) => e.status !== "released" && e.createdAt >= since)
      .reduce((sum, e) => sum + BigInt(e.amount), 0n);
  }

  async used(): Promise<bigint> {
    return this.#exclusive((entries) => this.#used(entries), false);
  }

  async remaining(): Promise<bigint | undefined> {
    if (this.limit === undefined) return undefined;
    const used = await this.used();
    return this.limit > used ? this.limit - used : 0n;
  }

  // Called BEFORE signing. Throws if the limit would be exceeded; nothing is signed.
  async reserve(entry: Omit<LedgerEntry, "status" | "createdAt">): Promise<LedgerEntry> {
    return this.#exclusive((entries) => {
      const amount = BigInt(entry.amount);
      if (this.limit !== undefined) {
        const used = this.#used(entries);
        if (used + amount > this.limit) throw new BudgetExceededError(this.limit, used, amount);
      }
      const full: LedgerEntry = { ...entry, status: "reserved", createdAt: this.#now() };
      entries.push(full);
      this.#changes.set(full.id, full);
      return { ...full };
    });
  }

  // The server gave a successful receipt (PAYMENT-RESPONSE success).
  async markSpent(id: string, txHash?: string, note?: string): Promise<void> {
    await this.#exclusive((entries) => {
      const e = entries.find((x) => x.id === id);
      if (e) this.#change(e, { status: "spent", ...(txHash ? { txHash } : {}), ...(note ? { note } : {}) });
    });
  }

  // Fully rolls back a reservation that has NOT been signed yet (e.g. the top-up failed before signing).
  // Must not be used for a signed check: that can be cashed until it expires (leave it to reconcile).
  async cancel(id: string): Promise<void> {
    await this.#exclusive((entries) => {
      const i = entries.findIndex((x) => x.id === id && x.status === "reserved");
      if (i < 0) return;
      entries.splice(i, 1);
      this.#changes.set(id, null);
    });
  }

  async note(id: string, note: string, claimedTx?: string): Promise<void> {
    await this.#exclusive((entries) => {
      const e = entries.find((x) => x.id === id);
      if (e) this.#change(e, { note, ...(claimedTx ? { claimedTx } : {}) });
    });
  }

  // Checks expired "reserved" checks against the chain (expired = validBefore + the margin has passed).
  //   unused                          → released
  //   used + verified proof           → spent, settledLate (honest delay: the chain was slow, the connection dropped...)
  //   used + no/fake proof            → spent, in the spent list (suspicious)
  // An entry whose chain read fails stays "reserved" untouched (retried next time): nothing is changed in memory before every
  // RPC call for that entry has finished, so a failed read can't leave a half-updated status behind.
  //
  // The chain is read OUTSIDE the ledger lock (payments reserving and settling meanwhile don't wait for RPC round trips): first
  // a snapshot of the expired checks, then the reads, then the outcomes applied to entries still "reserved". Concurrent calls
  // share one run.
  //
  // Payments through Circle Gateway are looked up with `gateway` instead, already before they expire: taken → spent (the same
  // proof rule), not taken → released, but only after expiry.
  reconcile(isUsed: AuthorizationChecker, verify?: SettlementVerifier, gateway?: GatewayLookup): Promise<ReconcileResult> {
    this.#reconciling ??= this.#reconcileOnce(isUsed, verify, gateway).finally(() => (this.#reconciling = undefined));
    return this.#reconciling;
  }

  async #reconcileOnce(isUsed: AuthorizationChecker, verify?: SettlementVerifier, gateway?: GatewayLookup): Promise<ReconcileResult> {
    const now = this.#now();
    const snapshot = await this.#exclusive((entries) => entries.filter((x) => x.status === "reserved").map((e) => ({ ...e })), false);
    const result: ReconcileResult = { released: [], settledLate: [], spent: [], stillPending: [] };
    for (const id of this.#lookedAt.keys()) if (!snapshot.some((e) => e.id === id)) this.#lookedAt.delete(id);
    const isExpired = (e: LedgerEntry) => now > e.validBefore + this.#margin;
    const lookDue = (e: LedgerEntry) => {
      const age = now - e.createdAt;
      return age >= GATEWAY_FIRST_LOOK_SECONDS && now - (this.#lookedAt.get(e.id) ?? -Infinity) >= Math.max(60, Math.min(age / 10, 6 * 3600));
    };
    const expired = snapshot.filter((e) => {
      const due = e.via === "gateway" ? !!gateway && lookDue(e) : isExpired(e);
      if (!due) result.stillPending.push(e); // can still be cashed (or was, a moment ago); leave it alone
      return due;
    });
    // Reads: a few at a time
    const outcomes = new Map<string, { used: boolean; evidenceOk: boolean; tx?: string }>();
    for (let i = 0; i < expired.length; i += 8)
      await Promise.all(expired.slice(i, i + 8).map(async (e) => {
        try {
          if (e.via === "gateway") {
            this.#lookedAt.set(e.id, now);
            const tx = await gateway!(e);
            if (tx !== null) outcomes.set(e.id, { used: true, evidenceOk: e.claimedTx?.toLowerCase() === tx.toLowerCase(), tx });
            else if (isExpired(e)) outcomes.set(e.id, { used: false, evidenceOk: false });
            else result.stillPending.push(e);
            return;
          }
          const used = await isUsed(e.asset, e.payer, e.nonce);
          // Without a verifier we trust the server's proof; with one we check on-chain whether it settled this check.
          // A verifier that can't read the chain throws: the entry stays pending rather than counting as a false proof.
          const evidenceOk = used && e.claimedTx ? (verify ? await verify(e, e.claimedTx) : true) : false;
          outcomes.set(e.id, { used, evidenceOk });
        } catch {
          result.stillPending.push(e); // couldn't read the chain: try again next round
        }
      }));
    if (!outcomes.size) return result;
    return this.#exclusive((entries) => {
      for (const e of entries) {
        const o = outcomes.get(e.id);
        if (!o) continue;
        if (e.status !== "reserved") continue; // settled meanwhile (a late receipt): that outcome stands
        if (o.used) {
          if (o.evidenceOk) {
            this.#change(e, { status: "spent", txHash: e.claimedTx, note: "settled late (the transaction the server gave was verified)" });
            result.settledLate.push({ ...e });
          } else {
            // Every answer leaves a note and every failed request its error. Neither means that this process stopped while the request
            // was open: what the seller answered is unknown, so it is treated like a dropped connection.
            if (!e.note && !e.claimedTx && !e.transportError) e.transportError = "this process stopped before the answer was recorded";
            const note = e.claimedTx
              ? "no receipt, the transaction the server gave doesn't belong to this check"
              : e.transportError
                ? `no response received (transport error: ${e.transportError}) but ${o.tx ? "taken from the Circle Gateway balance" : "used on-chain"}`
                : `no receipt received but ${o.tx ? "taken from the Circle Gateway balance" : "used on-chain"}`;
            this.#change(e, { status: "spent", note, ...(o.tx ? { txHash: o.tx } : {}) });
            result.spent.push({ ...e });
          }
        } else {
          this.#change(e, { status: "released" });
          result.released.push({ ...e });
        }
      }
      return result;
    }, (r) => r.released.length + r.settledLate.length + r.spent.length > 0); // nothing settled → nothing to write
  }

  // The request carrying this signed check failed at the transport level (no answer from the seller at all).
  async transportError(id: string, message: string): Promise<void> {
    await this.#exclusive((entries) => {
      const e = entries.find((x) => x.id === id);
      if (e) this.#change(e, { transportError: message.slice(0, 160), note: `transport error: ${message.slice(0, 160)}` });
    });
  }

  async entries(): Promise<LedgerEntry[]> {
    return this.#exclusive((entries) => entries.map((e) => ({ ...e })), false);
  }
}
