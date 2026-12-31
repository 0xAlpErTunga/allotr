// Who gets the gas when little of it is left.
//
// Every payment costs us ETH and brings USDC, so the ETH has to be filled up from time to time. Once little is left, a shop that already
// used a lot in the last hour waits: in an hour one shop gets at most a twentieth of what is left (a few in any case). Shops with ordinary
// sales don't notice, and there is time to add ETH. This doesn't replace adding it.
//
// Shops that never paid us any fees get the part of one shop, all of them together.

import { capMap } from "@allotrxyz/shared";

const ENOUGH = 5_000; // payments; with more than this nobody is limited
const PART = 0.05;
const ALWAYS = 20; // an hour, as long as there is anything
const ASK_AGAIN_MS = 60_000;
const ALL_NEW = "\0new";
const SLOT_MS = 5 * 60_000;
const SLOTS = 12;
const MAX_SHOPS = 50_000;

export class GasShare {
  #left: () => number | null;
  #now: () => number;
  #established: (owner: string) => boolean;
  #known = new Map<string, number>(); // shops that paid us (Infinity), or when the others may be asked about again
  #used = new Map<string, { slot: number; n: number }[]>();

  /** `left`: how many payments the gas in our wallets is enough for; null = not known (nobody is limited). `established`: did this shop pay us fees? */
  constructor(o: { left: () => number | null; now?: () => number; established?: (owner: string) => boolean }) {
    this.#left = o.left;
    this.#established = o.established ?? (() => true);
    this.#now = o.now ?? Date.now;
  }

  /** A transaction for this shop is about to be sent. */
  sent(owner: string) {
    this.#count(owner);
    if (!this.#paidUs(owner)) this.#count(ALL_NEW);
  }

  #count(owner: string) {
    const slot = Math.floor(this.#now() / SLOT_MS);
    const all = this.#lately(owner);
    const last = all.at(-1);
    if (last?.slot === slot) last.n++;
    else all.push({ slot, n: 1 });
    this.#used.delete(owner); // re-inserted at the end: capMap drops whoever hasn't sent for longest
    capMap(this.#used, MAX_SHOPS);
    this.#used.set(owner, all);
  }

  /** Has this shop had its part of the last hour's gas? */
  over(owner: string): boolean {
    const left = this.#left();
    if (left === null || left >= ENOUGH) return false;
    const most = Math.max(ALWAYS, left * PART);
    return this.#lastHour(owner) >= most || (!this.#paidUs(owner) && this.#lastHour(ALL_NEW) >= most);
  }

  #paidUs(owner: string): boolean {
    const t = this.#now();
    const known = this.#known.get(owner);
    if (known !== undefined && known > t) return known === Infinity;
    const yes = this.#established(owner);
    this.#known.delete(owner);
    this.#known.set(owner, yes ? Infinity : t + ASK_AGAIN_MS);
    capMap(this.#known, MAX_SHOPS);
    return yes;
  }

  #lastHour = (owner: string) => this.#lately(owner).reduce((n, s) => n + s.n, 0);

  #lately(owner: string) {
    const from = Math.floor(this.#now() / SLOT_MS) - SLOTS;
    return (this.#used.get(owner) ?? []).filter((s) => s.slot > from);
  }
}
