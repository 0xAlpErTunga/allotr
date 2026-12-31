// Simple fixed-window rate limiter (single process, in memory). Per IP and per key in the hosted facilitator.
// Resets on restart; single-machine assumption.

import { capMap, MAX_LIMITER_KEYS } from "@allotrxyz/shared";

export class RateLimiter {
  #hits = new Map<string, { start: number; count: number }>();
  #limit: number;
  #windowMs: number;
  #now: () => number;
  #lastSweep = 0;

  constructor(limit: number, windowMs: number, now: () => number = Date.now) {
    this.#limit = limit;
    this.#windowMs = windowMs;
    this.#now = now;
  }

  /** Count one request for this key; if over the limit, the remaining wait (s), otherwise 0. */
  hit(key: string): number {
    const t = this.#now();
    if (t - this.#lastSweep > this.#windowMs) this.#sweep(t);
    const e = this.#hits.get(key);
    if (!e || t - e.start >= this.#windowMs) {
      this.#hits.delete(key); // re-inserted at the end: insertion order stays oldest-first for capMap
      this.#hits.set(key, { start: t, count: 1 });
      capMap(this.#hits, MAX_LIMITER_KEYS);
      return 0;
    }
    e.count++;
    return e.count > this.#limit ? Math.ceil((e.start + this.#windowMs - t) / 1000) : 0;
  }

  /** The wait (s) if this key is already over the limit, without counting a request; otherwise 0. */
  blocked(key: string): number {
    const t = this.#now();
    const e = this.#hits.get(key);
    return e && t - e.start < this.#windowMs && e.count > this.#limit ? Math.ceil((e.start + this.#windowMs - t) / 1000) : 0;
  }

  #sweep(t: number) {
    this.#lastSweep = t;
    for (const [k, e] of this.#hits) if (t - e.start >= this.#windowMs) this.#hits.delete(k);
  }
}

/**
 * A per-second limit for all callers together: a caller's first requests of a minute have places of their
 * own (as many again), so whoever only asks now and then still gets through while others ask without end.
 */
export class SharedLimiter {
  #own: RateLimiter;
  #first: RateLimiter;
  #rest: RateLimiter;

  constructor(perSecond: number, now?: () => number, firstPerMinute = 6) {
    this.#own = new RateLimiter(firstPerMinute, 60_000, now);
    this.#first = new RateLimiter(perSecond, 1_000, now);
    this.#rest = new RateLimiter(perSecond, 1_000, now);
  }

  /** 0 when there's room for this request, otherwise the remaining wait (s). */
  hit(key: string): number {
    return this.#own.hit(key) ? this.#rest.hit("all") : this.#first.hit("all") && this.#rest.hit("all");
  }
}

const OFTEN = 3; // requests of one payer at one shop a minute that count as "now and then"
/**
 * One key's requests of one kind, a second and a minute, in parts. A fifth is there only for payers that ask now and then, the rest for
 * everybody; the shop's regular buyers (`Regulars`) have another fifth on top, so that no shop gets less than its limit. (Payments that
 * can't go through never get here: app.ts.)
 */
export class KeyLimit {
  #often: RateLimiter;
  #minute: Lanes;
  #paces: Record<"regular" | "few" | "all", Pace>;

  constructor(perSecond: number, perMinute: number, maxWaitMs: number, now?: () => number) {
    this.#often = new RateLimiter(OFTEN, 60_000, now);
    this.#minute = new Lanes(perMinute, 60_000, now);
    const second = new Lanes(perSecond, 1_000, now);
    const pace = (kind: Kind) => new Pace({ hit: (key) => second.hit(key, kind) }, maxWaitMs);
    this.#paces = { regular: pace("regular"), few: pace("few"), all: pace("all") };
  }

  /**
   * 0 when it's this request's turn (it may have waited for it), otherwise the remaining wait (s): refused. `unused`: given for a regular
   * buyer; called when the request didn't take one of the regular buyers' places after all. `payer` undefined: whoever it says it is wasn't
   * checked, so it goes with everybody.
   */
  async turn(key: string, payer: string | undefined, unused?: () => void): Promise<number> {
    const often = payer === undefined || this.#often.hit(`${key}:${payer.toLowerCase()}`) > 0;
    const kind = unused ? "regular" : often ? "all" : "few";
    let own = false;
    try {
      const wait = await this.#paces[kind].turn(key);
      if (wait) return wait;
      own = kind === "regular" && this.#minute.own(key, kind);
      return own ? 0 : this.#minute.hit(key, kind === "regular" ? "all" : kind);
    } finally {
      if (!own) unused?.();
    }
  }
}
type Kind = "regular" | "few" | "all";
class Lanes {
  #own?: Record<"regular" | "few", RateLimiter>; // none when the limit is too small to have a fifth
  #all: RateLimiter;
  constructor(limit: number, windowMs: number, now?: () => number) {
    const part = Math.floor(limit / 5);
    if (part) this.#own = { regular: new RateLimiter(part, windowMs, now), few: new RateLimiter(part, windowMs, now) };
    this.#all = new RateLimiter(limit - part, windowMs, now);
  }
  /** Is there room in the part of its own? */
  own(key: string, kind: "regular" | "few"): boolean {
    return this.#own !== undefined && !this.#own[kind].hit(key);
  }
  /** Its own part first, then what everybody has. */
  hit(key: string, kind: Kind): number {
    return kind !== "all" && this.own(key, kind) ? 0 : this.#all.hit(key);
  }
}

/**
 * A shop's regular buyers: those whose payments to it went through. Each such payment is worth some requests in the part of the shop's limit that
 * is theirs, and each request that takes a place there uses one up. So whoever really buys never runs out. In memory; what the ledger knows is where a buyer starts.
 */
export class Regulars {
  #left = new Map<string, { n: number }>();
  #paid: (shop: string, payer: string, most: number) => number;
  constructor(paid: (shop: string, payer: string, most: number) => number) {
    this.#paid = paid;
  }
  #of(shop: string, payer: string) {
    const key = `${shop}:${payer}`;
    let e = this.#left.get(key);
    if (!e) {
      e = { n: Math.min(MOST_LEFT, WORTH * this.#paid(shop, payer, Math.ceil(MOST_LEFT / WORTH))) };
      this.#left.set(key, e);
      capMap(this.#left, MAX_LIMITER_KEYS);
    }
    return e;
  }
  /** May this request go where the regular buyers go? Uses one up; the function gives it back. Undefined: no. */
  take(shop: string, payer: string): (() => void) | undefined {
    const e = this.#of(shop, payer);
    if (e.n < 1) return undefined;
    e.n--;
    return () => void (e.n = Math.min(MOST_LEFT, e.n + 1));
  }
  /** A payment went through (once for each payment). */
  paid(shop: string, payer: string) {
    const e = this.#of(shop, payer);
    e.n = Math.min(MOST_LEFT, e.n + WORTH);
  }
}
const WORTH = 3; // a purchase asks twice (/verify, /settle), so each one leaves a buyer with one more
const MOST_LEFT = 30;

/**
 * A per-second limit that makes requests wait for their turn instead of refusing them, up to `maxWaitMs` and `maxWaiting` per key:
 * an agent that buys a hundred things from one shop at once is a customer. Past either, the answer is a refusal with the wait (s).
 */
export class Pace {
  #limiter: Pick<RateLimiter, "hit">;
  #waiting = new Map<string, number>();
  #maxWaitMs: number;
  #maxWaiting: number;

  constructor(limiter: Pick<RateLimiter, "hit">, maxWaitMs: number, maxWaiting = 150) {
    this.#limiter = limiter;
    this.#maxWaitMs = maxWaitMs;
    this.#maxWaiting = maxWaiting;
  }

  /** 0 when it's this request's turn, otherwise the remaining wait (s): refused. */
  async turn(key: string): Promise<number> {
    let wait = this.#limiter.hit(key);
    if (!wait || !this.#maxWaitMs || (this.#waiting.get(key) ?? 0) >= this.#maxWaiting) return wait;
    this.#waiting.set(key, (this.#waiting.get(key) ?? 0) + 1);
    try {
      const deadline = Date.now() + this.#maxWaitMs;
      while (wait && Date.now() + wait * 1000 <= deadline) {
        await new Promise((r) => setTimeout(r, wait * 1000));
        wait = this.#limiter.hit(key);
      }
      return wait;
    } finally {
      const n = this.#waiting.get(key)! - 1;
      if (n) this.#waiting.set(key, n);
      else this.#waiting.delete(key);
    }
  }
}

export type FacilitatorLimits = {
  /** Client IP (from the header the proxy adds when behind it; a fixed "local" on a direct connection). */
  clientIp: (req: Request) => string;
  perIpPerMinute?: number; // /verify, /supported, /pricing (default 120)
  keylessVerifyPerSecond?: number; // /verify without a key, all callers together (default 10; as many again for callers who ask rarely)
  badAuthPerIpPerMinute?: number; // /settle attempts with an invalid key (default 30)
  worthlessPerSecond?: number; // keyed /verify of payments that can't go through, over a key's per-second limit: all keys together (default 50; as many again for keys that need it rarely)
  settlePerKeyPerSecond?: number; // (default 10)
  settlePerKeyPerMinute?: number; // (default 300)
  settleMaxWaitMs?: number; // over the per-second limit a keyed request waits this long for its turn before a 429 (default 0: at once)
  discoveryPerIpPerMinute?: number; // GET /discovery/* (default 120)
  discoveryPerSecond?: number; // GET /discovery/*, all callers together (default 10; as many again for callers who ask rarely)
  now?: () => number;
};
