// The seller search as the rest of the server uses it: asks the search process (process.ts), looks at the best results itself (check.ts), leaves out
// what is flagged or doesn't answer, and hands back a few offers with today's price.

import { fork, type ChildProcess } from "node:child_process";
import { capMap } from "@allotrxyz/shared";
import type { BazaarSource } from "../bazaar.ts";
import type { Check, Checks } from "./check.ts";
import type { Answer, Offer, Shop } from "./index.ts";
import type { FromProcess, Job, Setup, ToProcess } from "./process.ts";

export type Seen = Offer & {
  /** "open": asked just now (or within six hours) and it answered with this price. */
  open: boolean;
  /** The price now, when it isn't the listed one. */
  amount: number;
};
/** What the catalogs and our own look say about the seller at an address. */
export type About = {
  /** The wallets this address, or if it isn't listed itself this site, is listed with. Empty: not listed at all. */
  wallets: string[];
  /** The price it shows, µUSDC; only for a listed address. */
  price?: bigint;
  /** The listing it is from. */
  listing?: { url: string; method: string };
  /** Without one: other listed pages of the site, each with the wallet it is listed with. */
  others?: { url: string; method: string; payTo: string; long?: true }[];
};
/** `question`: what was searched for, when a word looked misspelled: the question and the same without the slip. */
export type Found = { offers: Seen[]; fits: boolean; question?: string };
export interface SellerSearch {
  /**
   * Throws while there is no catalog copy yet, and when too much is asked: the caller falls back on the Bazaar's own search.
   * `who`: the account that asks.
   */
  find(question: string, who?: string): Promise<Found>;
  /** Before a payment to `payTo` for a call to `url`. Throws while there is no catalog copy. */
  about?(url: string, payTo: string): Promise<About>;
  /** Our own look at a listed address just now, without a payment. */
  again?(listing: { url: string; method: string }, who?: string): Promise<Check | undefined>;
}

/** The process, or in tests the index itself. */
export type Ask = (job: Job) => Promise<unknown>;

const PLACES = 6;
const ROUNDS = 4; // a result that doesn't answer is replaced, but nobody waits forever
const PATIENCE_MS = 2500; // for all of our own requests together
const SECOND_MS = 1500;
const KEEP = 300; // seconds an answer is kept
const ABOUT_MS = 1500; // a payment doesn't wait longer for what is known of its seller
const LOOK_MS = 4000;
// New questions (an answer that is still kept costs nothing). One takes 30-150 ms of the processor, on a machine that has a sixteenth of a
// core for good.
const PER_MINUTE = { each: 10, all: 30 };

export function createSellerSearch(o: {
  ask: Ask;
  checks: Checks;
  /** Another search over the same catalogs, asked at the same time; its opinion counts a little (rank.ts). */
  second?: BazaarSource;
  /** Which of the two may not be shown (flagged, or closed by us)? */
  flagged?: (host: string, payTo: string) => readonly { kind: "host" | "payTo" }[];
  /** Told about each listing that came up, shown or not. */
  cameUp?: (listing: Offer["listing"]) => void;
  now?: () => number;
}): SellerSearch {
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const kept = new Map<string, { at: number; result: Promise<Found> }>();
  const shops = new Map<string, { at: number; shop: Promise<Shop> }>();
  let minute = 0, asked = new Map<string, number>(), askedInAll = 0;

  const second = async (question: string): Promise<string[]> => {
    if (!o.second) return [];
    let timer: NodeJS.Timeout | undefined;
    try {
      const list = o.second.search(question.split(";")[0]!, 20);
      list.catch(() => {});
      return (await Promise.race([list, new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error("slow")), SECOND_MS)))])).map((e) => e.url);
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  };

  async function find(question: string, who: string): Promise<Found> {
    const other = await second(question);
    const until = Date.now() + PATIENCE_MS;
    const without = new Set<string>(o.checks.gone()), shaky = new Set<string>(), good = new Set<string>();
    for (let round = 1; ; round++) {
      const answer = (proven?: string[]) => o.ask({ do: "answer", question, places: PLACES, second: other, without: [...without], shaky: [...shaky], ...(proven && { proven }) }) as Promise<Answer>;
      // The last look isn't spent on more sellers nobody has bought from: a crowd of dead ones would leave nothing.
      let a = await answer(round === ROUNDS ? [...good] : undefined);
      if (round === ROUNDS && !a.offers.length) a = await answer();
      const looked = await Promise.all(a.offers.map(async (offer): Promise<{ offer: Offer; check: Check | undefined; bad: boolean; fresh?: boolean }> => {
        const l = offer.listing, host = new URL(l.url).hostname;
        o.cameUp?.(l);
        const flags = o.flagged?.(host, l.payTo) ?? [];
        if (flags.length) {
          for (const f of flags) without.add(f.kind === "host" ? `host:${host}` : l.payTo);
          return { offer, check: undefined, bad: true };
        }
        const before = o.checks.known(l.url);
        const check = await o.checks.check(l.url, l.method, Math.max(50, until - Date.now()), who);
        // The wallet in the 402 is where the money goes. If it isn't the listed one, the record shown for it would be somebody else's.
        const bad = check?.state === "gone" || (check?.state === "open" && (check.payTo !== l.payTo || (l.amount > 0 && check.amount > l.amount * 3)));
        if (bad) {
          without.add(l.url);
          shaky.add(offer.site);
        } else good.add(l.url);
        return { offer, check, bad, fresh: !before && check?.state !== "unclear" };
      }));
      const fresh = looked.filter((x) => x.fresh), silent = fresh.filter((x) => !x.check || (x.check.state === "gone" && x.check.silent));
      if (silent.length >= 3 && silent.length === fresh.length) {
        // None of those just asked answers at all: more likely our own network than everyone's. Say that nothing was checked instead of
        // hiding them.
        o.checks.forget(silent.map((x) => x.offer.listing.url));
        return { offers: looked.filter((x) => !x.bad || x.fresh).map(({ offer }) => ({ ...offer, open: false, amount: offer.listing.amount })), fits: a.fits, question: a.question };
      }
      if (looked.some((x) => x.bad) && round < ROUNDS && Date.now() < until) continue;
      const offers = looked.filter((x) => !x.bad).map(({ offer, check }): Seen => ({ ...offer, open: check?.state === "open", amount: check?.state === "open" ? check.amount : offer.listing.amount }));
      return { offers, fits: a.fits && offers.length > 0, question: a.question };
    }
  }

  /** An answer may have been kept since before a seller was closed. */
  const allowed = async (result: ReturnType<typeof find>) => {
    const r = await result;
    const offers = r.offers.filter(({ listing: l }) => !o.flagged?.(new URL(l.url).hostname, l.payTo).length);
    return offers.length === r.offers.length ? r : { ...r, offers, fits: r.fits && offers.length > 0 };
  };

  return {
    async about(url, payTo) {
      const u = new URL(url), at = `${u.origin}${u.pathname}`, key = `${at} ${payTo.toLowerCase()}`; // what the agent asks for stays here
      let hit = shops.get(key);
      if (!hit || now() - hit.at >= KEEP) {
        const shop = o.ask({ do: "shop", url: at, payTo: payTo.toLowerCase() }) as Promise<Shop>;
        hit = { at: now(), shop };
        shops.delete(key);
        shops.set(key, hit);
        capMap(shops, 5000);
        shop.catch(() => shops.delete(key));
      }
      let timer: NodeJS.Timeout | undefined;
      const s = await Promise.race([hit.shop, new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error("slow")), ABOUT_MS)))]).finally(() => clearTimeout(timer));
      // What the agent was shown is what we saw ourselves, where we have looked
      const seen = s.listing && o.checks.known(s.listing.url), ours = seen?.state === "open" ? seen : undefined;
      const price = ours?.amount ?? s.listing?.amount;
      return {
        wallets: [...new Set([...s.wallets, ...(ours ? [ours.payTo] : [])])],
        ...(price ? { price: BigInt(price) } : {}), ...(s.listing ? { listing: { url: s.listing.url, method: s.listing.method } } : {}), ...(s.others?.length ? { others: s.others } : {}),
      };
    },
    again: (l, who = "") => o.checks.again(l.url, l.method, LOOK_MS, who),
    find(question, who = "") {
      const q = question.trim().replace(/\s+/g, " ").slice(0, 200), key = q.toLowerCase();
      const hit = kept.get(key);
      if (hit && now() - hit.at < KEEP) return allowed(hit.result);
      const m = Math.floor(now() / 60);
      if (m !== minute) [minute, asked, askedInAll] = [m, new Map(), 0];
      const its = asked.get(who) ?? 0;
      if (its >= PER_MINUTE.each || askedInAll >= PER_MINUTE.all) return Promise.reject(new Error("too many searches in a minute"));
      asked.set(who, its + 1);
      askedInAll++;
      const result = find(q, who);
      kept.set(key, { at: now(), result });
      capMap(kept, 500);
      result.catch(() => kept.delete(key));
      return allowed(result);
    },
  };
}

const HEAP_MB = 192;
const WAIT_MS = 5000;
const WAITING = 6; // questions; the others go to the Bazaar's search at once
const SHOPS = 250; // looks before a payment: more than can be paid at once (120 paid_fetch), and answered before the questions
const STUCK = { lost: 3, silentMs: 300_000 }; // so many answers in a row that never came, and nothing else from it for so long (loading a copy can take a minute)
const OLD_DAYS = 3;
// What the process gets of our environment: no keys. The RPC addresses come as a message.
const PASSED_ON = ["ALLOTR_NETWORK", "ALLOTR_SVM_NETWORK", "NODE_ENV", "NODE_EXTRA_CA_CERTS", "TZ"];
// Little memory rather than speed: freed memory goes back to the machine at once, and garbage isn't left lying about. Measured with the
// Coinbase catalog (2027-01-01): 113 MB at most while it is read instead of 263, 30 ms an answer as before.
const SMALL = { flags: ["--max-semi-space-size=2", "--optimize-for-size"], env: { MALLOC_ARENA_MAX: "2", MALLOC_MMAP_THRESHOLD_: "131072", MALLOC_TRIM_THRESHOLD_: "131072" } };

/**
 * Starts the search process. If it ends it is started again after a minute, then after longer and longer; until then `ask` fails and the
 * Bazaar's own search is used.
 */
export function startSearchProcess(setup: Setup, on: { log: (line: string) => void; alert?: (line: string) => void; watchMs?: number; stuckMs?: number; ready?: () => void; rebuilt?: () => void }): { ask: Ask; pid: () => number | undefined; stop: () => Promise<void> } {
  const waiting = new Map<number, { yes: (v: unknown) => void; no: (e: Error) => void; timer: NodeJS.Timeout; shop: boolean }>();
  let id = 0, stopped = false, child: ChildProcess | undefined, again: NodeJS.Timeout | undefined, delay = 60_000;
  let shops = 0, lost = 0, heard = Date.now();
  const send = (c: ChildProcess, m: ToProcess) => void c.send(m, () => {}); // a failed one shows as "exit"
  const start = () => {
    const began = Date.now();
    let over = false;
    const ended = (why: string) => {
      if (over) return;
      over = true;
      child = undefined;
      for (const w of waiting.values()) {
        clearTimeout(w.timer);
        w.no(new Error("the seller search stopped"));
      }
      waiting.clear();
      shops = lost = 0;
      if (stopped) return;
      delay = Date.now() - began > 3_600_000 ? 60_000 : Math.min(delay * 2, 6 * 3_600_000);
      on.log(`the search process stopped (${why}); again in ${Math.round(delay / 60_000)} min`);
      again = setTimeout(start, delay).unref();
    };
    try {
      const c = fork(new URL("./process.ts", import.meta.url), [], {
        execArgv: [`--max-old-space-size=${HEAP_MB}`, ...SMALL.flags], env: { ...SMALL.env, ...Object.fromEntries(PASSED_ON.flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]]]))) }, stdio: ["ignore", "ignore", "inherit", "ipc"],
      });
      child = c;
      heard = Date.now();
      c.on("message", (m: FromProcess) => {
        lost = 0;
        heard = Date.now();
        if (m.log) on.log(m.log);
        if (m.event) on[m.event]?.();
        const w = m.id === undefined ? undefined : waiting.get(m.id);
        if (!w) return;
        waiting.delete(m.id!);
        if (w.shop) shops--;
        clearTimeout(w.timer);
        if (m.error !== undefined) w.no(new Error(m.error));
        else w.yes(m.result);
      });
      c.on("error", (err) => ended(err.message.slice(0, 160)));
      c.on("exit", (code, signal) => ended(`${signal ?? `code ${code}`}`));
      c.unref();
      c.channel?.unref();
      send(c, { setup });
    } catch (err) {
      ended(String((err as Error).message).slice(0, 160)); // no process can be made just now
    }
  };
  start();
  const ask: Ask = (job) =>
    new Promise((yes, no) => {
      if (!child?.connected) return no(new Error("the seller search isn't running"));
      const shop = job.do === "shop";
      if (shop ? shops >= SHOPS : waiting.size - shops >= WAITING) return no(new Error("too many searches at once"));
      const n = ++id, asked = child;
      const late = () => {
        waiting.delete(n);
        if (shop) shops--;
        no(new Error("the seller search took too long"));
        if (++lost < STUCK.lost || Date.now() - heard < (on.stuckMs ?? STUCK.silentMs) || child !== asked) return;
        on.log("the search process doesn't answer any more");
        asked.kill("SIGKILL"); // "exit" starts it again
      };
      waiting.set(n, { yes, no, shop, timer: setTimeout(late, WAIT_MS).unref() });
      if (shop) shops++;
      send(child, { id: n, until: Date.now() + WAIT_MS, job });
    });
  // Nobody notices a search that has quietly stopped reading the catalogs: once a day a line that is mailed to the admins (log-alerts.ts).
  let fresh = Date.now(), told = 0;
  const watch = setInterval(async () => {
    const s = (await ask({ do: "status" }).catch(() => undefined)) as { builtAt: number } | undefined;
    if (s?.builtAt) fresh = s.builtAt * 1000;
    if (stopped || Date.now() - fresh < OLD_DAYS * 86_400_000 || Date.now() - told < 86_400_000) return;
    told = Date.now();
    on.alert?.(`the catalog copy is ${Math.floor((Date.now() - fresh) / 86_400_000)} days old`);
  }, on.watchMs ?? 3_600_000).unref();
  return {
    ask,
    pid: () => child?.pid,
    stop: async () => {
      stopped = true;
      clearTimeout(again);
      clearInterval(watch);
      const c = child;
      if (!c) return;
      const gone = new Promise((r) => c.once("exit", r));
      c.ref();
      c.kill("SIGKILL"); // its files are written so that this can happen at any time
      await gone;
    },
  };
}
