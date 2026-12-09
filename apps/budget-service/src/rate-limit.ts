// Sliding-window rate limiter (one window, default 1 hour). Keys whose hits have all expired are dropped: on every access to
// that key, and in a full sweep at most every `sweepEvery` seconds, so keys made up by callers (arbitrary addresses) don't
// accumulate in memory forever.

import { capMap, MAX_LIMITER_KEYS } from "@allotrxyz/shared";

export function createRateLimiter(now: () => number, o: { window?: number; sweepEvery?: number } = {}) {
  const window = o.window ?? 3600;
  const sweepEvery = o.sweepEvery ?? 600;
  const hits = new Map<string, number[]>();
  let lastSweep = now();

  const live = (key: string, t: number): number[] => {
    const r = (hits.get(key) ?? []).filter((x) => x > t - window);
    if (r.length) hits.set(key, r);
    else hits.delete(key);
    return r;
  };
  const sweep = (t: number) => {
    if (t - lastSweep < sweepEvery) return;
    lastSweep = t;
    for (const k of [...hits.keys()]) live(k, t);
  };

  return {
    /** Whether `key` has already reached `max` hits in the window (doesn't count this call). */
    over(key: string, max: number): boolean {
      const t = now();
      sweep(t);
      return live(key, t).length >= max;
    },
    /** Counts one hit for `key`. */
    hit(key: string): void {
      const t = now();
      const r = live(key, t);
      r.push(t);
      hits.set(key, r);
      // Per-agent/owner keys are capped; the global counters ("grant:*", "revoke:*", "grant:free"…) are never dropped.
      capMap(hits, MAX_LIMITER_KEYS, (k) => !k.includes("0x"));
    },
    /** over + hit: true (and not counted) if the limit is reached, otherwise counts and returns false. */
    limited(key: string, max: number): boolean {
      if (this.over(key, max)) return true;
      this.hit(key);
      return false;
    },
    /** Number of keys held (for tests). */
    size: () => hits.size,
  };
}

export type RateLimiter = ReturnType<typeof createRateLimiter>;
