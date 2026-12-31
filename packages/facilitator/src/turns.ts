// Whose turn it is when more payments wait than there are wallets.
//
// What a shop got in the last minutes counts, fading with time: a shop with few sales is served at once, a busy one shares what is left with
// the others. Payments of new buyers and of buyers that paid before count apart, so a shop's regular buyers don't wait behind its new ones.

import { capMap } from "@allotrxyz/shared";

const FADE_MS = 2 * 60_000; // after this long a payment counts for about a third
const MAX_SHOPS = 50_000;

export class Turns {
  #now: () => number;
  #had = new Map<string, { n: number; at: number }>();

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** What this shop got lately; the one with less goes first. */
  had(owner: string | undefined, fresh: boolean): number {
    const h = owner === undefined ? undefined : this.#had.get(key(owner, fresh));
    return h ? h.n * Math.exp(-Math.max(0, this.#now() - h.at) / FADE_MS) : 0;
  }

  /** A payment for this shop got its wallet. */
  got(owner: string | undefined, fresh: boolean) {
    if (owner === undefined) return;
    const n = this.had(owner, fresh) + 1;
    const k = key(owner, fresh);
    this.#had.delete(k); // re-inserted at the end: capMap drops whoever hasn't been served for longest
    this.#had.set(k, { n, at: this.#now() });
    capMap(this.#had, MAX_SHOPS);
  }
}

const key = (owner: string, fresh: boolean) => `${fresh ? "new" : "known"}:${owner}`;
