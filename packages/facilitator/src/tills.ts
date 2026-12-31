// Tills: many small sender wallets, each with at most ONE payment on its way.
//
// A buyer can make a signed payment fail between our last look and the block (move the money, cancel the authorization). Sent the
// ordinary way, that transaction reverts and we have paid its gas. Sent with conditions (Base: base_sendRawTransactionValidity) it is
// never included and costs nothing, but the wallet that sent it can't use that nonce for anything else until the last block the
// conditions allow: whatever waits behind it waits too. So nothing waits behind anything:
//
//   - One payment per wallet at a time. A failing one holds up one wallet for about a second, never another payment.
//   - A payment isn't bound to a wallet: it takes the next free one.
//   - How many payments of one BUYER may be on their way grows with the ones that went through (10, then 20, 40 …), and falls to one
//     for a while after a payment it made fail. More than that isn't refused, it waits its turn.
//   - Only while free wallets are SCARCE (fewer than half): buyers we don't know yet get one place, and one shop (`owner`) at most an
//     eighth of the wallets. With wallets to spare a shop isn't limited.
//   - No wallet free for a while: the payment may go the ordinary way, as long as today's loss limit has room (`mayLose`).
//
// Where the chain has no such conditions (`TillChain.plain`) the wallets send the ordinary way. A failing payment then costs us its gas, but
// it is mined like any other, so it still holds up nobody but its own wallet. What it may cost is kept small by who gets to go:
//
//   - A buyer without a payment that went through has one place, and all of them together at most half of the wallets. Every payment
//     that goes through gives one more place, every one that fails takes one away (`history`: also those from before a restart).
//   - A buyer whose payment failed is refused for a while, longer every time.
//   - Buyers without such a payment need room in their shop's loss budget (loss-budget.ts): what fails at one shop isn't missing
//     at another. The others go on: the fee of a payment that went through is worth more than the gas of one that didn't.
//   - Where payments fail, those of new buyers are held for a random moment and looked at all the while (`#hold`).
//
// The chain is behind `TillChain` (viem-tills.ts); this file decides who goes when, and what an outcome means.

import { randomInt } from "node:crypto";
import type { Address, Hex } from "viem";
import { capMap } from "@allotrxyz/shared";
import type { Authorization } from "./ports.ts";
import { GasShare } from "./gas-share.ts";
import { Turns } from "./turns.ts";
import type { LossBudget, Place } from "./loss-budget.ts";

export type TillFees = { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
/** All from one block. `tip`: what the node suggests, if it was asked. `payerHasCode`: the account signs like a contract now (EIP-7702), so the token refuses its plain signature. */
export type TillLook = { head: bigint; baseFee: bigint; payerNonce: number; payerHasCode: boolean; tip?: bigint };
/** `wary` (plain only): this payment may well fail (a new buyer, or a shop where payments failed lately); worth a little more gas if a failure costs less that way. */
export type TillTx = { till: number; nonce: number; asset: Address; auth: Authorization; signature: Hex; fees: TillFees; payerNonce: number; lastBlock: bigint; wary?: boolean };

/** What a node said when it refused a transaction: it is certain that it didn't take it. */
export type RefusalKind = "nonce" | "underpriced" | "gas" | "expired" | "other";
export class TillRefused extends Error {
  readonly kind: RefusalKind;
  constructor(kind: RefusalKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

export interface TillChain {
  readonly addresses: readonly Address[];
  /** Sends without conditions: what is sent is mined, and costs gas when it fails. `outcome` is never "void" then. */
  readonly plain?: boolean;
  /** Is sending with conditions possible right now (the token's storage is laid out as the conditions assume)? */
  ready(): boolean;
  /** Something doesn't add up (a payable payment wasn't included): check again in the background. */
  recheck(): void;
  /** A wallet ran out of gas: top up in the background. */
  refill(): void;
  /** How many payments the gas in all our wallets is enough for, by the last reading; null = not known. */
  paymentsLeft?(): number | null;
  look(payer: Address): Promise<TillLook>;
  /** The wallet's next nonce, from the latest block. */
  nonce(till: number): Promise<number>;
  /** Does the block builder include transactions with conditions at all? Sends one of our own from this wallet; true = mined (the nonce is used). */
  probe(till: number, nonce: number, fees: TillFees, lastBlock: bigint): Promise<boolean>;
  /** Signs, then sends with the conditions. Throws TillRefused when the node surely didn't take it; any other error = unknown. */
  send(tx: TillTx, onSigned: (hash: Hex) => void | Promise<void>): Promise<void>;
  /** Waits until the transaction is mined, or until the state at `lastBlock` proves that it never will be. Throws when neither can be read. */
  outcome(tx: TillTx, hash: Hex): Promise<"paid" | "reverted" | "void">;
}

export type TillJob = {
  payer: Address;
  owner?: string;
  asset: Address;
  auth: Authorization;
  signature: Hex;
  /** Is the payment still good (nonce unused, balance there)? Throws if not. Asked right before every send. */
  check: () => Promise<void>;
  /** Told each transaction's hash before it is sent (there can be a few, one after the other); when it throws, nothing is sent. */
  signed?: (hash: Hex) => Promise<void>;
  /** The payment went bad after it was sent (`check` threw a PaymentFault, or a TillReverted): was that the buyer's doing? Asked after the wallet is free again. */
  blame?: (fault: unknown) => Promise<boolean>;
};

/** "ordinary": nothing of this payment is on its way; it may be sent the ordinary way. */
export type TillResult = { kind: "mined"; hash: Hex } | { kind: "ordinary" };

/** Certainly nothing on its way, and not the payment's fault: the same payment can be handed in again. */
export class TillBusy extends Error {}
/** Nothing was sent, for a reason of ours (the chain couldn't be read …). */
export class TillNotSent extends Error {}
/** Sent, and what became of it couldn't be read. */
export class TillUnknown extends Error {
  readonly hash: Hex;
  constructor(hash: Hex, message: string) {
    super(message);
    this.hash = hash;
  }
}
/** The payment stopped being payable after it was sent: nothing was included. `reason`: what `check` threw. */
export class TillVoid extends Error {
  readonly reason: unknown;
  constructor(reason: unknown) {
    super(reason instanceof Error ? reason.message : String(reason));
    this.reason = reason;
  }
}

export type TillOptions = {
  chain: TillChain;
  /** May one more payment be sent the ordinary way (it costs us gas when it fails), with `pending` of them on their way already? */
  mayLose?: (pending: number) => boolean;
  /**
   * With a plain chain: how many of this buyer's payments went through and how many failed, as far back as is known, and when the last one
   * failed (ms). `outside`: how many of the failed ones had been paid by a transaction somebody else sent; `lastReverted` leaves those out.
   */
  history?: (payer: string) => { paid: number; reverted: number; outside?: number; lastReverted?: number };
  /** With a plain chain: what payments of buyers without one that went through may cost, shop by shop. Without it `mayLose` decides, for all shops together. */
  budget?: LossBudget;
  /** With a plain chain: where payments fail, a new buyer's payment is held for a random time up to this long (up to five times as long while the shop's loss budget runs low). 0 = never. */
  maxHoldMs?: number;
  /**
   * Plain, with a budget: did this buyer hold money at some moment of the last while, not only now (money-age.ts)? Asked while its payment is held.
   * null: can't be told. A buyer known not to have doesn't get the last part of a shop's budget.
   * An address: this buyer didn't, but the account its money came from did. That one can stand for it, see `#standsFor`.
   */
  hadMoney?: (payer: Address, asset: Address, amount: bigint) => Promise<boolean | null | Address>;
  /** Did this shop ever pay us fees? When little gas is left, the others get a small part of it together (gas-share.ts). */
  established?: (owner: string) => boolean;
  /** With a plain chain: a held payment's money has to be missing for this long before its buyer is refused for it. */
  sureAfterMs?: number;
  /** Blocks a payment may wait to be included, counted from the block we saw last. */
  windowBlocks?: number;
  overflowAfterMs?: number; // no wallet free for this long: the ordinary way, if allowed
  maxWaitMs?: number; // then the answer is "busy"
  strikeSeconds?: number;
  minTip?: bigint;
  log?: (line: string) => void;
  now?: () => number; // milliseconds
};

export const FIRST_PLACES = 10;
export const MAX_PLACES = 100;
const KNOWN_AFTER = 10; // payments that went through, before a buyer counts as known while wallets are scarce
const OWNER_PART = 8;
const ATTEMPTS = 3;
const REFUSALS = 4; // refusals that only need another try (nonce, fee, head) within one payment
const MAX_WAITING = 2_000;
const MAX_WAITING_PER_OWNER = 500;
const MAX_WAITING_PER_BUYER = 200;
const MAX_ORDINARY = 100; // waiting for or on the ordinary way
const OUTSIDE = 5; // checks in a row, of one buyer at one shop, that somebody used outside of us, before that shop's payments of this buyer are refused for a while
const PROBE_HOLDS_MS = 10_000;
const MAX_BUYERS = 50_000;
const BREAKER_FAILURES = 5;
const BREAKER_MS = 30_000;
const MIN_TIP = 1_000_000n; // 0.001 gwei
const MAX_BUMP = 16n;
const STRIKE_GROWS = 6; // plain: 10 minutes for a new buyer's first failed payment, an hour for the next, 6 hours …
const MAX_STRIKE_MS = 86_400_000;
const PRESSURE_MS = 10 * 60_000; // a failed payment makes its shop's new buyers wait for this long
const FIRST_HOLD_MS = 500; // after one failed payment; twice that after two …
const PRESSURE_ALL = 10; // so many at all shops together: new buyers everywhere
const HOLD_LOOK_MS = 300;
const KEPT = 0.2; // where payments fail, this part of a shop's budget isn't for new buyers whose money only just came
const MONEY_HOLDS_MS = 10 * 60_000;
const MAX_STANDS_FOR = 5;
const PUMP_EVERY_MS = 200;
const PLACE_AFTER_MS = 5_000;
const HOLD_VALID_S = 10n; // a check has to be valid for this long after the longest hold

type Verdict = "paid" | "struck" | "reverted" | "neutral";
type Till = { index: number; busy: boolean; nonce?: number; funded: boolean; fresh?: boolean; place?: Place | null };
/**
 * `paid`: payments that went through since the last failed one; on a plain chain those that went through less those that failed.
 * `outside`: how many of the failed ones weren't the buyer's doing (they cost us their gas all the same, so `paid` counts them).
 */
type Buyer = { onWay: number; paid: number; struckUntil: number; reverted: boolean; outside: number; heldUntil?: number; newMoney?: { since: number; is: boolean; from?: string } };
/** An account that sent new buyers their money. `standsFor`: the ones without an outcome yet, and since when. */
type Source = { standsFor: Map<string, number>; paid: number; failed: number; struckUntil: number };
type Waiting = { payer: string; owner: string | undefined; done: (r: Till | "ordinary" | "busy") => void };

export class Tills {
  readonly addresses: readonly Address[];
  #o: Required<Omit<TillOptions, "chain" | "budget" | "hadMoney">> & Pick<TillOptions, "chain" | "budget" | "hadMoney">;
  #tills: Till[];
  #free: Till[] = []; // least recently used first
  #buyers = new Map<string, Buyer>();
  #owners = new Map<string, number>(); // payments on their way per owner
  #waiting: Waiting[] = [];
  #failures = 0; // in a row
  #openUntil = 0; // the breaker: until then everything goes the ordinary way
  #saidLimit = -Infinity;
  #saidRefusal = new Map<string, number>();
  #ordinaryNow = 0;
  #plain: boolean;
  #pumpedAt = 0;
  #share: GasShare;
  #turns: Turns;
  #saidShare = -Infinity;
  #ticking: Promise<void> | undefined;
  #freshNow = 0; // plain: payments on their way of buyers without one that went through
  #sources = new Map<string, Source>();
  #outside = new Map<string, { n: number; struckUntil: number }>(); // checks used outside of us in a row, by buyer and shop
  #pressure = new Map<string, number[]>(); // plain: when payments failed lately, by shop ("" = everywhere)
  #head = 0n; // the newest block any node showed us: with several nodes behind one address, the next answer may be older
  #probedAt = -Infinity; // when the builder was last seen to include a transaction with conditions

  constructor(o: TillOptions) {
    this.#o = {
      mayLose: () => true, windowBlocks: 4, overflowAfterMs: 1_500, maxWaitMs: 20_000, strikeSeconds: 600, minTip: MIN_TIP, maxHoldMs: 2_000, sureAfterMs: 2_000, established: () => true,
      history: () => ({ paid: 0, reverted: 0 }), log: (l) => console.warn(l), now: Date.now, ...o,
    };
    this.#plain = o.chain.plain === true;
    this.addresses = o.chain.addresses;
    this.#turns = new Turns(() => this.#o.now());
    this.#share = new GasShare({ left: () => o.chain.paymentsLeft?.() ?? null, now: () => this.#o.now(), established: (owner) => this.#o.established(owner) });
    this.#tills = o.chain.addresses.map((_, index) => ({ index, busy: false, funded: false }));
  }

  get plain() {
    return this.#plain;
  }

  /** Which wallets can pay for a payment. An unfunded one is left out until it's topped up. */
  setFunded(funded: readonly boolean[]) {
    this.#tills.forEach((t, i) => {
      const was = t.funded;
      t.funded = funded[i] ?? false;
      if (t.funded && !was && !t.busy) this.#free.push(t);
      if (!t.funded && was && !t.busy) this.#free = this.#free.filter((x) => x !== t);
    });
    this.#pump();
  }

  status() {
    const inService = this.#inService();
    return { total: this.#tills.length, inService, free: this.#free.length, waiting: this.#waiting.length, protected: this.#usable() };
  }

  /**
   * A place on the ordinary way, asked for right before sending: the loss limit may have been used up while the payment waited there.
   * Gives it back with the returned function once the outcome is known.
   */
  ordinary(payer?: string, owner?: string): () => void {
    if (this.#plain && payer !== undefined) {
      this.#buyer(payer);
      const no = this.#refused(payer.toLowerCase(), owner);
      if (no) throw new TillBusy(no);
    }
    const place = this.#place(payer, owner);
    if (place === null || (!place && !this.#mayLoseOn(payer, owner))) throw new TillBusy("no protected way to send right now; nothing was sent");
    this.#ordinaryNow++;
    if (owner !== undefined) this.#share.sent(owner);
    let open = true;
    return () => {
      if (open) this.#ordinaryNow--;
      open = false;
      place?.back(); // what it cost, if it failed, is told to the budget by whoever read the receipt
    };
  }

  /** Plain: would `pay` refuse this buyer right now, whatever wallets are free? Why. */
  refuses(payer: string, owner?: string): string | null {
    if (!this.#plain) return null;
    this.#buyer(payer);
    return this.#refused(payer.toLowerCase(), owner);
  }

  /** Plain: what became of a payment that went the ordinary way; it counts for its buyer like any other. */
  settled(payer: string, paid: boolean, blame?: TillJob["blame"], owner?: string) {
    if (!this.#plain) return;
    const b = this.#buyer(payer);
    if (paid) {
      b.paid++;
      this.#outside.delete(atShop(payer, owner));
      this.#outcome(payer, b, true);
      if (owner !== undefined) this.#o.budget?.earn(owner);
      return;
    }
    this.#strike(payer, b, true);
    this.#feel(owner);
    void this.#forgive({ payer, owner, blame });
  }

  /** Throws TillBusy, TillVoid, TillNotSent, TillUnknown, or whatever `check` threw before anything was sent. */
  async pay(job: TillJob): Promise<TillResult> {
    const known = this.#buyers.get(job.payer.toLowerCase());
    let held = false;
    // The conditions should make this impossible. If it happens anyway, the day's limit holds here too.
    if (!this.#plain && known?.reverted && this.#struck(job.payer.toLowerCase(), job.owner) && !this.#mayLose()) throw new TillBusy("this payer's last payment failed; nothing was sent, try again in a while");
    if (this.#plain) {
      this.#buyer(job.payer); // reads its history
      const no = this.#refused(job.payer.toLowerCase(), job.owner);
      if (no) throw new TillBusy(no);
      held = await this.#hold(job);
    }
    if (!this.#usable()) return this.#ordinary(job.payer, job.owner);
    const got = await this.#acquire(job.payer, job.owner);
    if (got === "busy") throw new TillBusy((this.#plain && this.#refused(job.payer.toLowerCase(), job.owner)) || "all sender wallets are busy; nothing was sent");
    if (got === "ordinary") return { kind: "ordinary" };
    let verdict: Verdict = "neutral";
    let fault: unknown;
    try {
      return await this.#send(job, got, (v) => (verdict = v));
    } catch (e) {
      if (e instanceof TillVoid && isPaymentFault(e.reason)) void this.#blame(job, e.reason);
      if (!held || !isPaymentFault(e)) throw e;
      fault = e;
    } finally {
      this.#release(got, job.payer, job.owner, verdict);
      if (this.#plain && (verdict as Verdict) === "reverted") {
        this.#feel(job.owner);
        void this.#forgive(job);
      }
    }
    if (await this.#gone(job, fault)) throw fault;
    throw new TillBusy("the payer's money couldn't be seen for a moment; nothing was sent, try again");
  }

  // ── A moment nobody can know ───────────────────────────────────────────

  /** Plain: a payment failed at this shop. */
  #feel(owner: string | undefined) {
    const t = this.#o.now();
    for (const key of owner ? [owner, ""] : [""]) {
      const all = [...(this.#pressure.get(key) ?? []), t].slice(-PRESSURE_ALL);
      this.#pressure.delete(key);
      this.#pressure.set(key, all);
    }
    capMap(this.#pressure, MAX_BUYERS, (k) => k === "");
  }

  #failedLately = (key: string) => (this.#pressure.get(key) ?? []).filter((at) => this.#o.now() - at < PRESSURE_MS).length;

  /** How long a new buyer's payment may be held at this shop right now. */
  #longest(owner: string | undefined): number {
    const here = owner ? this.#failedLately(owner) : 0;
    const wish = here ? FIRST_HOLD_MS * 2 ** (here - 1) : this.#failedLately("") >= PRESSURE_ALL ? FIRST_HOLD_MS * 2 : 0;
    // With little of the budget left a longer wait is better than being refused.
    const left = wish && owner !== undefined && this.#o.budget ? this.#o.budget.left(owner) : 1;
    const longer = left < 0.1 ? 5 : left < 0.25 ? 3 : left < 0.5 ? 1.5 : 1;
    return Math.min(wish, this.#o.maxHoldMs) * longer;
  }

  /**
   * Waits a random time, all moments equally likely, one for all payments of a buyer. The payment is looked at all the while, so money that
   * is gone is noticed before anything is sent, and costs nothing.
   */
  async #hold(job: TillJob): Promise<boolean> {
    const longest = this.#fresh(job.payer.toLowerCase()) ? this.#longest(job.owner) : 0;
    if (!longest) return false;
    // Not let through without the wait.
    if (job.auth.validBefore < BigInt(Math.floor((this.#o.now() + longest) / 1000)) + HOLD_VALID_S) throw new TillBusy("this check expires too soon for a payment that has to wait a moment; nothing was sent, sign one that is valid for longer");
    const b = this.#buyer(job.payer);
    const t = this.#o.now();
    if (b.heldUntil === undefined || b.heldUntil <= t) b.heldUntil = t + (longest * randomInt(0, 1_000_001)) / 1_000_000;
    const until = performance.now() + (b.heldUntil - t);
    this.#askMoney(job, b);
    for (;;) {
      const left = until - performance.now();
      if (left <= HOLD_LOOK_MS) return new Promise((r) => setTimeout(() => r(true), Math.max(0, left))); // it is looked at once more right before sending
      await this.#tick();
      const fault = await job.check().then(() => undefined, (e) => (isPaymentFault(e) ? e : undefined));
      if (fault && (await this.#gone(job, fault))) throw fault;
    }
  }

  /**
   * A held payment can't go through any more: for good? A node that is a few blocks behind doesn't know the money yet that a buyer got a moment
   * ago, so it is looked at for a little longer. If it stays that way, the buyer is refused for a while.
   */
  async #gone(job: TillJob, fault: unknown): Promise<boolean> {
    const wait = (fault as PaymentFault).final ? 0 : this.#o.sureAfterMs;
    for (const until = performance.now() + wait; performance.now() < until; ) {
      await this.#tick();
      if (await job.check().then(() => true, (e) => !isPaymentFault(e))) return false;
    }
    // One of its payments went through meanwhile: then that is where the money went.
    if (this.#fresh(job.payer.toLowerCase())) void this.#blame(job, fault);
    return true;
  }

  #askMoney(job: TillJob, b: Buyer) {
    if (!this.#o.hadMoney || !this.#o.budget || (b.newMoney && this.#o.now() - b.newMoney.since < MONEY_HOLDS_MS)) return;
    b.newMoney = { since: this.#o.now(), is: false };
    const { newMoney } = b;
    void this.#o.hadMoney(job.payer, job.asset, BigInt(job.auth.value)).then((had) => {
      newMoney.is = had !== true && had !== null;
      if (typeof had === "string") newMoney.from = had.toLowerCase();
    }).catch(() => {});
  }

  /** Did this buyer's money only just come, with nobody to stand for it? */
  #newMoney(payer: string): boolean {
    const m = this.#buyers.get(payer)?.newMoney;
    return !!m?.is && !(m.from !== undefined && this.#standsFor(m.from, payer));
  }

  /**
   * A wallet often gives an agent its money a moment before it buys. So an account whose money didn't only
   * just come stands for the buyer it sent some to: for one at a time, and one more for each that paid. When one of them fails, it stands for
   * nobody for a while, longer every time.
   */
  #standsFor(from: string, payer: string): boolean {
    const s = this.#source(from);
    const t = this.#o.now();
    for (const [p, at] of s.standsFor) if (t - at >= MONEY_HOLDS_MS) s.standsFor.delete(p);
    if (s.struckUntil > t) return false;
    if (!s.standsFor.has(payer) && s.standsFor.size >= Math.min(1 + s.paid, MAX_STANDS_FOR)) return false;
    s.standsFor.set(payer, t);
    return true;
  }

  #source(from: string): Source {
    const s = this.#sources.get(from) ?? { standsFor: new Map(), paid: 0, failed: 0, struckUntil: 0 };
    this.#sources.delete(from); // re-inserted at the end, as in #buyer
    capMap(this.#sources, MAX_BUYERS, (k) => this.#sources.get(k)!.struckUntil > this.#o.now());
    this.#sources.set(from, s);
    return s;
  }

  /** What became of a payment of a buyer that got its money from somebody. */
  #outcome(payer: string, b: Buyer, paid: boolean) {
    if (b.newMoney?.from === undefined) return;
    const s = this.#source(b.newMoney.from);
    const stood = s.standsFor.delete(payer.toLowerCase());
    if (paid) return void (stood && s.paid++);
    s.paid = 0;
    s.struckUntil = this.#o.now() + Math.min(this.#o.strikeSeconds * 1000 * STRIKE_GROWS ** s.failed++, MAX_STRIKE_MS);
  }

  /** All held payments are looked at in the same moment: their reads go out together (one multicall), however many wait. */
  #tick = () => (this.#ticking ??= new Promise((r) => setTimeout(() => ((this.#ticking = undefined), r()), HOLD_LOOK_MS)));

  // ── Who goes when ──────────────────────────────────────────────────────

  #inService = () => this.#tills.reduce((n, t) => n + (t.funded ? 1 : 0), 0);
  #usable = () => this.#o.chain.ready() && this.#o.now() >= this.#openUntil && this.#inService() > 0;
  #scarce = () => this.#free.length * 2 < this.#inService();
  #struck = (payer: string, owner: string | undefined) =>
    Math.max(this.#buyers.get(payer)?.struckUntil ?? 0, this.#outside.get(atShop(payer, owner))?.struckUntil ?? 0) > this.#o.now();
  /** Plain: nothing speaks for this buyer yet. */
  #fresh = (payer: string) => (this.#buyers.get(payer)?.paid ?? 0) <= 0;

  /** Plain: why this buyer doesn't get to go at all right now. */
  #refused(payer: string, owner: string | undefined): string | null {
    if (this.#struck(payer, owner)) return "this payer's last payment failed; nothing was sent, try again in a while";
    if (owner !== undefined && this.#share.over(owner)) {
      this.#sayShare(owner);
      return "the facilitator's gas is low and this shop has had its share of the last hour; nothing was sent, try again later";
    }
    if (!this.#fresh(payer)) return null;
    // Without a shop to ask for (a /verify without a key) there's nothing to refuse for: /settle decides.
    if (this.#o.budget && owner !== undefined && this.#failedLately(owner) && this.#o.budget.left(owner) < KEPT && this.#newMoney(payer)) return "payments from accounts whose money only just came are paused at this shop for a moment; nothing was sent, try again";
    if (this.#o.budget) return owner === undefined || this.#roomAt(owner) ? null : "payments from new payers are paused at this shop for a moment; nothing was sent, try again";
    return this.#mayLose(0) ? null : "payments from new payers are paused for today; nothing was sent";
  }

  #sayShare(owner: string) {
    const t = this.#o.now();
    if (t - this.#saidShare < 3_600_000) return;
    this.#saidShare = t;
    this.#o.log(`[facilitator] !!! little gas is left, and one shop (${owner}) uses much of it: it waits, the others go on. Add ETH to the settlement wallet`);
  }

  #roomAt(owner: string | undefined): boolean {
    if (this.#o.budget!.room(owner ?? "")) return true;
    const t = this.#o.now();
    if (t - this.#saidLimit >= 3_600_000) {
      this.#saidLimit = t;
      this.#o.log(`[facilitator] !!! the loss budget of a shop (${owner ?? "none"}) is used up: its new buyers wait for room, buyers with an earlier payment and all other shops go on`);
    }
    return false;
  }

  /** Plain, with a budget, for a buyer without a payment that went through: what a failure would cost is set aside. null = no room; undefined = not needed. */
  #place(payer: string | undefined, owner: string | undefined): Place | null | undefined {
    if (!this.#plain || !this.#o.budget || payer === undefined || !this.#fresh(payer.toLowerCase())) return undefined;
    return this.#o.budget.take(owner ?? "");
  }

  #buyer(payer: string): Buyer {
    const key = payer.toLowerCase();
    let b = this.#buyers.get(key);
    if (!b) {
      const h: ReturnType<Required<TillOptions>["history"]> = this.#plain ? this.#record(key) : { paid: 0, reverted: 0 };
      b = { onWay: 0, paid: h.paid - h.reverted, struckUntil: 0, reverted: false, outside: h.outside ?? 0 };
      if (h.lastReverted !== undefined) b.struckUntil = h.lastReverted + this.#strikeMs(b); // also after a restart
      capMap(this.#buyers, MAX_BUYERS, (k) => this.#buyers.get(k)!.onWay > 0 || (this.#buyers.get(k)!.heldUntil ?? 0) > this.#o.now());
    }
    this.#buyers.delete(key); // re-inserted at the end: capMap drops whoever hasn't been seen for longest
    this.#buyers.set(key, b);
    return b;
  }

  #record(payer: string): { paid: number; reverted: number; outside?: number; lastReverted?: number } {
    try {
      return this.#o.history(payer);
    } catch (e) {
      this.#o.log(`[facilitator] a payer's earlier payments couldn't be read: ${messageOf(e)}`);
      return { paid: 0, reverted: 0 };
    }
  }

  /** The payment's own limits have room; whether a wallet is free is another question. */
  #allowed(w: Pick<Waiting, "payer" | "owner">, scarce: boolean): boolean {
    const b = this.#buyers.get(w.payer);
    const paid = b?.paid ?? 0;
    const most = this.#plain ? 1 + Math.max(0, paid) : FIRST_PLACES + paid;
    const places = this.#struck(w.payer, w.owner) || (scarce && paid < KNOWN_AFTER) ? 1 : Math.min(most, MAX_PLACES);
    if ((b?.onWay ?? 0) >= places) return false;
    if (this.#plain && this.#refused(w.payer, w.owner)) return false;
    // Counting the ones on their way as failed: with little left of the day's limit, the next one waits for their outcome.
    if (this.#plain && paid <= 0 && (this.#freshNow >= Math.max(1, Math.floor(this.#inService() / 2)) || (!this.#o.budget && !this.#room(this.#ordinaryNow + this.#freshNow)))) return false;
    if (!scarce || w.owner === undefined) return true;
    return (this.#owners.get(w.owner) ?? 0) < Math.max(1, Math.floor(this.#inService() / OWNER_PART));
  }

  #pump() {
    this.#pumpedAt = this.#o.now();
    while (this.#free.length && this.#waiting.length) {
      // The shop with the fewest payments on their way goes first (on a plain chain: the one that got the least lately, see turns.ts);
      // within a shop, whoever came first. On a plain chain buyers with a payment that went through go before all others.
      const scarce = this.#scarce();
      let best = -1;
      let fewest = Infinity;
      let fresh = true;
      for (let i = 0; i < this.#waiting.length; i++) {
        const w = this.#waiting[i]!;
        const f = this.#plain && this.#fresh(w.payer);
        const n = this.#plain ? this.#turns.had(w.owner, f) : w.owner === undefined ? 0 : (this.#owners.get(w.owner) ?? 0);
        if ((f === fresh ? n < fewest : fresh) && this.#allowed(w, scarce)) {
          best = i;
          fewest = n;
          fresh = f;
          if (n === 0 && !f) break;
        }
      }
      if (best < 0) return;
      const [w] = this.#waiting.splice(best, 1);
      const place = this.#place(w!.payer, w!.owner);
      if (place === null) {
        w!.done("busy"); // `#allowed` saw room a moment ago: only a clock that jumped gets here
        continue;
      }
      const till = this.#free.shift()!;
      till.place = place;
      till.busy = true;
      till.fresh = fresh;
      if (fresh) this.#freshNow++;
      this.#turns.got(w!.owner, fresh);
      this.#buyer(w!.payer).onWay++;
      if (w!.owner !== undefined) this.#owners.set(w!.owner, (this.#owners.get(w!.owner) ?? 0) + 1);
      w!.done(till);
    }
  }

  #acquire(payerAddress: string, owner: string | undefined): Promise<Till | "ordinary" | "busy"> {
    const payer = payerAddress.toLowerCase();
    if (this.#full(payer, owner)) return Promise.resolve("busy");
    return new Promise((resolve) => {
      const started = this.#o.now();
      let timer: NodeJS.Timeout | undefined;
      const w: Waiting = { payer, owner, done: (r) => (clearTimeout(timer), resolve(r)) };
      const leave = (r: "ordinary" | "busy") => {
        this.#waiting = this.#waiting.filter((x) => x !== w);
        w.done(r);
      };
      const look = () => {
        const waited = this.#o.now() - started;
        if (waited >= this.#o.maxWaitMs || (this.#plain && this.#struck(payer, owner)) || (this.#plain && !this.#o.budget && this.#refused(payer, owner))) return leave("busy");
        // Only for want of a wallet. Whoever waits because of its own limits keeps waiting: those limits would be worth nothing.
        const lacksWallet = !this.#plain && (!this.#free.length || !this.#usable()) && this.#allowed(w, false);
        if (lacksWallet && waited >= this.#o.overflowAfterMs && !this.#struck(payer, owner) && this.#mayLose()) return leave("ordinary");
        timer = setTimeout(look, waited < this.#o.overflowAfterMs ? this.#o.overflowAfterMs - waited : 250);
        // Room in a loss budget comes back with time, and nothing else tells. (Last: it may be this one's turn, and that ends its timer.)
        if (this.#o.budget && this.#o.now() - this.#pumpedAt >= PUMP_EVERY_MS) this.#pump();
      };
      this.#waiting.push(w);
      timer = setTimeout(look, this.#o.overflowAfterMs);
      this.#pump();
    });
  }

  /** No room to wait? A full list makes room for a shop that has fewer waiting than the one that fills it. */
  #full(payer: string, owner: string | undefined): boolean {
    const per = new Map<string | undefined, number>();
    let same = 0;
    for (const w of this.#waiting) {
      per.set(w.owner, (per.get(w.owner) ?? 0) + 1);
      if (w.payer === payer) same++;
    }
    const mine = per.get(owner) ?? 0;
    if (same >= MAX_WAITING_PER_BUYER) return true;
    if (this.#plain && !this.#fresh(payer) && (mine >= MAX_WAITING_PER_OWNER || this.#waiting.length >= MAX_WAITING)) {
      // Strangers don't fill the list for a buyer with a payment that went through
      const at = this.#waiting.findLastIndex((w) => this.#fresh(w.payer) && (mine < MAX_WAITING_PER_OWNER || w.owner === owner));
      if (at >= 0) {
        this.#waiting.splice(at, 1)[0]!.done("busy");
        return false;
      }
    }
    if (owner !== undefined && mine >= MAX_WAITING_PER_OWNER) return true;
    if (this.#waiting.length < MAX_WAITING) return false;
    const [most, n] = [...per].reduce((a, b) => (b[1] > a[1] ? b : a));
    if (n <= mine + 1) return true;
    const at = this.#waiting.findLastIndex((w) => w.owner === most);
    this.#waiting.splice(at, 1)[0]!.done("busy");
    return false;
  }

  #release(till: Till, payer: string, owner: string | undefined, verdict: Verdict) {
    till.busy = false;
    if (till.fresh) this.#freshNow--;
    till.fresh = false;
    // What a failure cost is told to the budget by whoever read the receipt; if nobody does, the place is free again after a while.
    const { place } = till;
    if (place && verdict === "reverted") {
      place.failed();
      setTimeout(place.back, PLACE_AFTER_MS).unref();
    } else place?.back();
    till.place = undefined;
    if (till.funded) this.#free.push(till);
    const b = this.#buyer(payer);
    b.onWay--;
    if (verdict === "paid") {
      b.paid++;
      this.#outside.delete(atShop(payer, owner));
      this.#outcome(payer, b, true);
      if (owner !== undefined) this.#o.budget?.earn(owner);
    }
    if (verdict === "struck" || verdict === "reverted") this.#strike(payer, b, verdict === "reverted");
    if (owner !== undefined) {
      const n = (this.#owners.get(owner) ?? 1) - 1;
      if (n > 0) this.#owners.set(owner, n);
      else this.#owners.delete(owner);
    }
    this.#pump();
  }

  #strike(payer: string, b: Buyer, reverted = false) {
    this.#outcome(payer, b, false);
    if (!this.#plain) b.paid = 0;
    else if (reverted) b.paid--;
    b.struckUntil = this.#o.now() + this.#strikeMs(b);
    b.reverted = reverted;
  }

  /** Plain: longer the more of its payments failed than went through. */
  #strikeMs = (b: Buyer) => this.#longer(-b.paid - b.outside - 1);
  #longer = (step: number) => (this.#plain ? Math.min(this.#o.strikeSeconds * 1000 * STRIKE_GROWS ** Math.max(0, step), MAX_STRIKE_MS) : this.#o.strikeSeconds * 1000);

  // A check can also be used by whoever else holds it (the seller hands it to another facilitator, or sends it itself): the buyer paid,
  // and isn't punished for that.
  async #blame(job: TillJob, fault: unknown) {
    const guilty = await (job.blame?.(fault) ?? Promise.resolve(true)).catch(() => false);
    if (guilty) this.#strike(job.payer, this.#buyer(job.payer));
    else this.#usedOutside(job.payer, job.owner);
  }

  /** Plain: a payment failed on the chain, and its buyer is refused since. Somebody else had used the check: it goes on. */
  async #forgive(job: { payer: string; owner?: string | undefined; blame?: TillJob["blame"] | undefined }) {
    const guilty = await (job.blame?.(new TillReverted("the payment failed on the chain")) ?? Promise.resolve(true)).catch(() => true);
    if (guilty) return;
    const b = this.#buyer(job.payer);
    b.outside++;
    b.struckUntil = 0;
    if (b.newMoney?.from !== undefined) Object.assign(this.#source(b.newMoney.from), { struckUntil: 0, failed: 0 });
    this.#usedOutside(job.payer, job.owner);
  }

  /** When it happens again and again, this buyer waits at the shop where it happens, longer every time. Only there: a shop can do it to its buyers. */
  #usedOutside(payer: string, owner: string | undefined) {
    const key = atShop(payer, owner);
    const n = (this.#outside.get(key)?.n ?? 0) + 1;
    const struckUntil = n >= OUTSIDE ? this.#o.now() + this.#longer(n - OUTSIDE) : 0;
    this.#outside.delete(key); // re-inserted at the end, as in #buyer
    capMap(this.#outside, MAX_BUYERS, (k) => this.#outside.get(k)!.struckUntil > this.#o.now());
    this.#outside.set(key, { n, struckUntil });
  }

  // ── Without protection ─────────────────────────────────────────────────

  #ordinary(payer: string, owner: string | undefined): TillResult {
    if (this.#struck(payer.toLowerCase(), owner)) throw new TillBusy("this payer's last payment failed; nothing was sent, try again in a while");
    if (this.#ordinaryNow >= MAX_ORDINARY || !this.#mayLoseOn(payer, owner)) throw new TillBusy("no protected way to send right now; nothing was sent");
    return { kind: "ordinary" };
  }

  /** Plain: the day's limit is for buyers without a payment that went through; on the ordinary way too. */
  #mayLoseOn = (payer: string | undefined, owner: string | undefined) =>
    (this.#plain && payer !== undefined && !this.#fresh(payer.toLowerCase())) || (this.#plain && this.#o.budget ? this.#roomAt(owner) : this.#mayLose());

  /** Asked from timers too: a ledger that can't be read counts as no room, it doesn't end the process. */
  #room(pending: number): boolean {
    try {
      return this.#o.mayLose(pending);
    } catch {
      return false;
    }
  }

  #mayLose(pending = this.#ordinaryNow + this.#freshNow): boolean {
    if (this.#room(pending)) return true;
    const t = this.#o.now();
    if (t - this.#saidLimit >= 3_600_000) {
      this.#saidLimit = t;
      this.#o.log(`[facilitator] !!! today's limit for failed settlements is used up: ${this.#plain ? "buyers without an earlier payment are refused until 00:00 UTC" : "payments without a free sender wallet wait instead of going the ordinary way"}`);
    }
    return false;
  }

  /** Each kind at most once a minute: one refused payment goes the ordinary way without anybody noticing otherwise. */
  #sayRefusal(e: TillRefused) {
    const t = this.#o.now();
    if (t - (this.#saidRefusal.get(e.kind) ?? -Infinity) < 60_000) return;
    this.#saidRefusal.set(e.kind, t);
    this.#o.log(`[facilitator] a sender wallet's transaction was refused (${e.kind}): ${e.message}`);
  }

  #failed(why: string) {
    if (++this.#failures >= BREAKER_FAILURES) this.#openBreaker(why);
  }

  #openBreaker(why: string) {
    this.#failures = 0;
    this.#openUntil = this.#o.now() + BREAKER_MS;
    this.#o.log(`[facilitator] sending from the sender wallets doesn't work (${why}): ordinary sending for ${BREAKER_MS / 1000} s`);
  }

  // ── One payment, one wallet ────────────────────────────────────────────

  async #send(job: TillJob, till: Till, verdict: (v: Verdict) => void): Promise<TillResult> {
    const { chain } = this.#o;
    let tip = this.#o.minTip;
    let bump = 1n; // an earlier transaction with this nonce may still be in a node's pool: only a dearer one replaces it
    let sentBefore = false;
    let refusals = 0;
    let behind = 0n; // the node we read from is this many blocks late, by what the sending one said
    let lost: string | undefined; // the endpoint's last failure to answer
    let payerNonce: number | undefined;
    let moves = 0;
    for (let attempt = 1; attempt <= ATTEMPTS; ) {
      // The payment and the block are read together, right before sending.
      const [good, seen, own] = await Promise.allSettled([job.check(), chain.look(job.payer), Promise.resolve(till.nonce ?? chain.nonce(till.index))]);
      if (good.status === "rejected") throw sentBefore ? new TillVoid(good.reason) : good.reason;
      if (seen.status === "rejected") throw new TillNotSent(`the chain couldn't be read: ${messageOf(seen.reason)}`);
      if (own.status === "rejected") throw new TillNotSent(`the chain couldn't be read: ${messageOf(own.reason)}`);
      const look = seen.value;
      till.nonce = own.value;
      if (look.payerHasCode) {
        verdict("struck");
        throw new TillNotSent("the payer's account has become a smart account; its signature is no longer accepted");
      }
      // The buyer's own account moved while its payment was waiting: once is chance, twice counts against the buyer.
      if (payerNonce !== undefined && look.payerNonce !== payerNonce && ++moves >= 2) {
        verdict("struck");
        throw new TillBusy("the payer's account kept changing while the payment was waiting; nothing was included");
      }
      payerNonce = look.payerNonce;
      if (look.head > this.#head) this.#head = look.head;
      const priority = (look.tip !== undefined && look.tip > tip ? look.tip : tip) * bump;
      const tx: TillTx = {
        till: till.index, nonce: till.nonce!, asset: job.asset, auth: job.auth, signature: job.signature, payerNonce,
        fees: { maxPriorityFeePerGas: priority, maxFeePerGas: look.baseFee * 2n * bump + priority },
        lastBlock: this.#head + behind + BigInt(this.#o.windowBlocks),
        ...(this.#plain && (till.fresh || this.#longest(job.owner) > 0) && { wary: true }),
      };
      let hash: Hex | undefined;
      if (job.owner !== undefined) this.#share.sent(job.owner);
      try {
        await chain.send(tx, async (h) => {
          await job.signed?.(h);
          hash = h;
        });
      } catch (e) {
        if (e instanceof TillRefused) {
          this.#sayRefusal(e);
          if (e.kind === "gas") {
            // This wallet is empty; the payment is fine.
            this.#outOfGas(till);
            return this.#ordinary(job.payer, job.owner);
          }
          if (e.kind === "nonce") till.nonce = undefined;
          if (e.kind === "expired") behind += BigInt(this.#o.windowBlocks);
          if (e.kind === "underpriced" && bump < MAX_BUMP) bump *= 2n;
          if (e.kind !== "other" && ++refusals <= REFUSALS) continue;
          // Our own reads are too slow: no reason to send without conditions.
          if (e.kind === "expired") throw new TillBusy("the chain can't be read fast enough right now; nothing was sent");
          this.#failed(e.message);
          return this.#ordinary(job.payer, job.owner);
        }
        if (!hash) throw new TillNotSent(messageOf(e)); // not even signed
        // Anything else may have happened after the node took it: its outcome is looked up like any other.
        lost = messageOf(e);
      }
      sentBefore = true;
      let outcome: "paid" | "reverted" | "void";
      try {
        outcome = await chain.outcome(tx, hash!);
      } catch (e) {
        till.nonce = undefined;
        throw new TillUnknown(hash!, messageOf(e));
      }
      if (outcome !== "void") {
        till.nonce = tx.nonce + 1;
        this.#failures = 0;
        this.#probedAt = this.#o.now();
        verdict(outcome);
        return { kind: "mined", hash: hash! };
      }
      // Not included, and it never will be. If the payment is still good, the builder didn't get to it: again, with a higher tip.
      attempt++;
      tip *= 2n;
    }
    chain.recheck();
    try {
      await job.check();
    } catch (e) {
      throw new TillVoid(e);
    }
    if (lost !== undefined) {
      this.#failed(lost);
      return this.#ordinary(job.payer, job.owner);
    }
    // Payable each time we looked, and never included. Either the builder leaves out transactions with conditions, or the buyer moves
    // its money away and back. A transaction of our own tells which, and only the first one is a reason to send without conditions.
    if (await this.#included(till)) {
      verdict("struck");
      throw new TillBusy("the payment wasn't included in time; nothing was sent");
    }
    this.#openBreaker("transactions with conditions aren't included");
    return this.#ordinary(job.payer, job.owner);
  }

  async #included(till: Till): Promise<boolean> {
    if (this.#o.now() - this.#probedAt < PROBE_HOLDS_MS) return true;
    try {
      const { head, baseFee } = await this.#o.chain.look(this.addresses[till.index]!);
      const tip = this.#o.minTip * 16n;
      const mined = await this.#o.chain.probe(till.index, till.nonce!, { maxPriorityFeePerGas: tip, maxFeePerGas: baseFee * 4n + tip }, head + BigInt(this.#o.windowBlocks * 2));
      if (mined) {
        till.nonce!++;
        this.#probedAt = this.#o.now();
      }
      return mined;
    } catch {
      till.nonce = undefined;
      return false;
    }
  }

  #outOfGas(till: Till) {
    till.funded = false; // #release leaves it out
    this.#o.chain.refill();
  }
}

/** `check` said the payment itself is no longer good (not: the chain couldn't be read). */
export class PaymentFault extends Error {
  /** Can't turn out otherwise a moment later, whatever node is asked. */
  readonly final: boolean = false;
}
/** The payment was mined and failed (plain chain). */
export class TillReverted extends PaymentFault {}
const messageOf = (e: unknown) => ((e as { shortMessage?: string })?.shortMessage ?? (e as Error)?.message ?? String(e)).slice(0, 200);
const atShop = (payer: string, owner: string | undefined) => `${payer.toLowerCase()}|${owner ?? ""}`;
const isPaymentFault = (e: unknown) => e instanceof PaymentFault;
