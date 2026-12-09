// Bounds for in-memory maps keyed by outside input (client IPs, keys): a sweep of expired entries alone doesn't stop growth
// while every entry is still inside its window (many distinct IPs within an hour-long window).

/** Default cap for per-client rate-limit maps (~ a few MB). */
export const MAX_LIMITER_KEYS = 50_000;

/**
 * Drops the oldest entries (Map insertion order) until at most `max` remain. A dropped key starts a fresh window: under a
 * flood of distinct keys that's the price of not running out of memory.
 */
export function capMap<K, V>(map: Map<K, V>, max: number, keep?: (key: K) => boolean): void {
  if (map.size <= max) return;
  for (const k of map.keys()) {
    if (keep?.(k)) continue; // e.g. a global counter: dropping it would reset a limit for everyone
    map.delete(k);
    if (map.size <= max) return;
  }
}
