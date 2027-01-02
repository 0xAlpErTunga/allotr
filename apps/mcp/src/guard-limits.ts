// From when on the security engine (guard.ts) and the look at outside sellers (seller-watch.ts) call something unusual, how long they wait,
// and how much they look at. Kept apart from the rules because whoever knows these numbers knows how far to go without being noticed.
// The ones here are only examples: what allotr.xyz uses isn't in this repository, like its list of words (scan.ts of the sell proxy).
// None of them allows a small theft: for what stops Allotr by itself, a single transfer we didn't sign is enough.
//
// GUARD_LIMITS_FILE: a JSON file with the ones that should be different, e.g. { "signups": { "anHour": 20 } }.

import { readFileSync } from "node:fs";

const MINUTE = 60, HOUR = 3_600, DAY = 86_400;

const BUILT_IN = {
  /** Seconds. */
  wait: {
    gap: 5 * MINUTE, // longer than this without the engine: what was signed meanwhile may not be written down (older code, a restored copy)
    quiet: 20 * MINUTE, // what happened on the chain before that is no proof: more than the 11 minutes the longest signature of an agent's is good for
    ask: 5 * MINUTE, // how long a second node is asked about something that would lock everything
    late: 20 * MINUTE, // a rule that hasn't looked for so long
  },
  /** Requests to the node in one round. */
  chain: {
    requests: 50, // catching up after a pause goes over several rounds
    full: 30, // of these with transfers in them, when somebody fills the chain with empty ones
    skipped: 200, // parts of the chain still to be read in full; the oldest beyond that are given up, and it is said
    numbers: 5, // wallets whose transaction number is asked for, in turns
  },
  /** One of our own wallets loses ETH: empty within `hours` at this pace, and a `share` of it gone, seen for at least `span` seconds. */
  gas: { hours: 6, share: 0.2, span: 900 },
  /** So many accounts that first paid somebody else at least `aged` seconds ago, all to one new address `within` so many seconds. */
  crowd: { accounts: 4, within: HOUR, aged: 3 * DAY },
  /** New accounts in an hour, and how many times the usual. */
  signups: { anHour: 50, times: 20 },
  /** An account pays at least `least` USDC in an hour, so many `times` what it did in its busiest hour of the month before. Only accounts older than `aged` seconds. */
  spending: { least: 20, times: 10, aged: 3 * DAY },
  /** Outside sellers: emails a day; findings of one site, and of all, that wait for an admin; sellers remembered; characters of a text. */
  sellers: { mails: 10, urgentMails: 5, perSite: 3, linksPerSite: 10, waiting: 2_000, known: 20_000, text: 3_000 },
  /** Regular expressions for whole words: in a text with one of them, a word of a crime is no news (a service against fraud names it). */
  harmless: ["detects?", "prevents?", "news"],
};
export type GuardLimits = typeof BUILT_IN;

const plain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The built-in ones with those of the file in their place. A name or a value that makes no sense stops the start: a limit that is silently ignored is worse. */
export function limitsFromFile(file: string | undefined, read: (path: string) => string = (path) => readFileSync(path, "utf8")): GuardLimits {
  const all = structuredClone(BUILT_IN);
  if (!file) return all;
  const bad = (what: string) => new Error(`GUARD_LIMITS_FILE: ${what} (see apps/mcp/src/guard-limits.ts)`);
  const given: unknown = JSON.parse(read(file));
  if (!plain(given)) throw bad("must hold an object");
  for (const [group, values] of Object.entries(given)) {
    if (!Object.hasOwn(all, group)) throw bad(`there is no "${group}"`);
    if (group === "harmless") {
      if (!Array.isArray(values) || !values.every((w) => typeof w === "string" && w !== "")) throw bad(`"harmless" must be a list of words`);
      all.harmless = values as string[];
      continue;
    }
    const into = all[group as "wait"] as Record<string, number>;
    if (!plain(values)) throw bad(`"${group}" must hold an object`);
    for (const [name, v] of Object.entries(values)) {
      if (!Object.hasOwn(into, name)) throw bad(`there is no "${group}.${name}"`);
      if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || (name !== "share" && name !== "hours" && !Number.isInteger(v))) throw bad(`"${group}.${name}" must be a number above 0`);
      into[name] = v;
    }
  }
  if (all.chain.full >= all.chain.requests) throw bad(`"chain.full" must be less than "chain.requests"`);
  return all;
}

export const LIMITS: GuardLimits = limitsFromFile(process.env.GUARD_LIMITS_FILE);
