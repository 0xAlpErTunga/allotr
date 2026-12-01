// Simple fixed-window rate limiter (single process, in memory). Per IP and per key in the hosted facilitator.
// Resets on restart; single-machine assumption (docs/design/hosted-facilitator.md → "Rate limits").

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
      this.#hits.set(key, { start: t, count: 1 });
      return 0;
    }
    e.count++;
    return e.count > this.#limit ? Math.ceil((e.start + this.#windowMs - t) / 1000) : 0;
  }

  #sweep(t: number) {
    this.#lastSweep = t;
    for (const [k, e] of this.#hits) if (t - e.start >= this.#windowMs) this.#hits.delete(k);
  }
}

export type FacilitatorLimits = {
  /** Client IP (from the header the proxy adds when behind it; a fixed "local" on a direct connection). */
  clientIp: (req: Request) => string;
  perIpPerMinute?: number; // /verify, /supported, /pricing (default 120)
  badAuthPerIpPerMinute?: number; // /settle attempts with an invalid key (default 30)
  settlePerKeyPerSecond?: number; // (default 10)
  settlePerKeyPerMinute?: number; // (default 300)
  now?: () => number;
};
