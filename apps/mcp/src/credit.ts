// Grant credit: how much of the money in the spending wallet came from THIS root grant and hasn't been spent yet.
//
// Refunds are limited to this amount. If money arrives in the wallet from another source (e.g. a faucet sent it to the agent
// address by mistake, or money left over from an earlier grant) it isn't sent to the grant owner.
//   top-up (from this grant)          → +amount
//   successful payment / cashed check → −amount
//   refund                       → −amount
// The record is kept per source (grant) and written to the persistent store: it stays correct after a server restart.

import type { KvStore } from "./store.ts";

export interface CreditStore {
  get(): bigint;
  add(amount: bigint): void;
  sub(amount: bigint): void;
}

export class MemoryCredit implements CreditStore {
  #v = 0n;
  get() {
    return this.#v;
  }
  add(a: bigint) {
    this.#v += a;
  }
  sub(a: bigint) {
    this.#v = this.#v > a ? this.#v - a : 0n;
  }
}

/** Credit stored in the key-value store (SQLite or memory) under the source key (e.g. "spend:4"). */
export class KvCredit implements CreditStore {
  readonly #kv: KvStore;
  readonly #key: string;
  constructor(kv: KvStore, key: string) {
    this.#kv = kv;
    this.#key = key;
  }
  get() {
    return BigInt(this.#kv.get("credit", this.#key) ?? "0");
  }
  #set(v: bigint) {
    this.#kv.set("credit", this.#key, (v > 0n ? v : 0n).toString());
  }
  add(a: bigint) {
    this.#set(this.get() + a);
  }
  sub(a: bigint) {
    this.#set(this.get() - a);
  }
}

// ── Several grants: lots ────────────────────────────────────────────────
//
// Several wallets can be linked to an account; each gives the orchestrator its own grant and top-ups are split among
// the grants. Then the answer to "whose money is this?" isn't a single number but lots in order of arrival:
//   top-up (from grant X)       → an X lot is appended (merged if the last lot is also X)
//   payment / cashed check      → deducted from the OLDEST lot (FIFO: money that came first is spent first)
//   refund                      → again starting from the oldest lot, each lot is refunded to ITS OWN grant owner
// Since refunds are FIFO too, `sub(refunded)` after a refund removes exactly the refunded lots.

export type CreditLot = { grant: string; owner: string; amount: bigint }; // grant: source key (e.g. "spend:4")

export class LotCredit implements CreditStore {
  readonly #kv: KvStore;
  readonly #key: string;

  /** `legacy`: the old single-grant record (ns "credit"); taken once as the first lot if the lot list is empty. */
  constructor(kv: KvStore, key = "lots", legacy?: { key: string; owner: string }) {
    this.#kv = kv;
    this.#key = key;
    if (legacy && kv.get("credit-lots", key) === undefined) {
      const old = BigInt(kv.get("credit", legacy.key) ?? "0");
      this.#save(old > 0n ? [{ grant: legacy.key, owner: legacy.owner.toLowerCase(), amount: old }] : []);
      kv.delete("credit", legacy.key);
    }
  }

  lots(): CreditLot[] {
    const raw = this.#kv.get("credit-lots", this.#key);
    if (!raw) return [];
    return (JSON.parse(raw) as { grant: string; owner: string; amount: string }[]).map((l) => ({ ...l, amount: BigInt(l.amount) }));
  }

  #save(lots: CreditLot[]) {
    this.#kv.set("credit-lots", this.#key, JSON.stringify(lots.filter((l) => l.amount > 0n).map((l) => ({ ...l, amount: l.amount.toString() }))));
  }

  get(): bigint {
    return this.lots().reduce((s, l) => s + l.amount, 0n);
  }

  addLot(grant: string, owner: string, amount: bigint): void {
    if (amount <= 0n) return;
    const lots = this.lots();
    const last = lots[lots.length - 1];
    if (last && last.grant === grant) last.amount += amount;
    else lots.push({ grant, owner: owner.toLowerCase(), amount });
    this.#save(lots);
  }

  add(_amount: bigint): void {
    throw new Error("LotCredit: a top-up without a known source can't be added (use addLot)");
  }

  sub(amount: bigint): void {
    const lots = this.lots();
    let left = amount;
    for (const l of lots) {
      if (left <= 0n) break;
      const take = l.amount < left ? l.amount : left;
      l.amount -= take;
      left -= take;
    }
    this.#save(lots);
  }
}
