// Looks through an answer that was sold for the words of what can't be sold here (the list for listings, and the other bans of the Seller Terms). An admin approves
// a service once; what its API answers afterwards can change. A hit stops nothing, because a news API may well mention poker: it
// tells the admins where to look. Only the endpoint, the word from our own list and the time are kept, never the answer.
// About 9 ms for the largest answer (1 MB); it runs after the answer is on its way.

import { readFileSync } from "node:fs";
import { unlistableWord } from "@allotrxyz/shared";

// Pictures and the like as base64: any short word turns up in them by chance. Tried only where a run starts, or many runs of just
// under 200 characters would take a third of a second.
const ENCODED = /(?<![A-Za-z0-9+/_=-])[A-Za-z0-9+/_=-]{200,}/g;

/**
 * Our own list of words. We use one but keep it out of this repository: a seller with bad intentions could otherwise read here which words to
 * avoid, and get around the check. `urgent` is looked for first, and the admins get an email about it within seconds (sell.ts in the panel
 * service); `other` are the remaining bans of the Seller Terms, only looked for in answers and not in listings, because a fraud check or a
 * news API may name them. Each entry is a regular expression for whole words, in lowercase and without accents.
 */
export type WordList = { urgent: string[]; other: string[] };

const whole = (list: string[]) => (list.length ? new RegExp(`\\b(?:${list.join("|")})\\b`) : undefined);
let urgentWords: RegExp | undefined, onlyUrgent: RegExp | undefined, otherWords: RegExp | undefined;

export function useWords(list: WordList): void {
  urgentWords = whole(list.urgent);
  onlyUrgent = list.urgent.length ? new RegExp(`^(?:${list.urgent.join("|")})$`) : undefined;
  otherWords = whole(list.other);
}

/** SELL_WORDS_FILE: a JSON file { "urgent": [...], "other": [...] }. Without it only the words of the listing rule are looked for. */
export function wordsFromFile(file: string | undefined, read: (path: string) => string = (path) => readFileSync(path, "utf8")): WordList {
  if (!file) return { urgent: [], other: [] };
  const v = JSON.parse(read(file)) as Partial<WordList> | null;
  const ok = (l: unknown): l is string[] => Array.isArray(l) && l.every((w) => typeof w === "string" && w !== "");
  if (!ok(v?.urgent) || !ok(v?.other)) throw new Error('SELL_WORDS_FILE must hold { "urgent": [...], "other": [...] }');
  return { urgent: v.urgent, other: v.other };
}

/** Is this found word an urgent one? */
export const isUrgent = (word: string): boolean => onlyUrgent?.test(word) ?? false;
// Turkish letters; U+0307 is what a lowercase İ leaves behind
const PLAIN: Record<string, string> = { ç: "c", ğ: "g", ı: "i", ö: "o", ş: "s", ü: "u" };

export function wordIn(body: Uint8Array): string | undefined {
  const text = new TextDecoder().decode(body).replace(ENCODED, " ");
  const plain = text.toLowerCase().replace(/[çğıöşü\u0307]/g, (c) => PLAIN[c] ?? "").replace(/[-_/.]+/g, " ").replace(/\s+/g, " ");
  return urgentWords?.exec(plain)?.[0] ?? unlistableWord({ description: text }) ?? otherWords?.exec(plain)?.[0];
}

export type Flags = Record<string, { path: string; word: string; at: number }[]>; // by API id
const WORDS_KEPT = 10; // per endpoint

/** What was found since this service started: each endpoint's words with the last time. Sent again with every report. */
export class FlagLog {
  readonly #found = new Map<string, Map<string, { path: string; word: string; at: number }>>();
  add(api: string, path: string, word: string, at: number) {
    let mine = this.#found.get(api);
    if (!mine) this.#found.set(api, (mine = new Map()));
    const key = `${path} ${word}`;
    if (!mine.has(key) && !isUrgent(word) && [...mine.values()].filter((f) => f.path === path).length >= WORDS_KEPT) return;
    mine.set(key, { path, word, at });
  }
  all(): Flags {
    return Object.fromEntries([...this.#found].map(([api, m]) => [api, [...m.values()]]));
  }
}
