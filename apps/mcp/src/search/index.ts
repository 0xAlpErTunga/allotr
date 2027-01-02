// The seller search: a copy of the x402 catalogs, who really paid whom, and the answer to a question.
//
//   catalog.ts   reads the whole catalogs once a day          engine.ts   which listings fit a question
//   chain.ts     reads payments to the listed wallets         evidence.ts what those payments say about a seller
//   rank.ts      the few that are shown, and in which order
//
// It runs in a process of its own (process.ts), because reading a catalog and building the index take seconds of processor time
// and a few hundred MB, and payments must neither wait for that nor go down with it. Two files in its folder:
//   listings.db  the catalog copy with its index, written anew every time and then swapped in: a half-written one is never used
//   state.db     what can't be read again: since when a wallet has been listed at a site, and the payments of the last WINDOW days
// Both can be deleted; they are filled again (the payments of the last days within an hour).

import { DatabaseSync, type StatementSync } from "node:sqlite";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deserialize, serialize } from "node:v8";
import { diskUsage } from "../disk.ts";
import { sellerKey } from "../market.ts";
import { MAX_LISTINGS, MAX_PER_WALLET } from "./catalog.ts";
import { readMoves, type Rpc } from "./chain.ts";
import { buildEngine, Engine, hostOf, wordingsOf, type EngineData, type Listing, type Match } from "./engine.ts";
import { ANCHORS, known, MUCH, supportOf, type Purchase, type Support } from "./evidence.ts";
import { LIMITS } from "./limits.ts";
import { chanceOf, FAIR, rank, type Experience } from "./rank.ts";
import type { Reader } from "./reader.ts";
import type { WordModel } from "./text.ts";

export const VERSION = 2; // also goes up with a new words.bin: the vectors in the copy are made with it
const DAY = 86_400;
const WINDOW = 30; // days of payments that count
const NEW_FOR = LIMITS.listedDays * DAY; // a wallet listed at a site for less than this has no record there yet, whatever it was paid
const FORGET = 60 * DAY; // a listing gone for so long starts anew
const LONG = 30 * DAY; // listed for so long, an address was most likely the site's own, even if it is gone today
const SHRUNK_FOR = 3 * DAY; // so long a catalog that lost more than half of its listings isn't believed
const LEAST_ROOM = 200 * 1024 * 1024; // disk space that stays free: the payment database is on the same volume
const BUSY_FOR = 3 * DAY; // then a busy wallet is read in full once more
const TRY_AGAIN = 600; // seconds after a failed copy; twice as long after each further one, at most a day
const NO_RECORD = -1;
const MOST_FOR_A_CALL = 5_000_000; // µUSDC: larger transfers to a payout wallet aren't purchases of a listed service
const BLOCK_SECONDS = 2; // Base
const BORROWED = 0.05; // of a wallet's calls
const DEPTH = 1500;
// So many of the best are read more closely, of one seller only a few, and the first ones of the other engine. Sellers without a record get a part
// of them, and those listed since a few days a part of that, so that a crowd of made-up ones can't keep the others from being read. `copies`: among so many we look for copies. Tried with 590
// questions: reading 80 or 150 instead finds hardly anything more.
export const CLOSER = { listings: 24, strangers: 14, young: 7, each: 2, second: 5, copies: 200, shaky: 4 };
const GUESSED = 0.45; // the fit given to results that nothing here can judge
const MOST_OF_A_SITE = 4000; // listings read to find one written as a pattern ("/city/:name")

export interface Answer {
  /** Best first. */
  offers: Offer[];
  /** What was searched for, when a word of the question looked misspelled: the question and the same without the slip. */
  question?: string;
  /** false: nothing in the catalogs fits well. */
  fits: boolean;
}
export interface Offer {
  listing: Listing;
  site: string;
  known: boolean;
  /** The question names this site. */
  owner: boolean;
  /** ... and by a lot: at least MUCH of support. No numbers of buyers: those are easy to make up. */
  much: boolean;
}

/** The seller at an address, as listed. */
export interface Shop {
  /** The wallets the address is listed with; if it isn't listed itself, those of its host. */
  wallets: string[];
  listing?: Pick<Listing, "url" | "method" | "amount">;
  /** If it isn't listed itself: a listed address of the host for some of these wallets, those listed longest first. */
  others?: (Pick<Listing, "url" | "method" | "payTo"> & { long?: true })[]; // long: for more than LONG already
}

type Loaded = { db: DatabaseSync; get: StatementSync; byUrl: StatementSync; engine: Engine; amounts: Float64Array; wallet: Uint32Array; site: Uint32Array; wallets: string[]; sites: string[]; share: Float32Array; since: Uint32Array; began: number; builtAt: number; old: boolean };
// `old`: written by an earlier version. It still says who sells where, which payments need; its vectors don't go with the words any more.
type Meta = { version: number; dims: number; engine: EngineData; amounts: Float64Array; wallet: Uint32Array; site: Uint32Array; wallets: string[]; sites: string[]; share: Float32Array; since: Uint32Array; builtAt: number };

function openState(dir: string): DatabaseSync {
  const db = new DatabaseSync(join(dir, "state.db"));
  try {
      db.exec(`
      PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS listed (address TEXT NOT NULL, site TEXT NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, PRIMARY KEY (address, site)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS people (id INTEGER PRIMARY KEY, address TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS moves (day INTEGER NOT NULL, buyer INTEGER NOT NULL, seller INTEGER NOT NULL, paid INTEGER NOT NULL, n REAL NOT NULL, PRIMARY KEY (day, buyer, seller)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;`);
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

export class SellerIndex {
  #dir: string;
  #model: WordModel;
  #reader: Reader | undefined;
  #now: () => number;
  #free: () => number;
  #state: DatabaseSync;
  #loaded: Loaded | undefined;
  #support = new Map<string, Support>();
  #experience = new Map<string, Experience>();
  #anchors: readonly string[];
  #read: { at: string; scores: Map<number, number> } | undefined;

  constructor(o: { dir: string; model: WordModel; reader?: Reader; now?: () => number; free?: () => number; anchors?: readonly string[] }) {
    this.#anchors = o.anchors ?? ANCHORS.map((a) => a.wallet);
    this.#dir = o.dir;
    this.#model = o.model;
    this.#reader = o.reader;
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.#free = o.free ?? (() => diskUsage(o.dir).free);
    mkdirSync(o.dir, { recursive: true });
    try {
      this.#state = openState(o.dir);
    } catch {
      // Damaged. Everything in it is read again from the catalogs and the chain.
      for (const end of ["", "-wal", "-shm"]) rmSync(join(o.dir, `state.db${end}`), { force: true });
      this.#state = openState(o.dir);
    }
    rmSync(join(o.dir, "listings.new.db"), { force: true });
    // Did the process die while it loaded this copy, for want of memory? Then it would die again on every start.
    if (existsSync(this.#mark)) for (const f of [join(o.dir, "listings.db"), this.#mark]) rmSync(f, { force: true });
    try {
      this.#load();
    } catch {
      this.#loaded = undefined; // written by another version, or damaged: read the catalogs again
    }
    this.weigh();
  }

  get #mark(): string {
    return join(this.#dir, "loading");
  }

  close(): void {
    this.#loaded?.db.close();
    this.#loaded = undefined;
    this.#state.close();
  }

  /** Unix time of the catalog copy in use; 0: none. */
  get builtAt(): number {
    return this.#loaded?.builtAt ?? 0;
  }
  get size(): number {
    return this.#loaded?.amounts.length ?? 0;
  }
  status(): { listings: number; wallets: number; builtAt: number; known: number; chainUntil: number } {
    return { listings: this.size, wallets: this.#loaded?.wallets.length ?? 0, builtAt: this.builtAt, known: [...this.#support.values()].filter(known).length, chainUntil: Number(this.#kv("until") ?? 0) };
  }

  #kv(k: string, v?: string): string | undefined {
    if (v !== undefined) this.#state.prepare("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").run(k, v);
    return (this.#state.prepare("SELECT v FROM kv WHERE k = ?").get(k) as { v: string } | undefined)?.v;
  }

  // ── The catalog copy ──────────────────────────────────────────────────────

  /** When the catalogs should be read next. It is written down, so that a process that dies while reading doesn't download them over and over. */
  get nextRebuild(): number {
    const { n, at } = JSON.parse(this.#kv("tries") ?? '{"n":0,"at":0}') as { n: number; at: number };
    return Math.max(this.builtAt && !this.#loaded!.old ? this.builtAt + DAY : 0, n ? at + Math.min(DAY, TRY_AGAIN * 2 ** Math.min(n - 1, 20)) : 0);
  }

  #room(): void {
    const free = this.#free();
    if (free < LEAST_ROOM) throw new Error(`only ${Math.round(free / 1048576)} MB of disk left`);
  }

  /**
   * Replaces the catalog copy. `catalogs`: each one read to its end, the first one's word counts when a URL is in two. A copy that is much
   * smaller than the last one isn't taken at first: that is a catalog in trouble, not sellers who left.
   */
  async rebuild(catalogs: readonly AsyncIterable<Listing[]>[], pause?: () => Promise<void>): Promise<number> {
    this.#kv("tries", JSON.stringify({ n: ((JSON.parse(this.#kv("tries") ?? "{}") as { n?: number }).n ?? 0) + 1, at: this.#now() }));
    this.#room();
    const path = join(this.#dir, "listings.new.db");
    rmSync(path, { force: true });
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; CREATE TABLE listings (id INTEGER PRIMARY KEY, url TEXT NOT NULL UNIQUE, body TEXT NOT NULL); CREATE TABLE meta (body BLOB NOT NULL)");
      const put = db.prepare("INSERT OR IGNORE INTO listings (id, url, body) VALUES (?, ?, ?)");
      const amounts: number[] = [], wallet: number[] = [], site: number[] = [], calls: number[] = [];
      const wallets = new Map<string, number>(), sites = new Map<string, number>(), perWallet = new Map<number, number>();
      const number = (m: Map<string, number>, k: string) => m.get(k) ?? (m.set(k, m.size), m.size - 1);
      for (const pages of catalogs) {
        for await (const page of pages) {
          db.exec("BEGIN");
          for (const l of page) {
            if (amounts.length >= MAX_LISTINGS) break;
            const w = number(wallets, l.payTo), n = perWallet.get(w) ?? 0;
            if (n >= MAX_PER_WALLET || !put.run(amounts.length, l.url, JSON.stringify(l)).changes) continue;
            perWallet.set(w, n + 1);
            amounts.push(l.amount);
            wallet.push(w);
            site.push(number(sites, sellerKey(hostOf(l.url))));
            calls.push((l.calls ?? 0) + 0.01);
          }
          db.exec("COMMIT");
          this.#room();
          await pause?.();
        }
      }
      if (!amounts.length || (amounts.length < this.size / 2 && this.#now() - this.builtAt < SHRUNK_FOR)) throw new Error(`only ${amounts.length} listings (${this.size} before): the old copy stays`);
      // How much of a wallet's sales are this site's. Anyone can list an address that is paid to somebody else's wallet; the record of that
      // wallet belongs to the site it was listed with first. Between sites listed with it from the same day on it is shared out by their calls.
      // (A seller who moves to a new domain has a record there once the old listings are gone.)
      const pair = (i: number) => wallet[i]! * 1_000_003 + site[i]!;
      const firstSeen = this.#noteListed([...wallets.keys()], [...sites.keys()], new Map(amounts.map((_, i) => [pair(i), [wallet[i]!, site[i]!]])));
      const since = Uint32Array.from(amounts, (_, i) => firstSeen.get(pair(i))!), old = this.#now() - NEW_FOR;
      const from = new Map<number, number>(); // since when each wallet has been listed at all
      since.forEach((t, i) => from.set(wallet[i]!, Math.min(t, from.get(wallet[i]!) ?? Infinity)));
      const ofWallet = new Float64Array(wallets.size), ofPair = new Map<number, number>();
      calls.forEach((c, i) => {
        if (since[i]! > old || since[i]! > from.get(wallet[i]!)!) return;
        ofWallet[wallet[i]!]! += c;
        ofPair.set(pair(i), (ofPair.get(pair(i)) ?? 0) + c);
      });
      const share = Float32Array.from(amounts, (_, i) => (ofWallet[wallet[i]!]! ? (ofPair.get(pair(i)) ?? 0) / ofWallet[wallet[i]!]! : NO_RECORD));
      const rows = db.prepare("SELECT body FROM listings ORDER BY id");
      const each = function* () {
        for (const r of rows.iterate() as Iterable<{ body: string }>) yield JSON.parse(r.body) as Listing;
      };
      const engine = await buildEngine(amounts.length, each(), (id) => wallet[id]!, this.#model, pause);
      const meta: Meta = { version: VERSION, dims: this.#model.dims, engine, amounts: Float64Array.from(amounts), wallet: Uint32Array.from(wallet), site: Uint32Array.from(site), wallets: [...wallets.keys()], sites: [...sites.keys()], share, since, builtAt: this.#now() };
      db.prepare("INSERT INTO meta (body) VALUES (?)").run(serialize(meta));
      db.close();
    } catch (err) {
      if (db.isOpen) db.close();
      rmSync(path, { force: true });
      throw err;
    }
    this.#loaded?.db.close();
    this.#loaded = undefined;
    renameSync(path, join(this.#dir, "listings.db"));
    this.#load();
    this.#kv("tries", '{"n":0,"at":0}');
    this.weigh();
    return this.size;
  }

  /** Writes down which wallets are listed at which sites today; since when, by the same keys. */
  #noteListed(wallets: readonly string[], sites: readonly string[], pairs: ReadonlyMap<number, readonly number[]>): Map<number, number> {
    const now = this.#now(), first = !this.#state.prepare("SELECT 1 FROM listed LIMIT 1").get();
    const put = this.#state.prepare("INSERT INTO listed (address, site, first_seen, last_seen) VALUES (?, ?, ?, ?) ON CONFLICT (address, site) DO UPDATE SET last_seen = excluded.last_seen RETURNING first_seen");
    const out = new Map<number, number>();
    this.#state.exec("BEGIN");
    try {
      // The first copy can't tell who is new.
      for (const [key, [w, s]] of pairs) out.set(key, (put.get(wallets[w!]!, sites[s!]!, first ? 0 : now, now) as { first_seen: number }).first_seen);
      this.#state.prepare("DELETE FROM listed WHERE last_seen < ?").run(now - FORGET);
      this.#state.exec("COMMIT");
    } catch (err) {
      this.#state.exec("ROLLBACK");
      throw err;
    }
    return out;
  }

  #load(): void {
    const path = join(this.#dir, "listings.db");
    if (!existsSync(path)) return;
    writeFileSync(this.#mark, "");
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const m = deserialize((db.prepare("SELECT body FROM meta").get() as { body: Uint8Array }).body) as Meta;
      if (m.version < 1 || m.version > VERSION || m.dims !== this.#model.dims || m.engine.size !== m.amounts.length) throw new Error("another version");
      this.#loaded = {
        db, engine: new Engine(m.engine, this.#model), get: db.prepare("SELECT body FROM listings WHERE id = ?"), byUrl: db.prepare("SELECT id FROM listings WHERE url = ?"),
        amounts: m.amounts, wallet: m.wallet, site: m.site, wallets: m.wallets, sites: m.sites, share: m.share, since: m.since, began: m.since.reduce((a, t) => Math.min(a, t), Infinity), builtAt: m.builtAt, old: m.version !== VERSION,
      };
    } catch (err) {
      db.close();
      throw err;
    } finally {
      rmSync(this.#mark, { force: true });
    }
  }

  // ── Payments ──────────────────────────────────────────────────────────────

  /**
   * Reads the payments up to the head of the chain, at most `stretches` of `chunk` blocks in one go. Returns how many blocks are left.
   * Starts WINDOW days back.
   */
  async readChain(o: { rpc: Rpc; usdc: string; chunk: number; stretches?: number; pause?: () => Promise<void> }): Promise<number> {
    const x = this.#loaded;
    if (!x) return 0;
    const head = Number(await o.rpc("eth_blockNumber", [])) - 30, now = this.#now(); // a minute deep: no reorganisation to undo
    if (!Number.isSafeInteger(head)) throw new Error("the RPC gave no block number");
    const oldest = Math.max(0, head - (WINDOW * DAY) / BLOCK_SECONDS);
    let next = Math.max(oldest, Number(this.#kv("next") ?? 0));
    const dayOf = (block: number) => Math.floor((now - (head - block) * BLOCK_SECONDS) / DAY);
    this.#room();
    // A purchase costs what is listed. More than the dearest listing of that wallet is something else (savings, a refund, a deposit), and so is
    // far less than the cheapest one.
    const prices = new Map<string, [least: number, most: number]>();
    x.wallet.forEach((w, id) => {
      if (x.share[id]! === 0) return; // someone else's page: its price says nothing about this wallet's sales
      const [a, b] = prices.get(x.wallets[w]!) ?? [Infinity, 0], price = x.amounts[id]!;
      prices.set(x.wallets[w]!, [Math.min(a, price / 4), Math.min(MOST_FOR_A_CALL, Math.max(b, price))]);
    });
    for (const a of this.#anchors) if (!prices.has(a)) prices.set(a, [0, MOST_FOR_A_CALL]); // not in the catalog today
    prices.delete("0x0000000000000000000000000000000000000000");
    const counts = (to: string, amount: number) => amount >= prices.get(to)![0] && amount <= prices.get(to)![1];
    const busyUntil = new Map((JSON.parse(this.#kv("busy") ?? "[]") as [string, number][]).filter(([, until]) => until > now));
    const busy = new Set(busyUntil.keys()), anchors = new Set(this.#anchors);
    const person = this.#state.prepare("INSERT INTO people (address) VALUES (?) ON CONFLICT (address) DO UPDATE SET address = excluded.address RETURNING id");
    const add = this.#state.prepare("INSERT INTO moves (day, buyer, seller, paid, n) VALUES (?, ?, ?, ?, ?) ON CONFLICT (day, buyer, seller) DO UPDATE SET paid = paid + excluded.paid, n = n + excluded.n");
    for (let i = 0; i < (o.stretches ?? 20) && next <= head; i++) {
      const to = Math.min(head, next + o.chunk - 1);
      // Written down before each stretch: one at which the process has died three times is left out.
      const tried = JSON.parse(this.#kv("reading") ?? "{}") as { next?: number; n?: number }, n = tried.next === next ? tried.n! + 1 : 1;
      this.#kv("reading", JSON.stringify({ next, n }));
      if (n > 3) {
        this.#kv("next", String((next = to + 1)));
        continue;
      }
      const moves = await readMoves({ rpc: o.rpc, usdc: o.usdc, wallets: [...prices.keys()], busy, full: anchors, from: next, to, counts }).catch((err: Error) => {
        this.#kv("reading", "{}"); // the RPC failed, nobody died
        throw err;
      });
      for (const w of busy) if (!busyUntil.has(w)) busyUntil.set(w, now + BUSY_FOR);
      const ids = new Map<string, number>();
      const id = (a: string) => ids.get(a) ?? (ids.set(a, (person.get(a) as { id: number }).id), ids.get(a)!);
      this.#state.exec("BEGIN");
      try {
        for (const m of moves) {
          if (m.from === m.to) continue;
          add.run(dayOf(m.block), id(m.from), id(m.to), Math.round(m.amount * m.times), m.times);
        }
        this.#kv("next", String(to + 1));
        this.#kv("reading", "{}");
        this.#kv("until", String(now - (head - to) * BLOCK_SECONDS));
        this.#kv("busy", JSON.stringify([...busyUntil]));
        this.#state.exec("COMMIT");
      } catch (err) {
        this.#state.exec("ROLLBACK");
        throw err;
      }
      next = to + 1;
      await o.pause?.();
    }
    if (next > head) {
      this.#state.prepare("DELETE FROM moves WHERE day < ?").run(Math.floor(now / DAY) - WINDOW);
      this.#state.exec("DELETE FROM people WHERE id NOT IN (SELECT buyer FROM moves UNION SELECT seller FROM moves)");
    }
    this.weigh();
    return Math.max(0, head - next + 1);
  }

  /** Works out every seller's support again. Where nobody paid an anchor nobody has any, and the fit alone decides. */
  weigh(): void {
    this.#support = new Map();
    const people = new Map((this.#state.prepare("SELECT address, id FROM people").all() as { address: string; id: number }[]).map((r) => [r.id, r.address]));
    if (!people.size) return;
    const rows = this.#state.prepare("SELECT buyer, seller, SUM(paid) AS paid, COUNT(*) AS days FROM moves WHERE day >= ? GROUP BY buyer, seller").all(Math.floor(this.#now() / DAY) - WINDOW) as { buyer: number; seller: number; paid: number; days: number }[];
    const buyers = new Map<number, number>(), sellers = new Map<number, number>();
    const number = (m: Map<number, number>, k: number) => m.get(k) ?? (m.set(k, m.size), m.size - 1);
    const purchases: Purchase[] = rows.map((r) => ({ buyer: number(buyers, r.buyer), seller: number(sellers, r.seller), paid: r.paid / 1e6, days: r.days }));
    const anchors = new Set(this.#anchors);
    const start = new Set([...sellers].filter(([id]) => anchors.has(people.get(id)!)).map(([, i]) => i));
    const support = supportOf(purchases, sellers.size, buyers.size, start);
    for (const [id, i] of sellers) {
      if (support[i]!.support > 0) this.#support.set(people.get(id)!, support[i]!);
    }
  }

  /** What Allotr's own accounts got, by site. */
  setExperience(rows: readonly (Experience & { site: string })[]): void {
    this.#experience = new Map(rows.map(({ site, ...e }) => [site, e]));
  }

  /** Who sells at this address (without its query)? `payTo`: the wallet it asks for money at. */
  shop(url: string, payTo: string): Shop {
    const x = this.#loaded;
    if (!x) throw new Error("the catalog hasn't been read yet");
    const host = hostOf(url), site = x.sites.indexOf(sellerKey(host));
    if (site < 0) return { wallets: [] };
    const read = (id: number) => JSON.parse((x.get.get(id) as { body: string }).body) as Listing;
    const ids: number[] = [];
    x.site.forEach((s, id) => s === site && ids.length < MOST_OF_A_SITE && ids.push(id));
    const exact = (x.byUrl.get(url) as { id: number } | undefined)?.id;
    let listing = exact === undefined ? undefined : read(exact);
    const wallets = new Set<string>(), pages: { l: Listing; since: number }[] = [];
    if (!listing) {
      const path = new URL(url).pathname;
      for (const id of ids) {
        const l = read(id);
        if (hostOf(l.url) !== host) continue;
        wallets.add(l.payTo);
        pages.push({ l, since: x.since[id]! });
        if (follows(path, new URL(l.url).pathname)) {
          listing = l;
          break;
        }
      }
    }
    if (listing) return { wallets: [listing.payTo], listing: { url: listing.url, method: listing.method, amount: listing.amount } };
    if (!wallets.size) return { wallets: [] };
    if (wallets.has(payTo.toLowerCase())) return { wallets: [payTo.toLowerCase()] };
    const one = new Map<string, Listing>(); // a template ("/:name") is no page that can be asked
    const long = new Set<Listing>(), old = this.#now() - LONG;
    for (const p of pages.sort((a, b) => a.since - b.since)) if (!one.has(p.l.payTo) && !p.l.url.includes("/:")) {
      one.set(p.l.payTo, p.l);
      if (p.since < old) long.add(p.l);
    }
    return { wallets: [...wallets].slice(0, 200), others: [...one.values()].slice(0, 3).map((l) => ({ url: l.url, method: l.method, payTo: l.payTo, ...(long.has(l) && { long: true as const }) })) };
  }

  // ── Questions ─────────────────────────────────────────────────────────────

  /**
   * `second`: URLs another search gave for the same question, best first. `without`: URLs, wallets and hosts ("host:x.com", lower case) that
   * must not be shown, e.g. because they didn't answer a moment ago. `shaky`: sites where an address didn't answer; the one shown next is
   * one that has been called more, as far as it fits, because anyone can list dead addresses at someone else's site. `proven`: of sellers
   * without a record only these URLs, because others didn't answer again and again.
   */
  answer(asked: string, places: number, o: { second?: readonly string[]; without?: readonly string[]; shaky?: readonly string[]; proven?: readonly string[] } = {}): Answer {
    const x = this.#loaded;
    if (!x || x.old) throw new Error("the catalog hasn't been read yet");
    const question = x.engine.spelled(asked);
    const idOf = (u: string) => (x.byUrl.get(u) as { id: number } | undefined)?.id ?? [];
    const hidden = new Set(o.without ?? []), hiddenIds = new Set([...hidden].filter((h) => h.startsWith("https://")).flatMap(idOf));
    const second = (o.second ?? []).flatMap(idOf);
    const read = new Map<number, Listing>();
    const listing = (id: number) => read.get(id) ?? (read.set(id, JSON.parse((x.get.get(id) as { body: string }).body) as Listing), read.get(id)!);
    const siteOf = (id: number) => x.sites[x.site[id]!]!;
    const support = (id: number): Support | undefined => {
      const s = this.#support.get(x.wallets[x.wallet[id]!]!), part = x.share[id]!;
      return s && part > 0 ? { support: s.support * part, buyers: Math.round(s.buyers * part), returned: Math.round(s.returned * part) } : undefined;
    };
    const hosts = [...hidden].some((h) => h.startsWith("host:"));
    const young = (id: number) => x.since[id]! > x.began && x.since[id]! > x.builtAt - NEW_FOR;
    const hiddenListing = (id: number) => hidden.size > 0 && (hiddenIds.has(id) || hidden.has(x.wallets[x.wallet[id]!]!) || (hosts && hidden.has(`host:${hostOf(listing(id).url)}`)));
    let found = x.engine.search(question, DEPTH, this.#reader ? second.slice(0, CLOSER.second) : []).filter((m) => !hiddenListing(m.id));
    if (o.proven) {
      const answered = new Set(o.proven.flatMap(idOf));
      found = found.filter((m) => answered.has(m.id) || known(support(m.id)));
    }
    // A page that was called is there; more than a few calls say nothing about whether it answers this question.
    const worth = (m: Match) => chanceOf(m) * (1 + Math.log2(1 + Math.min(3, listing(m.id).calls ?? 0)));
    const only = (s: string, n: number) => {
      const its = new Set(found.filter((m) => siteOf(m.id) === s).sort((a, b) => worth(b) - worth(a)).slice(0, n));
      found = found.filter((m) => its.has(m) || siteOf(m.id) !== s);
    };
    const shaky = new Set(o.shaky);
    for (const s of shaky) only(s, this.#reader ? CLOSER.shaky : 1);
    if (this.#reader) found = this.#closer(question, found, second.slice(0, CLOSER.second), { listing, worth, young, known: (id) => known(support(id)), shaky: (id) => shaky.has(siteOf(id)) });
    if (this.#reader) for (const s of shaky) only(s, 1); // now that they have been read
    const order = (few: readonly Match[]) => rank(question, few, { listing, support, rarity: (t) => x.engine.rarity(t), alike: (a, b) => x.engine.alike(a, b), borrowed: (id) => x.share[id]! >= 0 && x.share[id]! < BORROWED, since: (id) => x.since[id]!, young, experience: (id) => this.#experience.get(siteOf(id)) }, places, question === asked ? second : second.filter((id) => known(support(id)) && !x.engine.slipped(asked, id))); // asked with a slip of the pen, the other engine finds whoever lists the slip, be it where our copy doesn't show it
    let ranked = order(found);
    // Nothing of ours answers it, most likely because it isn't English: then the other engine's results, as a guess.
    const guess = !ranked.length && !o.proven;
    if (guess) ranked = order(second.filter((id) => !hiddenListing(id) && !shaky.has(siteOf(id))).slice(0, CLOSER.second).map((id, i) => ({ id, words: 0, meaning: 0, fit: GUESSED - i / 1000 })));
    return {
      ...(question === asked ? {} : { question }),
      fits: !guess && ranked.some((r) => r.chance >= FAIR),
      offers: ranked.map((r) => ({ listing: listing(r.id), site: siteOf(r.id), known: r.known, much: r.known && support(r.id)!.support >= MUCH, owner: r.owner })),
    };
  }

  /** Has the reading model read the best of `found` and what the other engine gave. Only those go on. */
  #closer(question: string, found: readonly Match[], second: readonly number[], of: { listing: (id: number) => Listing; worth: (m: Match) => number; known: (id: number) => boolean; young: (id: number) => boolean; shaky: (id: number) => boolean }): Match[] {
    const wording = wordingsOf(question).join(", "), at = `${this.builtAt} ${wording}`;
    // The same question comes again at once, without the results that didn't answer (service.ts).
    if (this.#read?.at !== at) this.#read = { at, scores: new Map() };
    const scores = this.#read.scores, others = new Set(second), taken = new Map<string, number>(), best: Match[] = [], few: Match[] = [];
    const { wallet, site, since, engine } = this.#loaded!;
    // Who is behind it: the wallet and the site, since anybody can list a page with somebody else's wallet. Without a record the site alone: a new
    // wallet costs nothing.
    const sellerOf = (id: number) => (of.known(id) ? `${wallet[id]} ${site[id]}` : `${site[id]}`);
    const pages = new Map<string, Match[]>();
    for (const m of found) if (of.known(m.id)) pages.set(sellerOf(m.id), [...(pages.get(sellerOf(m.id)) ?? []), m]);
    let strangers = 0, young = 0;
    const take = (m: Match, by: string) => {
      taken.set(by, (taken.get(by) ?? 0) + 1);
      best.push(m);
    };
    for (const [i, m] of found.entries()) {
      const full = best.length >= CLOSER.listings;
      if (i >= CLOSER.copies && full) break;
      const stranger = !of.known(m.id), by = sellerOf(m.id);
      const room = !full && (taken.get(by) ?? 0) < CLOSER.each && !(stranger && (strangers >= CLOSER.strangers || (young >= CLOSER.young && of.young(m.id))));
      if (!room && i >= CLOSER.copies) continue;
      // Of copies the one listed longest (then the one called more) is read, as in rank.ts, wherever it stands: else a few copies with the
      // question's words would push the original out.
      const twin = best.findIndex((b) => wallet[b.id] !== wallet[m.id] && engine.alike(b.id, m.id) >= LIMITS.rank.copy);
      if (twin >= 0) {
        const t = best[twin]!;
        if ((since[t.id]! - since[m.id]! || (of.listing(m.id).calls ?? 0) - (of.listing(t.id).calls ?? 0)) > 0) best[twin] = m;
        continue;
      }
      if (!room) continue;
      take(m, by);
      if (stranger) {
        strangers++;
        if (of.young(m.id)) young++;
      } else if (taken.get(by) === 1) {
        // Anybody can also list made-up pages at a known seller's own address. So its second place goes to the page that is used.
        const used = pages.get(by)!.slice(1, 60).reduce<Match | undefined>((a, p) => (!a || of.worth(p) > of.worth(a) ? p : a), undefined);
        if (used && best.length < CLOSER.listings) take(used, by);
      }
    }
    const mine = new Set(best);
    for (const m of [...best, ...found.filter((m) => !mine.has(m) && (others.has(m.id) || of.shaky(m.id)))]) {
      const read = scores.get(m.id) ?? this.#reader!.read(wording, of.listing(m.id));
      if (read === undefined) return [...found]; // no word of the question is known
      scores.set(m.id, read);
      few.push({ ...m, read });
    }
    return few;
  }
}

/** Is this path one of those a listing stands for? "/city/paris" is of "/city/:name" and "/city/{name}". */
function follows(path: string, listed: string): boolean {
  let b: string[];
  try {
    b = decodeURIComponent(listed.replace(/%(?![0-9a-f]{2})/gi, "%25")).split("/");
  } catch {
    return false; // "%ff" alone is no letter
  }
  const a = path.split("/");
  return a.length === b.length && b.some((p) => PART.test(p)) && b.every((p, i) => (PART.test(p) ? !!a[i] : p === a[i]));
}
const PART = /^(?::.+|\{.+\}|\[.+\])$/;
