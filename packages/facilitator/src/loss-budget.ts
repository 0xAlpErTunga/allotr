// What payments that fail on the chain may cost us, kept apart by shop: failures at one shop don't take from another.
//
//   own    each shop's own reserve. It starts with a small seed that grows back within a day, and every payment that goes through at the shop
//          adds what we keep of its fee. Only failures at this very shop take from it.
//   pot    one for all shops, for a shop whose own reserve is used up. It fills up again all the time, a day's worth in a day, and one shop
//          never gets more than half of it.
//
// What follows from it (test/loss-budget.test.ts):
//   - A failure at one shop never takes a new buyer's place at another shop that has something of its own left.
//   - In any 24 hours new buyers cost us at most twice a day's allowance (a full one and what grows back) plus what the shops earned.
//   - A shop that waits goes on by itself, with the first payment there is room for.
//
// A payment on its way counts as failed until its place is given back: `take` sets aside what one failure costs.

import { capMap } from "@allotrxyz/shared";

export type LossBudgetOptions = {
  /** What failed payments may cost a day, besides what the shops earned: half of it for the seeds, half for the pot. */
  perDayWei: bigint;
  /**
   * What a payment that went through adds to its shop's reserve. Not more than we keep of its fee: that is the gas and a quarter, at least
   * 0.001 USDC, so never less than 0.0002 USDC after the gas (0.0000001 ETH while ETH is below 2,000 USD).
   */
  earnWei?: bigint;
  /** What one failure costs until there was one. */
  failureWei?: bigint;
  /** Does this shop pay us fees? Not our own services: what goes through there adds nothing. */
  earns?: (owner: string) => boolean;
  now?: () => number; // milliseconds
};
/** What happened before a restart, by shop: payments that went through, what failed ones cost, and how much of that new buyers' did in the last 24 hours. */
export type LossHistory = { owner: string; paid: number; lostWei: bigint; latelyWei: bigint }[];
/** `back`: the payment didn't fail. `failed`: it did; the place is given back when its cost is told (`LossBudget.spend`), or with `back`. */
export type Place = { back(): void; failed(): void };

/**
 * Was the last failed one of these payments sent because of those that went through? Such a buyer has one place more than payments that went
 * through (tills.ts), so with all of them failing at once there is one failure more.
 */
export const paidBefore = (p: { paid: number; reverted: number }) => p.paid > 0 && p.reverted <= p.paid + 1;

const DAY = 86_400_000;
const EARN = 100_000_000_000n; // 0.0000001 ETH
const FAILURE = 700_000_000_000n; // 100k gas at 0.007 gwei
const SEEDS = 3n; // failures a shop's seed pays for
const MOST = 2_000n; // failures a shop can save up for
const FORGET_MS = 10 * 60_000; // a dearer price is halved this often
const MAX_SHOPS = 50_000;
const max = (a: bigint, b: bigint) => (a > b ? a : b);

type Shop = { own: bigint; at: number; taken: bigint; takenAt: number }; // taken: from the pot, fading over a day

export class LossBudget {
  #o: Required<LossBudgetOptions>;
  #shops = new Map<string, Shop>();
  #onWay = new Map<string, number>(); // places taken, by shop
  #untold = new Map<string, (() => void)[]>(); // of those, failed ones whose cost isn't known yet
  #pot: bigint;
  #potAt: number;
  #seeds: bigint; // what the seeds of all shops may still draw
  #failure: bigint; // what one costs, by the last ones
  #failureAt: number;

  constructor(o: LossBudgetOptions, history: LossHistory = []) {
    this.#o = { earnWei: EARN, failureWei: FAILURE, earns: () => true, now: Date.now, ...o };
    this.#failure = this.#o.failureWei;
    this.#failureAt = this.#o.now();
    this.#pot = this.#half();
    this.#seeds = this.#half();
    this.#potAt = this.#o.now();
    for (const h of history) {
      const s = this.#shop(h.owner);
      if (this.#o.earns(h.owner)) s.own += BigInt(h.paid) * this.#o.earnWei;
      const own = h.lostWei < s.own ? h.lostWei : s.own;
      s.own = this.#capped(s.own - own);
      const rest = h.lostWei - own; // the pot has got back what it paid longer ago
      this.#fromPot(s, rest < h.latelyWei ? rest : h.latelyWei);
    }
  }

  /** Is there room for one more payment that may fail? The ones on their way count as failed. */
  room(owner: string): boolean {
    return this.#free(owner) >= this.#failure;
  }

  /** How much of what a shop without earnings can have is there: 1 = all of it (or more), 0 = nothing. */
  left(owner: string): number {
    const all = this.#seed() + this.#half() / 2n;
    return Math.max(0, Math.min(1, Number((this.#free(owner) * 1_000n) / all) / 1_000));
  }

  /** Sets aside what one failure costs; null when there's no room. */
  take(owner: string): Place | null {
    if (!this.room(owner)) return null;
    this.#shop(owner);
    this.#onWay.set(owner, (this.#onWay.get(owner) ?? 0) + 1);
    let open = true;
    const back = () => {
      if (!open) return;
      open = false;
      const others = (this.#untold.get(owner) ?? []).filter((x) => x !== back);
      if (others.length) this.#untold.set(owner, others);
      else this.#untold.delete(owner);
      const n = this.#onWay.get(owner)! - 1;
      if (n > 0) this.#onWay.set(owner, n);
      else this.#onWay.delete(owner);
    };
    return { back, failed: () => void (open && this.#untold.set(owner, [...(this.#untold.get(owner) ?? []), back])) };
  }

  /**
   * A payment at this shop failed on the chain at this cost. `known`: its buyer had a payment that went through (`paidBefore`). Those
   * brought us their fees, so it takes from what the shop earned, never from its seed or the pot: these are there for new buyers.
   */
  spend(owner: string, wei: bigint, known = false) {
    const s = this.#shop(owner);
    if (known) {
      const earned = max(0n, s.own - this.#seed());
      s.own -= wei < earned ? wei : earned;
      return;
    }
    // Dearer than thought: at once. Cheaper: slowly, one cheap one says little.
    if (wei >= this.#failure) this.#failureAt = this.#o.now();
    this.#failure = wei > this.#failure ? wei : this.#failure - (this.#failure - wei) / 8n;
    const own = wei < s.own ? wei : s.own;
    s.own -= own;
    this.#fromPot(s, wei - own);
    this.#untold.get(owner)?.[0]!();
  }

  /** A payment at this shop went through, and we earn a fee on it. */
  earn(owner: string) {
    if (!this.#o.earns(owner)) return;
    const s = this.#shop(owner);
    s.own = this.#capped(s.own + this.#o.earnWei);
  }

  status(owner?: string) {
    this.#fill();
    const failures = (wei: bigint) => Number(wei / this.#failure);
    return { failureWei: this.#failure.toString(), pot: failures(this.#pot), seeds: failures(this.#seeds), ...(owner !== undefined && { own: failures(this.#seen(owner).own) }) };
  }

  #half = () => this.#o.perDayWei / 2n;
  #seed = () => this.#failure * SEEDS;
  #capped = (wei: bigint) => (wei > this.#failure * MOST ? this.#failure * MOST : wei);

  #fill() {
    const t = this.#o.now();
    // A price from when gas was dear must not keep everybody out for good: without new failures nothing would ever correct it.
    for (; t - this.#failureAt >= FORGET_MS && this.#failure > this.#o.failureWei; this.#failureAt += FORGET_MS) this.#failure = max(this.#failure / 2n, this.#o.failureWei);
    const grown = (this.#half() * BigInt(Math.max(0, t - this.#potAt))) / BigInt(DAY);
    if (!grown) return; // too little time for a whole wei: counted from the same moment next time
    this.#potAt = t;
    const full = (wei: bigint) => (wei + grown > this.#half() ? this.#half() : wei + grown);
    this.#pot = full(this.#pot);
    this.#seeds = full(this.#seeds);
  }

  /** A shop nothing was sent for yet has its seed only on paper: just asking (/verify costs nothing) must not use up what there is for all new shops. */
  #seen(owner: string): Shop {
    if (this.#shops.has(owner)) return this.#shop(owner);
    this.#fill();
    const t = this.#o.now();
    return { own: this.#seed() < this.#seeds ? this.#seed() : this.#seeds, at: t, taken: 0n, takenAt: t };
  }

  #shop(owner: string): Shop {
    this.#fill();
    const t = this.#o.now();
    let s = this.#shops.get(owner);
    if (!s) {
      s = { own: this.#draw(this.#seed()), at: t, taken: 0n, takenAt: t };
      capMap(this.#shops, MAX_SHOPS);
    } else if (s.own < this.#seed()) {
      const grown = (this.#seed() * BigInt(Math.max(0, t - s.at))) / BigInt(DAY);
      if (grown) {
        const lacks = this.#seed() - s.own;
        s.own += this.#draw(grown < lacks ? grown : lacks);
        s.at = t;
      }
    } else s.at = t;
    this.#shops.delete(owner); // re-inserted at the end: capMap drops whoever hasn't been seen for longest
    this.#shops.set(owner, s);
    return s;
  }

  #draw(wei: bigint): bigint {
    const got = wei < this.#seeds ? wei : this.#seeds;
    this.#seeds -= got;
    return got;
  }

  /** What the shop could lose now: its own and its part of the pot, less what may be lost by payments on their way (at other shops: what those need of the pot). */
  #free(owner: string): bigint {
    const s = this.#seen(owner);
    this.#fade(s);
    let pot = this.#pot;
    for (const [other, n] of this.#onWay) if (other !== owner) pot -= max(0n, BigInt(n) * this.#failure - (this.#shops.get(other)?.own ?? 0n));
    const left = this.#half() / 2n - s.taken;
    return s.own + max(0n, left < pot ? left : pot) - BigInt(this.#onWay.get(owner) ?? 0) * this.#failure;
  }

  #fade(s: Shop) {
    const t = this.#o.now();
    const gone = ((this.#half() / 2n) * BigInt(Math.max(0, t - s.takenAt))) / BigInt(DAY);
    if (!gone) return;
    s.taken = s.taken > gone ? s.taken - gone : 0n;
    s.takenAt = t;
  }

  #fromPot(s: Shop, wei: bigint) {
    this.#fade(s);
    this.#pot = max(0n, this.#pot - wei);
    s.taken += wei;
  }
}
