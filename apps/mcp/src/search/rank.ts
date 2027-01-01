// From "these listings fit the question" to the few an agent is shown.
//
// The fit comes first, but only as far as it tells something. 3,153 answers to 110 questions were graded blind (2026-12-31): the chance
// that a listing is useful grows with its fit only up to a point and then stays at nine in ten. So a text written to match a question word
// for word gains nothing over an honest one that fits well (`chance`). Between listings that are about equally likely to be useful, this
// decides:
//   standing   independent buyers (evidence.ts)
//   owner      the question names a site and this is that site, not someone selling it on; only for a site with a record
//   experience Allotr's own buyers mostly got nothing usable there
//   price      one that asks far more than the others for the same thing loses a little
// Then a seller gets one place only and copies of a listing share one, which goes to the one listed longest. Sellers without a record
// (`known`) aren't shut out, but while known ones fit as well they can't come first and get NEW_PLACES at most: a crowd of made-up sellers
// can't fill the list. One of them comes first when it fits clearly better than every known one, another search engine puts it near the top
// too, and it has been listed for a while. Tried with 590 questions: before, a known seller that fits worse was put in front, and the first
// result was useful for 60 of 100 questions; now it is for 63.
//
// Tried on the real catalog with 110 made-up listings that repeat each question word for word: 99% came first when the fit alone decided; with
// these rules few do. A seller with real buyers can still be a bad one: what helps then is the wait for new listings (index.ts), our own look
// at the address (check.ts), and what buyers got (Experience).

import { hostOf, type Listing, type Match } from "./engine.ts";
import { known, MUCH, standing, type Support } from "./evidence.ts";
import { LIMITS } from "./limits.ts";
import { plainWords, stem } from "./text.ts";
import { onSharedHosting, sellerKey } from "../market.ts";

export const BONUS = { standing: 0.1, owner: 0.2, price: 0.08, letDown: 0.3 };
const SECOND = 0.1;
const { newPlaces: NEW_PLACES, asWell: AS_WELL, nearly: NEARLY, sure: SURE, first: FIRST, clearly: CLEARLY, confirmed: CONFIRMED } = LIMITS.rank;
const COPY = 0.985;
const COMPARED = 80; // the best ones, each with each other
const TELLING = 0.45;
/** Below this chance a listing isn't shown, and when nothing is above FAIR the agent is told that nothing fits well. */
export const LEAST = 0.08;
export const FAIR = 0.4;

/** The chance that a listing with this fit is useful, from the graded answers. */
export const chance = (fit: number): number => 1 / (1 + Math.exp((0.52 - fit) / 0.08));

/** Accounts that paid, and how many of them got nothing usable: no delivery, an empty answer or only an error. */
export interface Experience {
  accounts: number;
  bad: number;
}
const ENOUGH = LIMITS.experience.accounts; // before their experience says anything
const letDown = (e: Experience | undefined) => !!e && e.accounts >= ENOUGH && e.bad * 3 >= e.accounts * 2;

export interface Ranked {
  id: number;
  score: number;
  chance: number;
  standing: number;
  owner: boolean;
  known: boolean;
}

export interface Facts {
  listing: (id: number) => Pick<Listing, "url" | "payTo" | "amount" | "calls">;
  /** Support of the listing's payout wallet, already limited to this site's share of it. */
  support: (id: number) => Support | undefined;
  /** Is it listed with the wallet of a seller whose sales happen at another site? It gets no place in that seller's stead. */
  borrowed?: (id: number) => boolean;
  /** Since when this wallet has been listed at this site. */
  since?: (id: number) => number;
  /** Listed there only for a short while. */
  young?: (id: number) => boolean;
  /** What Allotr's own accounts got from this site (each account counts once). */
  experience?: (id: number) => Experience | undefined;
  /** How telling a term is, 0..1 (engine). */
  rarity: (term: string) => number;
  /** Likeness of two listings' texts, 0..1. */
  alike: (a: number, b: number) => number;
}

/**
 * With how many of its words does the question name this site? "exa search" names exa.ai with one, "open weather map" openweathermap.org
 * with three; "weather" names nobody.
 */
export function namesSite(question: string, host: string, rarity: (term: string) => number): number {
  if (onSharedHosting(host)) return 0; // exa.vercel.app: anyone can have that name
  const label = sellerKey(host).split(".")[0]!.replace(/-/g, "");
  if (label.length < 3) return 0;
  const words = plainWords(question).split(" ");
  for (let i = 0; i < words.length; i++) {
    let joined = "", telling = false;
    for (let j = i; j < Math.min(words.length, i + 4); j++) {
      joined += words[j]!;
      telling ||= rarity(stem(words[j]!)) >= TELLING;
      if (joined === label && (telling || (j > i && rarity(stem(joined)) >= TELLING))) return j - i + 1;
    }
  }
  return 0;
}

/** `second`: listings another search engine gave for the question, best first. Its opinion moves a listing's fit by SECOND at most. */
export function rank(question: string, found: readonly Match[], f: Facts, places: number, second: readonly number[] = []): Ranked[] {
  const place = new Map(second.map((id, i) => [id, i]));
  const all = found.map((m) => ({ id: m.id, chance: chance(m.fit + (place.has(m.id) ? SECOND / (1 + place.get(m.id)! / 5) : 0)) })).filter((m) => m.chance >= LEAST);
  const best = Math.min(SURE, all.reduce((b, m) => Math.max(b, m.chance), 0));
  const prices = all.filter((m) => m.chance >= best * AS_WELL).map((m) => f.listing(m.id).amount).sort((a, b) => a - b);
  const usual = prices.length >= 4 ? prices[prices.length >> 1]! : 0;
  let order = all
    .map((m): Ranked => {
      const l = f.listing(m.id), s = f.support(m.id), st = standing(s), e = f.experience?.(m.id), k = known(s);
      // Several plain words joined ("weather forecast by city") are a domain anyone can buy: it takes more than a small record then.
      const named = k ? namesSite(question, hostOf(l.url), f.rarity) : 0, owner = named === 1 || (named > 1 && s!.support >= MUCH);
      const dear = usual > 0 && l.amount > usual ? Math.min(1, Math.log10(l.amount / usual) / 2) : 0;
      // Everything is in proportion to the chance: a good record doesn't make a wrong answer right.
      const score = m.chance * (1 + BONUS.standing * st + (owner ? BONUS.owner : 0) - BONUS.price * dear - (letDown(e) ? BONUS.letDown : 0));
      return { id: m.id, score, chance: m.chance, standing: st, owner, known: k };
    })
    .sort((a, b) => b.score - a.score || a.id - b.id);

  // Of two copies the one listed longer stays, then the one called more: whoever copies a listing and adds a few words must not replace it.
  const heads = order.slice(0, COMPARED), copies = new Set<Ranked>();
  const age = (r: Ranked) => f.since?.(r.id) ?? 0, calls = (r: Ranked) => f.listing(r.id).calls ?? 0;
  heads.forEach((a, i) => {
    for (const b of heads.slice(i + 1)) if (f.listing(a.id).payTo !== f.listing(b.id).payTo && f.alike(a.id, b.id) >= COPY) copies.add((age(a) - age(b) || calls(b) - calls(a)) > 0 ? a : b);
  });
  order = order.filter((r) => !copies.has(r));

  // The first place is what most agents buy. It goes to a seller with a record among those that fit nearly as well, at least FIRST as strong as
  // the strongest one there; if the other engine has some of these near the top too, to one of them. So neither a bought record nor a well-chosen
  // text is enough in one engine alone.
  const confirmed = (r: Ranked) => (place.get(r.id) ?? Infinity) < CONFIRMED;
  const rivals = order.filter((r) => r.known && r.chance >= best * NEARLY);
  const strongest = rivals.reduce((b, r) => Math.max(b, r.standing), 0), strong = rivals.filter((r) => r.standing >= FIRST * strongest);
  const proven = strong.find(confirmed) ?? strong[0];
  const stranger = order.find((r) => !r.known && confirmed(r) && !f.young?.(r.id) && !f.borrowed?.(r.id) && !letDown(f.experience?.(r.id)));
  const ahead = !!stranger && Math.min(SURE, stranger.chance) * CLEARLY > ((proven ?? order.find((r) => r.known))?.chance ?? Infinity);
  const lead = ahead ? stranger : proven;
  if (lead) order.unshift(...order.splice(order.indexOf(lead), 1));

  const taken = new Set<string>(), shown: Ranked[] = [], waiting: Ranked[] = [];
  const free = (r: Ranked) => {
    const l = f.listing(r.id);
    return (f.borrowed?.(r.id) || !taken.has(l.payTo)) && !taken.has(sellerKey(hostOf(l.url))) && !shown.some((x) => f.alike(x.id, r.id) >= COPY);
  };
  const put = (r: Ranked) => {
    const l = f.listing(r.id);
    taken.add(sellerKey(hostOf(l.url)));
    if (!f.borrowed?.(r.id)) taken.add(l.payTo);
    shown.push(r);
  };
  let fresh = 0;
  const invite = (max: number) => {
    while (waiting.length && fresh < max && shown.length < places) {
      const r = waiting.shift()!;
      if (!free(r)) continue;
      fresh++;
      put(r);
    }
  };
  if (ahead) {
    put(stranger!);
    fresh++;
  }
  for (const r of order) {
    if (shown.length >= places) break;
    if (!r.known) {
      waiting.push(r);
      if (shown.length) invite(Math.min(NEW_PLACES, shown.length)); // one after the first known seller, one more after the second
      continue;
    }
    if (r.chance < best * AS_WELL && waiting.length) break; // the known ones left fit worse than the new ones waiting
    if (free(r)) put(r);
    invite(Math.min(NEW_PLACES, shown.length));
  }
  invite(Infinity);
  return shown;
}
