// So that the one alarm that matters isn't lost among a thousand others. What somebody else can bring about as often as they like (with a key
// that was given up long ago, or from a service that was taken over) is said a few times in a while; the rest is counted, and said with the
// next one. A theft and what comes of it is never kept back.

import type { State } from "./state.ts";

const SPACE = "guard-hush";
type Row = { from: number; n: number };

/** undefined: not now, it was counted. Otherwise it may be said, and so many before it weren't. `most` in any `per` seconds. */
export function hush(state: State, now: number, kind: string, most = 5, per = 3_600): { missed: number } | undefined {
  const r = JSON.parse(state.get(SPACE, kind) ?? "null") as Row | null, over = !r || now - r.from >= per || now < r.from;
  const n = over ? 1 : r.n + 1, missed = over && r ? Math.max(0, r.n - most) : 0;
  state.set(SPACE, kind, JSON.stringify({ from: over ? now : r.from, n } satisfies Row));
  return n <= most ? { missed } : undefined;
}
