// The tests' own numbers, in the place of src/limits.ts (local.ts puts them there).

import type { Limits } from "../src/book.ts";

export const DEFAULT_LIMITS: Limits = { allHour: 300e6, allDay: 1000e6, newHour: 100e6, newDay: 400e6, agentShare: 40, freshShare: 60 };
export const RULES = { known: { agents: 2, after: 2 * 86_400, least: 50 }, small: { below: 2e6, percent: 15 }, fees: { agent: 3e6, percent: 10 } };
