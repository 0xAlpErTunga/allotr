// How much the signer lets out, and from when on it knows an address. Kept apart from the rules (book.ts) because whoever knows these numbers
// knows how far to go.
// These are examples: the hosted service runs with its own. Choose yours, here or (the first ones) on the signer's page.

import type { Limits } from "./book.ts";

/** In the beginning; the owner changes them on the signer's page. µUSDC, but for the two shares (percent). */
export const DEFAULT_LIMITS: Limits = { allHour: 100_000_000, allDay: 300_000_000, newHour: 20_000_000, newDay: 60_000_000, agentShare: 25, freshShare: 40 };

export const RULES = {
  /** An address is known once so many agents have paid it at least `least` (µUSDC), the first of them at least `after` seconds ago. The agents themselves must be that old too. */
  known: { agents: 4, after: 5 * 86_400, least: 5_000 },
  /** An agent that pays no more than `below` a day (µUSDC) also gets the last `percent` of a pool. */
  small: { below: 500_000, percent: 15 },
  /** Fees to our own addresses in a day: one agent (µUSDC), and all of them in percent of allDay. */
  fees: { agent: 2_000_000, percent: 20 },
};
