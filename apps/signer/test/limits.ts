// The tests' own numbers, in the place of src/limits.ts (local.ts puts them there).

import type { Limits } from "../src/book.ts";

export const DEFAULT_LIMITS: Limits = { allHour: 300e6, allDay: 1000e6, newHour: 100e6, newDay: 400e6, agentShare: 40, freshShare: 60 };
export const RULES = { known: { agents: 2, after: 2 * 86_400, least: 50 }, small: { below: 2e6, percent: 15 }, fees: { agent: 3e6, percent: 10 }, deposits: { agent: 4e6 }, agents: { told: 20, most: 30 } };

/** The signer's own eye on the chain (eye.ts). Seconds, and requests to the node in one look, as in selflatch's WatchLimits. */
export const WATCH = {
  every: 60,
  gap: 1e9, // the list has no gaps: only a new eye has to get to know things first
  quiet: 4_000, // more than the longest signature is good for (asks.ts)
  ask: 300,
  late: 1_200,
  requests: 20, full: 12, skipped: 50, numbers: 5,
  chunk: 10_000, // blocks in one search
  silent: 600, // no word from the server
  longest: 600, // one look
};
