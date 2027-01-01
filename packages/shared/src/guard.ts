// The stop switch all services on the machine share: a small file next to the databases (GUARD_FILE, /data/guard.json). The security
// engine in the MCP service writes it (apps/mcp/src/guard.ts), and `npm run guard` does from a shell, also while MCP is down. Every service
// looks at it by itself, so a stop works even when the one that set it has died.
//
// The file itself, how it is written and read: selflatch/latch. Here are Allotr's areas and what its services answer.
//
// A stop closes one area, never the ways out: stopping a grant, taking money back, the panel and the reconciliation go on whatever is in here.
//
//   funding    new grants, top-ups, deposits at Circle, subscription charges: no new money comes in
//   purchases  payments our agents make
//   payments   /verify and /settle at the facilitator (sellers' own servers)
//   selling    paid calls to sellers without code
//   accounts   new accounts
//
// A file that can't be read right after a start counts as everything stopped.

import { changeLatch, latchReader, readLatch, type LatchReader, type LatchState, type Stop } from "selflatch/latch";
import { ApiError } from "./api-errors.ts";

export const GUARD_AREAS = ["funding", "purchases", "payments", "selling", "accounts"] as const;
export type GuardArea = (typeof GUARD_AREAS)[number];
export const isGuardArea = (v: unknown): v is GuardArea => GUARD_AREAS.includes(v as GuardArea);

/** `by`: "engine", "shell" or "admin <account>". `why`: for the admins; it never leaves the machine. */
export type GuardStop = Stop;
export type GuardState = LatchState<GuardArea>;

/** Reads the file now. Missing = nothing stopped; unreadable throws. */
export const readGuard = (path: string): GuardState => readLatch(path, GUARD_AREAS);
export const changeGuard = (path: string, change: (s: GuardState) => GuardState): GuardState => changeLatch(path, GUARD_AREAS, change);

export type GuardReader = LatchReader<GuardArea> & {
  /** Refuses with `paused` while the area is stopped. */
  assertOpen(area: GuardArea): void;
};

/** What the services ask, before each payment too. */
export function guardReader(path: string | undefined, o: Parameters<typeof latchReader>[2] = {}): GuardReader {
  const latch = latchReader(path, GUARD_AREAS, o);
  return {
    ...latch,
    assertOpen(area) {
      if (latch.stopped(area)) throw new ApiError("paused", {}, 503);
    },
  };
}
