// From "these listings fit the question" to the few an agent is shown.
//
// The fit comes first, but only as far as it tells something: it is turned into the chance that the listing is useful (`chanceOf`), from 7,000 and
// more answers that were graded blind, and above a certain chance more doesn't count where sellers are compared. Between listings that are about
// equally likely to be useful, this decides:
//   standing   independent buyers (evidence.ts); between two that fit almost equally well it decides alone
//   owner      the question names a site and this is that site, not someone selling it on; only for a site with a record
//   experience Allotr's own buyers mostly got nothing usable there
//   price      one that asks far more than the others for the same thing loses a little
// Then a seller gets one place only and copies of a listing share one, which goes to the one listed longest. Sellers without a record
// (`known`) aren't shut out, but while known ones fit as well they can't come first and get NEW_PLACES at most: a crowd of made-up sellers
// can't fill the list. One of them comes first when it fits clearly better than every known one, another search engine puts it near the top
// too, and it has been listed for a while.
//
// Tried on the real catalog with made-up listings that repeat each of 110 questions word for word (2027-01-02): all would come first if the fit alone
// decided; with these rules most don't.
// Nobody can tell such a seller from an honest new one by its text. What helps then is the wait for new listings (index.ts), our own look at the
// address (check.ts), what buyers got (Experience), and that a new seller gets small change only (new-sellers.ts).

import { hostOf, type Listing, type Match } from "./engine.ts";
import { known, MUCH, standing, type Support } from "./evidence.ts";
import { LIMITS } from "./limits.ts";
import { plainWords, stem } from "./text.ts";
import { onSharedHosting, sellerKey } from "../market.ts";

export const BONUS = { standing: 0.1, owner: 0.2, price: 0.08, letDown: 0.3 };
const SECOND = 0.1;
const K = LIMITS.rank;
const COMPARED = 80; // the best ones, each with each other
const TELLING = 0.45;
const RESERVED = 2;
/** Below this chance a listing isn't shown, and when nothing is above FAIR the agent is told that nothing fits well. */
export const LEAST = 0.08;
export const FAIR = 0.4;

/** The chance that a listing with this fit is useful, from the graded answers. */
export const chance = (fit: number): number => 1 / (1 + Math.exp((0.57 - fit) / 0.08));

/** The same for a listing that was read as well (reader.ts). */
export const READ = { base: -4.25, fit: 2, read: 1.14 };
export const chanceOf = (m: Match, place?: number): number => {
  const near = place === undefined ? 0 : 1 / (1 + place / 5);
  return m.read === undefined ? chance(m.fit + SECOND * near) : 1 / (1 + Math.exp(-(READ.base + READ.fit * m.fit + READ.read * m.read)));
};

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

/** `second`: listings another search engine gave for the question, best first. They decide who of about equals comes first, and move the fit of a
 * listing that wasn't read by SECOND at most. */
export function rank(question: string, found: readonly Match[], f: Facts, places: number, second: readonly number[] = []): Ranked[] {
  const place = new Map(second.map((id, i) => [id, i]));
  const all = found.map((m) => ({ id: m.id, chance: chanceOf(m, place.get(m.id)) })).filter((m) => m.chance >= LEAST);
  const best = Math.min(K.sure, all.reduce((b, m) => Math.max(b, m.chance), 0));
  const prices = all.filter((m) => m.chance >= best * K.asWell).map((m) => f.listing(m.id).amount).sort((a, b) => a - b);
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
    for (const b of heads.slice(i + 1)) if (f.listing(a.id).payTo !== f.listing(b.id).payTo && f.alike(a.id, b.id) >= K.copy) copies.add((age(a) - age(b) || calls(b) - calls(a)) > 0 ? a : b);
  });
  order = order.filter((r) => !copies.has(r));

  // Where two fit almost equally well (K.even), the one with more independent buyers goes first: the texts can't tell them apart any more, but that others paid
  // there tells at least that it is used.
  const byUse: Ranked[] = [];
  for (const rest = [...order]; rest.length; ) {
    const near = rest.filter((r) => r.score >= rest[0]!.score * K.even);
    byUse.push(...rest.splice(rest.indexOf(near.reduce((a, r) => (r.standing > a.standing ? r : a))), 1));
  }
  order = byUse;

  // The first place is what most agents buy. It goes to a seller with a record among those that fit nearly as well, at least FIRST as strong as
  // the strongest one there; if the other engine has some of these near the top too, to one of them. So neither a bought record nor a well-chosen
  // text is enough in one engine alone.
  const confirmed = (r: Ranked) => (place.get(r.id) ?? Infinity) < K.confirmed;
  const poor = (r: Ranked) => letDown(f.experience?.(r.id)), well = order.some((r) => r.known && !poor(r)); // one that let our buyers down leads only where no other has a record
  const rivals = order.filter((r) => r.known && r.chance >= best * K.nearly && !(well && poor(r)));
  const strongest = rivals.reduce((b, r) => Math.max(b, r.standing), 0), strong = rivals.filter((r) => r.standing >= K.first * strongest);
  // The other engine has none of them near the top? Then one it has goes first even if it fits only "as well": a bought record is worth less so.
  const proven = strong.find(confirmed) ?? order.find((r) => r.known && !(well && poor(r)) && confirmed(r) && r.chance >= best * K.asWell && r.standing >= K.first * strongest) ?? strong[0];
  // The same among those that fit almost as well as it.
  const used = proven && order.filter((r) => r.known && !(well && poor(r)) && confirmed(r) === confirmed(proven) && Math.min(K.sure, r.chance) >= Math.min(K.sure, proven.chance) * K.even).reduce((a, r) => (r.standing > a.standing ? r : a), proven);
  const decent = (r: Ranked) => !r.known && !f.young?.(r.id) && !f.borrowed?.(r.id) && !poor(r);
  const stranger = order.find((r) => decent(r) && confirmed(r));
  const ahead = !!stranger && Math.min(K.sure, stranger.chance) * K.clearly > ((proven ?? order.find((r) => r.known))?.chance ?? Infinity);
  // Where no known seller fits nearly as well, the same goes among the new ones: one the other engine has too, else one listed for a while.
  const lead = ahead ? stranger : (used ?? order.find((r) => r === stranger && r.chance >= best * K.nearly) ?? order.find((r) => decent(r) && r.chance >= best * K.nearly)
    // One listed with somebody else's wallet comes first only when nobody else fits.
    ?? order.find((r) => !f.borrowed?.(r.id) && !poor(r) && r.chance >= best * K.asWell));
  if (lead) order.unshift(...order.splice(order.indexOf(lead), 1));

  const taken = new Set<string>(), shown: Ranked[] = [], waiting: Ranked[] = [];
  const free = (r: Ranked) => {
    const l = f.listing(r.id);
    return (f.borrowed?.(r.id) || !taken.has(l.payTo)) && !taken.has(sellerKey(hostOf(l.url))) && !shown.some((x) => f.alike(x.id, r.id) >= K.copy);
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
      if (shown.length) invite(Math.min(K.newPlaces, shown.length)); // one after the first known seller, one more after the second
      continue;
    }
    if (r.chance < best * K.asWell && waiting.length) break; // the known ones left fit worse than the new ones waiting
    if (free(r)) put(r);
    invite(Math.min(K.newPlaces, shown.length));
  }
  // New ones fit better than the known ones left. A few sites with well-chosen texts still must not take every place: RESERVED are kept for known
  // ones. And one listing that fits best doesn't hide the others while there is room. How well those have to fit is measured by the best known one:
  // a text that repeats the question would else raise the bar for everybody.
  const bar = (order.reduce((b, r) => (r.known && !poor(r) ? Math.max(b, r.chance) : b), 0) || best) * K.asWell * 0.5;
  const fits = (r: Ranked) => !poor(r) && r.chance >= bar;
  const kept = order.filter((r) => r.known && fits(r) && free(r)).slice(0, Math.max(0, RESERVED - shown.filter((r) => r.known).length));
  while (waiting.length && shown.length < places - kept.length) {
    const r = waiting.shift()!;
    if (free(r)) put(r);
  }
  for (const r of [...kept, ...waiting, ...order.filter(fits)]) if (shown.length < places && free(r)) put(r); // (one that is shown isn't free any more)
  return shown;
}
