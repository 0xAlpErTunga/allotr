// Paying a seller for the first times. Anyone can sell over x402 and nobody checks them, so an account meets a new seller with small change:
//
//   first purchases   without the user's yes a single payment to a seller is at most FIRST, or what the user knows the seller to cost: the
//                     most they said yes to there, else the first purchase. Up to half as much again goes when this account bought for that
//                     much there until a day ago. What was paid since without a question doesn't raise it, so a seller that gets dearer
//                     little by little is asked about too (the same 30 days: no more questions than with the most paid before, 886 and 894). What others have paid the seller doesn't raise it; on 30 days
//                     of real payments (2026-12) that would have spared only 2 in 100 buyers a question (tried with a FIRST of 0.05 USDC).
//                     (settings.askNewSeller, on by default)
//   in a day          payments to new sellers nobody was asked about are at most PER_DAY in 24 hours, so that many small made-up shops can't add
//                     up either. A seller stops being new after GOOD answers, each for at least half of what it asks now, or the user's yes.
//                     (settings.capNewSellers, on by default)
//   known companies   those on the list in known-companies.ts get up to KNOWN_FIRST at once and don't count in the day's sum
//   another face      the wallet is another one than the listing shows, or the price is clearly higher: the user is asked, always, and the
//                     admins are told when the seller shows us one thing and the buyer another. A wallet that was paid while this couldn't be
//                     looked at is remembered and looked at next time, whatever was bought there since.
//
// Everything is per site AND payment address: a known site that suddenly names another wallet starts anew.

import { normalizeHost } from "@allotrxyz/shared";
import type { Check } from "./search/check.ts";
import type { About } from "./search/service.ts";
import type { HistoryStore, KvStore } from "./store.ts";

export const FIRST = 100_000n; // 0.10 USDC
export const ROTATING = 50_000n; // 0.05 USDC, for a seller that names another wallet every time
export const PER_DAY = 500_000n; // 0.50 USDC
export const KNOWN_FIRST = 1_000_000n; // 1 USDC
export const GOOD = 3;
const DAY = 86_400;
const DEARER_PCT = 150n, DEARER_BY = 10_000n; // "clearly higher": half as much again, and at least a cent

/** The seller showed one thing in its listing and asks the buyer for another. */
export type Faces = {
  host: string; payTo: string; amount: bigint;
  /** What the listing shows (and our own look at it). */
  shownPayTo: string; shownAmount: bigint;
  what: "wallet" | "price";
  /** What a second look just now showed: still the old face, the new one too (it moved), yet another wallet, or nothing we could use. */
  now: "old" | "new" | "other" | "unknown";
};
/** `good`: answers so far; `like`: those that cost at least half of what is asked now. `paid`: in all, without the last 24 hours. `knows`: the most the user said yes to, else the first purchase. */
export type Past = { good: number; like: number; paid: bigint; knows: bigint; approved: boolean };

const short = (a: string) => `${a.slice(0, 8)}…${a.slice(-4)}`;
const dearer = (amount: bigint, shown: bigint) => shown > 0n && amount * 100n > shown * DEARER_PCT && amount - shown > DEARER_BY;
const open = (c: Check | undefined) => (c?.state === "open" ? c : undefined);

export class NewSellers {
  readonly #history: Pick<HistoryStore, "boughtFrom">;
  readonly #kv: KvStore;
  readonly #now: () => number;
  constructor(o: { history: Pick<HistoryStore, "boughtFrom">; kv: KvStore; now: () => number }) {
    this.#history = o.history;
    this.#kv = o.kv;
    this.#now = o.now;
  }

  #key = (host: string, payTo: string) => `${normalizeHost(host)}|${payTo.toLowerCase()}`;

  /** What this account has had from the site at this address, seen from a payment of `amount`. No answer, an empty one or only an error isn't a good one. */
  past(host: string, payTo: string, amount: bigint): Past {
    const h = normalizeHost(host), yes = this.#kv.get("seller-ok", this.#key(host, payTo)), p: Past = { good: 0, like: 0, paid: 0n, knows: 0n, approved: yes !== undefined };
    let since = Infinity;
    for (const r of this.#history.boughtFrom(payTo, { until: this.#now() - DAY, atLeast: (amount + 1n) / 2n })) {
      if (!URL.canParse(r.url) || normalizeHost(new URL(r.url).hostname) !== h) continue;
      p.good += r.good;
      p.like += r.like;
      p.paid += r.paid;
      if (r.since < since) (since = r.since, p.knows = r.first);
    }
    if (yes !== undefined && BigInt(yes) > p.knows) p.knows = BigInt(yes);
    return p;
  }

  /** Was this wallet paid while nobody could say whether it is the one the seller shows? */
  unlooked(host: string, payTo: string, set?: boolean): boolean {
    const k = this.#key(host, payTo), was = this.#kv.get("seller-unlooked", k) !== undefined;
    if (set === true && !was) this.#kv.set("seller-unlooked", k, "1");
    if (set === false && was) this.#kv.delete("seller-unlooked", k);
    return was;
  }

  /** The user said yes to a payment to this seller. (Until 2027-01 only a 1 was kept.) */
  approved(host: string, payTo: string, amount: bigint): void {
    const k = this.#key(host, payTo), was = BigInt(this.#kv.get("seller-ok", k) ?? "0");
    this.#kv.set("seller-ok", k, String(amount > was ? amount : was));
  }

  /** The most a single payment may be without the user's yes. */
  static limit(past: Past, company = false): bigint {
    const step = (past.knows * DEARER_PCT) / 100n;
    return [company ? KNOWN_FIRST : FIRST, past.knows, past.paid < step ? past.paid : step].reduce((a, b) => (b > a ? b : a));
  }
  /** Above the limit only because it is so much more than the user knows: enough was bought there. */
  static jumps(past: Past, amount: bigint): boolean {
    return amount <= past.paid;
  }
  static isNew(past: Past): boolean {
    return !past.approved && past.like < GOOD;
  }

  // ── The day's sum, by the hour ────────────────────────────────────────────

  today(): bigint {
    const hour = Math.floor(this.#now() / 3600);
    let sum = 0n;
    for (const k of this.#kv.keys("new-sellers")) {
      if (Number(k) < hour - 24) this.#kv.delete("new-sellers", k);
      else sum += BigInt(this.#kv.get("new-sellers", k) ?? "0");
    }
    return sum;
  }
  /** Counts a payment; the answer takes it back (nothing was signed after all). */
  count(amount: bigint): () => void {
    const k = String(Math.floor(this.#now() / 3600));
    const add = (v: bigint) => this.#kv.set("new-sellers", k, String(BigInt(this.#kv.get("new-sellers", k) ?? "0") + v), true);
    add(amount);
    return () => this.#kv.get("new-sellers", k) !== undefined && add(-amount);
  }
}

/** What comes out of looking at the seller's listing before a payment. */
export type Compared = {
  /** Why the user has to be asked, if they have to be. */
  ask?: string;
  /** To tell the admins. */
  faces?: Faces;
  /** It names another wallet every time: no history can belong to it. */
  rotates?: true;
};

/**
 * Is the seller asking for what it shows? `about`: its listing. `again`: our own look at a listed address now, without a payment.
 * `plain`: the call has nothing in it that could change the price (no query, no body).
 */
export async function compare(o: { host: string; payTo: string; amount: bigint; fmt: (v: bigint) => string; about: About; past: Past; proven: boolean; plain: boolean; again: (listing: { url: string; method: string }) => Promise<Check | undefined> }): Promise<Compared> {
  const payTo = o.payTo.toLowerCase(), { wallets, price } = o.about;
  const base = { host: o.host, payTo: o.payTo, amount: o.amount, shownPayTo: wallets[0] ?? payTo, shownAmount: price ?? 0n };
  // An address the directory has proven to be the seller's, or one this account has bought at before, isn't another face.
  if (wallets.length && !wallets.includes(payTo) && !o.proven && !o.past.good && !o.past.approved) {
    const { listing, others = [] } = o.about;
    // Only other pages of this site are listed. Anybody can list a page that doesn't exist with a wallet of their own: such a one says nothing.
    // Unless it has been listed for long: whoever takes over a site could take its pages away and sell at a new address.
    const looks = listing ? [] : await Promise.all(others.map((l) => o.again(l)));
    if (looks.length && looks.every((c, i) => c?.state === "gone" && !c.silent && !others[i]!.long)) return {};
    const look = open(listing ? await o.again(listing) : looks.find((c, i) => c?.state === "open" && c.payTo === others[i]!.payTo) ?? looks.find((c) => c?.state === "open" && c.payTo === payTo));
    if (look && look.payTo !== payTo && !wallets.includes(look.payTo)) return { rotates: true, faces: { ...base, what: "wallet", now: "other" } };
    const now = !look ? "unknown" : look.payTo === payTo ? "new" : "old";
    return {
      ask: now === "new"
        ? `${o.host} changed its payment wallet since it was listed (${short(o.payTo)} instead of ${short(wallets[0]!)})`
        : `${o.host} asks for the payment to another wallet than its listing shows (${short(o.payTo)} instead of ${short(wallets[0]!)})`,
      faces: { ...base, what: "wallet", now },
    };
  }
  if (price !== undefined && dearer(o.amount, price) && dearer(o.amount, o.past.knows || price)) {
    const look = o.plain && o.about.listing ? open(await o.again(o.about.listing)) : undefined;
    const now = !look ? "unknown" : dearer(o.amount, BigInt(look.amount)) ? "old" : "new";
    return {
      ask: `${o.host} asks for ${o.fmt(o.amount)}, clearly more than the ${o.fmt(price)} it is listed with`,
      // With a question in the call the price may depend on it, so only the same call at two prices is worth telling
      ...(now === "old" ? { faces: { ...base, what: "price" as const, now } } : {}),
    };
  }
  return {};
}
