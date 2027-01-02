// The signer's own book: what it signed, how much may still go out, and whether it is locked.
//
// The server that asks for signatures may one day not be ours any more. So nothing here depends on what it says: the amounts come from
// the messages that are signed, who a grant belongs to and what came out of it is read from the chain, and the book itself can only be
// changed by asking for signatures. Raising a limit or opening the lock takes a signature of the owner's wallet (owner.ts).
//
// Money that goes out counts in two pools, each per hour and per day (rolling):
//   all   everything paid to anybody
//   new   what goes to addresses that aren't established yet: paid by too few agents, or not for long enough. A thief's address
//         is one of these. Payments count here as having been made only once the chain says so. Agents that only just turned up share
//         a part of this pool.
// Of each pool one agent gets a part at most, and the end of it is kept for agents that pay little, so that somebody
// who pays themselves in circles with a handful of accounts doesn't stop everybody else.
// Signatures nobody used give their room in the pools back, but not what they took of the agent's own part: otherwise a few accounts could
// keep a pool full all day with payments that never happen.
// Fees to our own addresses have a limit of their own: nobody could keep them, but somebody could burn users' money with them. Only what the
// server marks as one is a fee; anybody can name our address in an offer, and such a payment counts like every other.
// At the end of a pool payments are refused until time has passed. That does NOT lock anything: otherwise anybody could stop everybody by
// paying themselves in circles. Locked is what the server asks for (the security engine), or what the signer does by itself when it is
// asked for something an honest server never asks for (`alarm`).
//
// A refund goes to the owner of a grant. It is limited by what that owner's grants to this agent ever paid out, less what already went
// back: so a stranger who gives an agent a grant of their own can't take more out than they put in.
//
// It also keeps who looked at a customer's spending history, and why (`looked`): the server has the history and the key to it, so a list kept
// there could be changed by whoever looks. Here lines are only ever added, and each look by command is written to the owner at once.
//
// And it keeps, for every grant it ever signed a top-up of, a signature that ends it (`kept`). Ending grants then needs neither the server nor
// the agents' keys: the owner of this service can send them from their own wallet (owner.ts, "revokes").
//
// The numbers are in limits.ts.

import type { Address, Hex } from "viem";
import type { Known } from "selflatch/parts";
import { plainNonce, Refused, WHILE_LOCKED, type Ask, type Kind } from "./asks.ts";
import { DEFAULT_LIMITS, RULES, WATCH } from "./limits.ts";

/** SQLite, the way both a Durable Object and node:sqlite can offer it. */
export type Sql = { all(q: string, ...p: (string | number)[]): Record<string, unknown>[]; run(q: string, ...p: (string | number)[]): void; tx<T>(fn: () => T): T };

export type GrantFacts = { owner: Address; agent: Address; token: Address; parent: number; spent: number; expiry: number; left: number; revoked?: boolean }; // left: of its limit
export type ChainFacts = {
  grants(ids: number[]): Promise<(GrantFacts | null)[]>;
  /** Which of these wallets were signed over to a contract (EIP-7702)? */
  signedOver(agents: Address[]): Promise<boolean[]>;
  /** Were these transfer signatures used? `at`: the time of the block that says so. */
  used(a: { agent: Address; nonce: Hex }[]): Promise<{ at: number; used: boolean[] }>;
  /** The numbers of those that were canceled since then (unix seconds), in small letters. Only so much at once: the answer says which blocks were
      searched by now (`all`: every one), and the next call goes on from there. */
  canceled(a: { agent: Address; nonce: Hex }[], since: number, done?: readonly Span[]): Promise<{ off: Set<string>; done: Span[]; all: boolean }>;
  /** USDC of each wallet. */
  balances(wallets: Address[]): Promise<number[]>;
};

/** From this block to that one, both included. */
export type Span = [number, number];

/** µUSDC, but for the two shares (percent of the `new` pool). */
export type Limits = { allHour: number; allDay: number; newHour: number; newDay: number; agentShare: number; freshShare: number };
export const LIMIT_KEYS = ["allHour", "allDay", "newHour", "newDay", "agentShare", "freshShare"] as const satisfies readonly (keyof Limits)[];

export function limitProblem(l: Limits): string | undefined {
  for (const k of LIMIT_KEYS) if (!Number.isSafeInteger(l[k]) || l[k] < 0 || l[k] > 1_000_000_000_000) return `${k} must be a whole number`;
  if (l.agentShare > 100 || l.freshShare > 100) return "a share is at most 100 percent";
  if (l.newHour > l.allHour || l.newDay > l.allDay) return "the limit for new addresses can't be above the one for everybody";
  return undefined;
}

/** `theft`: something happened on the chain that only somebody with the agents' keys can have done (eye.ts). */
export type Lock = { at: number; why: string; by: "server" | "signer" | "owner"; theft?: true };
/** `keep`: no signature that ends this grant is kept here yet, or it runs out soon. */
export type Verdict = { ok: true; keep?: number } | { ok: false; code: string; message: string };
/** `by`: "command" asked for a whole history (scripts/history.ts), "panel" saw on the admin page who bought from a suspicious seller. */
export type Look = { id: string; by: "command" | "panel"; who: string; what: string; why: string };
export type LookRow = Omit<Look, "id"> & { seq: number; at: number };
/** A signature that ends a grant, good for a year: with it anybody can end it, without the agent's key and without the server. */
export type Kept = { grant: number; agent: string; nonce: string; until: number; signature: string };
export type SignedRow = { seq: number; agent: string; nonce: string; kind: string; to: string; amount: number; at: number };

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS signed (seq INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, nonce TEXT NOT NULL, kind TEXT NOT NULL, digest TEXT NOT NULL,
     payee TEXT NOT NULL, amount INTEGER NOT NULL, at INTEGER NOT NULL, until INTEGER NOT NULL, scopes TEXT NOT NULL, open INTEGER NOT NULL)`,
  "CREATE UNIQUE INDEX IF NOT EXISTS signed_once ON signed (agent, nonce)",
  "CREATE INDEX IF NOT EXISTS signed_open ON signed (until) WHERE open = 1",
  "CREATE INDEX IF NOT EXISTS signed_ends ON signed (at) WHERE kind IN ('revoke', 'recall')",
  "CREATE TABLE IF NOT EXISTS used (scope TEXT NOT NULL, slot INTEGER NOT NULL, amount INTEGER NOT NULL, PRIMARY KEY (scope, slot)) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS agents (agent TEXT PRIMARY KEY, first_at INTEGER NOT NULL) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS payees (payee TEXT PRIMARY KEY, first_at INTEGER NOT NULL, agents TEXT NOT NULL, ok INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID", // agents: the first of those that paid it, each with the number of its payment; ok: the chain has enough of them
  "CREATE TABLE IF NOT EXISTS grants (id INTEGER PRIMARY KEY, agent TEXT NOT NULL, owner TEXT NOT NULL, spent INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS grants_of ON grants (agent, owner)",
  "CREATE TABLE IF NOT EXISTS refunds (agent TEXT NOT NULL, owner TEXT NOT NULL, total INTEGER NOT NULL, PRIMARY KEY (agent, owner)) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS kept (grantid INTEGER NOT NULL, agent TEXT NOT NULL, nonce TEXT NOT NULL, until INTEGER NOT NULL, signature TEXT NOT NULL, PRIMARY KEY (grantid, agent)) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS looks (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, at INTEGER NOT NULL, by TEXT NOT NULL, who TEXT NOT NULL, what TEXT NOT NULL, why TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID",
];

const SLOT = 300, HOUR = 3_600, DAY = 86_400;
const GB = 1e9, BIG = { told: 1 * GB, full: 6 * GB, tight: 7 * GB }; // a Durable Object holds 10 GB. The rest is for what has to go on: locking, ending grants, bringing money home
const { known: KNOWN, small: SMALL, fees: FEES, deposits: DEPOSITS, agents: AGENTS } = RULES;
const SETTLE = WATCH.quiet; // the longest signature the server could have made itself is over by then
const ENDS = new Set<Kind>(["revoke", "recall", "plain"]); // these end something: no money goes anywhere
/** How long a signature stays in the list. */
export const KEEP = 14 * DAY;
const DUST = 1_000; // µUSDC: moving less costs more than it is
const GRACE = 120; // a signature's time is over this long before it is asked whether it was used: the chain's clock isn't ours
const RELEASE_AT_ONCE = 200;
const LOOKS_PER_DAY = { command: 50, panel: 500 }; // each one by command is an email
const KEEP_FOR = 400 * DAY, KEEP_ANEW = 200 * DAY; // how long a kept signature is good for, and with how much of it left it is made again
const words = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, max) : "");
const lc = (a: string) => a.toLowerCase();
const usdc = (n: number) => `${(n / 1e6).toFixed(2)} USDC`;

type Pool = "new" | "all" | "fees";

export class Book {
  readonly #sql: Sql;
  readonly #chain: ChainFacts;
  readonly #usdc: string;
  readonly #now: () => number;
  readonly #alert: (subject: string, text: string, urgent?: boolean) => void;
  readonly #size: () => number;
  #prunedAt = 0;
  #lookAgainAt = 0;
  #confirmAgainAt = 0;

  constructor(o: { sql: Sql; chain: ChainFacts; usdc: Address; now?: () => number; alert: (subject: string, text: string, urgent?: boolean) => void; /** Bytes this book takes up. */ size?: () => number }) {
    this.#sql = o.sql;
    this.#size = o.size ?? (() => 0);
    this.#chain = o.chain;
    this.#usdc = lc(o.usdc);
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.#alert = o.alert;
    for (const s of SCHEMA) o.sql.run(s);
    // Every amount that was signed under one number, if it was more than one (a refund asked for again)
    if (!o.sql.all("PRAGMA table_info(signed)").some((c) => c.name === "amounts")) o.sql.run("ALTER TABLE signed ADD COLUMN amounts TEXT");
    // 1: given up after a theft, somebody else has its key. 2: brought in by the server, and nothing of it was signed here yet
    if (!o.sql.all("PRAGMA table_info(agents)").some((c) => c.name === "old")) o.sql.run("ALTER TABLE agents ADD COLUMN old INTEGER NOT NULL DEFAULT 0");
    // Of those with 2: from when on they count. What the server itself signed just before it moved over may still be cashed until then
    if (!o.sql.all("PRAGMA table_info(agents)").some((c) => c.name === "sure")) o.sql.run("ALTER TABLE agents ADD COLUMN sure INTEGER NOT NULL DEFAULT 0");
    // Written by this code or a newer one. Older code doesn't set it, and doesn't write down all a later one needs to know
    if (!o.sql.all("PRAGMA table_info(signed)").some((c) => c.name === "v")) o.sql.run("ALTER TABLE signed ADD COLUMN v INTEGER");
  }

  // ── Settings ────────────────────────────────────────────────────────

  #kv(key: string): string | undefined {
    return this.#sql.all("SELECT value FROM kv WHERE key = ?", key)[0]?.value as string | undefined;
  }
  #set(key: string, value: string | undefined) {
    if (value === undefined) this.#sql.run("DELETE FROM kv WHERE key = ?", key);
    else this.#sql.run("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value);
  }

  limits(): Limits {
    const v = this.#kv("limits");
    return v ? { ...DEFAULT_LIMITS, ...(JSON.parse(v) as Partial<Limits>) } : DEFAULT_LIMITS;
  }
  setLimits(l: Limits): void {
    const problem = limitProblem(l);
    if (problem) throw new Refused("bad_request", problem);
    this.#set("limits", JSON.stringify(Object.fromEntries(LIMIT_KEYS.map((k) => [k, l[k]]))));
    for (const p of ["new", "all"]) for (const w of ["h", "d"]) this.#set(`told:${p}:${w}`, undefined);
  }

  #unwritten: Lock | undefined; // the book was full or broken when it had to lock: then it holds as long as this process
  locked(): Lock | undefined {
    const v = this.#kv("lock"), written = v ? (JSON.parse(v) as Lock) : undefined, here = this.#unwritten;
    return here && (!written || (here.theft && !written.theft)) ? here : written;
  }
  /** The first reason stays. */
  lock(why: string, by: Lock["by"], theft = false): Lock {
    const was = this.locked();
    if (was && (was.theft || !theft)) return (this.written(), was);
    const l: Lock = { at: this.#now(), why: why.slice(0, 500), by, ...(theft ? { theft } : {}) };
    this.#unwritten = l;
    this.written();
    if (theft) {
      this.#alert("Anahtarlar çalınmış, imza servisi kendini kilitledi", [
        "Bir agent cüzdanında bizim imzalamadığımız bir işlem oldu. Bunu ancak anahtarı elinde tutan biri yapabilir. İmza servisi bunu zincirde kendi gördü ve kilitlendi: ödeme ve para yükleme imzalanmıyor.",
        l.why,
        "Sunucu açıksa bir dakika içinde bunu duyar, izinleri iptal etmeye ve parayı sahiplerine göndermeye başlar. Sunucu cevap vermiyorsa imza servisinin sayfasını aç ve \"Bütün izinleri iptal et\" düğmesine bas: cüzdanından gönderilir, sunucuya ihtiyacı yoktur.",
        "Anahtarlar değişmeden kilidi açma (acil durum kâğıdı, bölüm A; docs/self-hosting.md).",
        "In English: something was signed with an agent's key that this signer never signed. Signing is locked. The server starts to end all grants within a minute; if it doesn't answer, do it from the signer's page.",
      ].join("\n\n"), true);
      return l;
    }
    this.#alert("Signing is LOCKED", `No payments and no top-ups are signed any more. Ending permissions and sending money back to its owners still works.\n\nWhy: ${l.why}\n\nIt stays like this until you open it with your wallet on the signer's page.`, true);
    return l;
  }
  /** Is the lock in the book, so that it holds after a restart too? Tries once more if it isn't. */
  written(): boolean {
    if (!this.#unwritten) return true;
    try {
      this.#set("lock", JSON.stringify(this.#unwritten));
      this.#unwritten = undefined;
      return true;
    } catch (e) {
      console.error(`!!! the lock couldn't be written down: ${(e as Error).name}`);
      return false;
    }
  }
  open(): void {
    this.#unwritten = undefined;
    this.#set("lock", undefined);
  }
  /** Every agent is given up (while it is locked no new one can have got any money): somebody else has the keys. Nothing but the way home is signed for them any more, and what the thief
      does with them later is told and locks nothing. Only the owner can say so (owner.ts): a server that isn't ours would blind the eye with it. */
  retire(): number {
    const n = this.agentCount();
    this.#sql.run("UPDATE agents SET old = 1 WHERE old <> 1");
    return n;
  }
  /** The keys went back to the server (scripts/signer-keys.ts, `back`): it signs by itself again, and that is no theft. Until they come here
      again and something is signed for them, what happens with them is only told. */
  handBack(): void {
    this.#sql.run("UPDATE agents SET old = 2, sure = 0 WHERE old = 0 OR old = 2");
  }

  /** The number the owner's next signed order has to carry; each works once. */
  orderNumber(): number {
    return Number(this.#kv("order") ?? "1");
  }
  useOrderNumber(n: number): boolean {
    if (n !== this.orderNumber()) return false;
    this.#set("order", String(n + 1));
    return true;
  }

  /** A refund the relay turned down is asked for again under the same number, with another amount or time: only one of the two can ever be used. */
  #replaces(a: Ask): { seq: number; amount: number; until: number } | undefined {
    const r = a.kind === "refund" ? this.#sql.all("SELECT seq, amount, until FROM signed WHERE agent = ? AND nonce = ? AND kind = 'refund' AND payee = ? AND digest <> ? AND open = 1", lc(a.agent), a.nonce, lc(a.to), a.digest)[0] : undefined;
    return r as { seq: number; amount: number; until: number } | undefined;
  }

  /**
   * Agents that were there before the signer: they aren't newcomers. Only in the week of the move; after that whoever has the server could
   * bring in new agents as old ones. And on its first day as many as there are: after that they count for the day like new ones, because each
   * is one more for the eye to look after.
   */
  adopted(agents: readonly string[]): void {
    const now = this.#now();
    this.#sql.tx(() => {
      if (!this.#kv("moved")) this.#set("moved", String(now));
      const since = now - Number(this.#kv("moved")) < 7 * DAY ? 0 : now;
      // Until something of it was signed here the server may still be signing with the key itself: its answer may have got lost
      const first = now - Number(this.#kv("moved")) < DAY;
      for (const a of new Set(agents.map(lc))) {
        if (this.#sql.all("SELECT 1 AS one FROM agents WHERE agent = ?", a).length) continue;
        if (!first && !this.#mayCome(now, true)) throw new Refused("limit", "too many new agents in one day: try again later");
        this.#sql.run("INSERT INTO agents (agent, first_at, old) VALUES (?, ?, 2)", a, since);
        if (!first) this.#newcomer(now, true);
      }
    });
  }

  // ── Deciding ────────────────────────────────────────────────────────

  /** May these be signed? What is allowed is in the book when this returns. */
  async decide(asks: readonly Ask[]): Promise<Verdict[]> {
    this.#prune();
    // Whatever refunds need from the chain is read in one go for all of them
    const missing = asks.filter((a) => a.kind === "refund" && !this.#enoughCameIn(a));
    const chainDown = missing.length > 0 && !(await this.#readGrants(missing.flatMap((a) => a.grants)).then(() => true, () => false));
    await this.#confirm(asks);
    // Nobody needs to make an ordinary wallet an ordinary one; a signature that says so never ends, and would look like a theft whenever it is used
    const plain = [...new Set(asks.filter((a) => a.kind === "plain").map((a) => a.agent))], over = plain.length ? await this.#chain.signedOver(plain).catch(() => undefined) : undefined;
    const full = this.#size() >= BIG.full;
    if (this.#size() >= BIG.told) this.#big();
    const out: Verdict[] = [];
    for (const a of asks) {
      if (a.kind === "plain" && !over?.[plain.indexOf(a.agent)]) out.push({ ok: false, ...(over ? { code: "plain", message: "this wallet isn't signed over to anybody" } : { code: "chain", message: "whether this wallet is signed over couldn't be read from the chain just now: try again" }) });
      else if (full && !WHILE_LOCKED.has(a.kind)) out.push({ ok: false, code: "full", message: "the signer's book is nearly full: no payments until its owner has looked" });
      else out.push(await this.#one(a, chainDown));
    }
    return out;
  }

  #big(): void {
    const now = this.#now();
    if (now - Number(this.#kv("told:big") ?? 0) < DAY) return;
    this.#set("told:big", String(now));
    this.#alert("İmza servisinin defteri büyüyor", `Defter ${(this.#size() / GB).toFixed(1)} GB oldu, ${BIG.full / GB} GB'ta yeni ödeme imzalanmaz. Bu kadar çok imzayı sen beklemiyorsan sunucuda başka biri olabilir.\n\nIn English: the signer's book has grown a lot. At ${BIG.full / GB} GB no more payments are signed.`, true);
  }

  async #one(a: Ask, chainDown: boolean): Promise<Verdict> {
    const take = (last: boolean) => this.#sql.tx(() => this.#take(a, last, chainDown)); // in one piece: nothing comes between looking and writing
    let r = take(false);
    if (r === "retry") {
      // Signatures nobody used don't count: a payment the seller never cashed, a refund the relay turned down
      await this.#release(a).catch(() => {});
      r = take(true);
    }
    return r === true ? { ok: true, ...(a.kind === "topup" && this.#unkept(a.grants[0]!, lc(a.agent)) ? { keep: a.grants[0]! } : {}) } : r === "retry" ? { ok: false, code: "limit", message: "no room" } : { ok: false, ...r };
  }

  #take(a: Ask, last: boolean, chainDown: boolean): true | "retry" | { code: string; message: string } {
    const agent = lc(a.agent), now = this.#now();
    const lock = this.locked();
    if (lock && !WHILE_LOCKED.has(a.kind)) return { code: "locked", message: "signing is locked: no payments until the owner of this service opens it" };
    const old = Number(this.#sql.all("SELECT old FROM agents WHERE agent = ?", agent)[0]?.old ?? 0);
    if (old === 1 && !WHILE_LOCKED.has(a.kind)) return { code: "retired", message: "this agent was given up after a theft: only what brings its money home is signed" };
    const before = this.#sql.all("SELECT digest FROM signed WHERE agent = ? AND nonce = ?", agent, a.nonce)[0];
    if (before?.digest === a.digest) return true;
    const again = before && this.#replaces(a);
    if (before && !(again && this.#enoughCameIn(a))) return { code: "nonce", message: "this single-use number was already signed for something else" };
    if (again) {
      const more = Math.max(0, a.amount - again.amount);
      this.#sql.run("UPDATE refunds SET total = total + ? WHERE agent = ? AND owner = ?", more, agent, lc(a.to));
      this.#sql.run("UPDATE signed SET digest = ?, amounts = COALESCE(amounts, amount) || ' ' || CAST(? AS INTEGER), amount = amount + ?, until = ?, open = 1 WHERE seq = ?", a.digest, a.amount, more, Math.max(a.until, again.until), again.seq);
      return true;
    }

    const full = this.#size() >= BIG.full;
    // Each takes up a line of the book for good: too many of next to nothing, and it couldn't write down a lock any more
    if (full && (a.kind === "fee" || a.kind === "refund") && Math.max(a.amount, a.fee) < DUST) return { code: "full", message: "the signer's book is nearly full: nothing this small until its owner has looked" };
    const fresh = !this.#sql.all("SELECT 1 AS one FROM agents WHERE agent = ?", agent).length;
    if (fresh && !ENDS.has(a.kind) && !(a.kind === "refund" && this.#enoughCameIn(a)) && !this.#mayCome(now, a.kind === "topup")) return { code: "limit", message: "too many new agents in one day: try again later" };
    let kind: Kind = a.kind;
    if (kind === "refund" && !this.#enoughCameIn(a)) {
      if (!last && !chainDown) return "retry";
      if (chainDown && (lock || old === 1 || full)) return { code: "chain", message: "whose money this is couldn't be read from the chain just now: try again" };
      if (lock) return { code: "locked", message: "signing is locked: only what came from this wallet can go back to it now" };
      // What isn't signed as a payment isn't signed as a refund that is none either
      if (old === 1) return { code: "retired", message: "this agent was given up after a theft: only what came from this wallet can go back to it" };
      if (full) return { code: "full", message: "the signer's book is nearly full: only what came from this wallet can go back to it now" };
      kind = "pay"; // more than this owner ever put in (somebody sent USDC to the agent, say): it counts like any payment
    }
    let scopes: string[] = [];
    const count = (amount: number) => {
      for (const s of scopes) this.#sql.run("INSERT INTO used (scope, slot, amount) VALUES (?, ?, ?) ON CONFLICT (scope, slot) DO UPDATE SET amount = amount + excluded.amount", s, Math.floor(now / SLOT), amount);
    };
    if (a.fee > 0) {
      scopes = ["fees", `fees:${agent}`];
      if (this.#used("fees", DAY, now) + a.fee > this.#feesPerDay() || this.#used(scopes[1]!, DAY, now) + a.fee > FEES.agent)
        return last ? this.#full({ code: "limit", message: "Allotr's own safety limit for fees is reached for today" }, now) : "retry";
      count(a.fee);
      this.#tell(now);
    }
    if (kind === "deposit") { // it stays the agent's own, but at Circle this eye can't see who takes it from there
      scopes = [`deposit:${agent}`];
      if (this.#used(scopes[0]!, DAY, now) + a.amount > DEPOSITS.agent) return { code: "limit", message: "Allotr's own safety limit for what one agent keeps at Circle is reached for today" };
      count(a.amount);
    }
    if (kind === "pay") {
      const r = this.#room(agent, lc(a.to), a.amount, now);
      if (!Array.isArray(r)) return last ? this.#full(r, now) : "retry";
      scopes = r;
      count(a.amount);
      if (a.onUsdc && a.amount >= KNOWN.least) this.#paid(lc(a.to), agent, a.nonce, now);
      this.#tell(now);
    }
    if (kind === "refund") this.#sql.run("INSERT INTO refunds (agent, owner, total) VALUES (?, ?, ?) ON CONFLICT (agent, owner) DO UPDATE SET total = total + excluded.total", agent, lc(a.to), a.amount);
    if (!ENDS.has(a.kind) && !this.#kv("moved")) this.#set("moved", String(now)); // in use: nobody begins the first day of a move (adopted) later
    if (!ENDS.has(a.kind)) { // one that only ends grants has no money to look after
      if (fresh) {
        this.#sql.run("INSERT INTO agents (agent, first_at) VALUES (?, ?)", agent, now);
        this.#newcomer(now, a.kind === "topup");
      }
    }
    if (old === 2 && !ENDS.has(a.kind)) this.#sql.run("UPDATE agents SET sure = ? WHERE agent = ? AND sure = 0", now + SETTLE, agent);
    this.#sql.run(
      "INSERT INTO signed (agent, nonce, kind, digest, payee, amount, at, until, scopes, open, v) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 2)",
      agent, a.nonce, kind, a.digest, lc(a.to), a.amount, now, a.until, scopes.join(" "), a.onUsdc ? 1 : 0,
    );
    return true;
  }

  /** Each agent is one more for the eye to look after. Thousands in a day is somebody making them: told, and at some point the end. */
  #newcomers(now: number): { at: number; n: number; odd?: number } {
    const day = JSON.parse(this.#kv("new:agents") ?? "null") as { at: number; n: number; odd?: number } | null;
    return day && now - day.at < DAY ? day : { at: now, n: 0 };
  }
  /** `filled`: it begins with a top-up, as everybody's does. One that begins by spending has got its money from elsewhere: that costs somebody
   *  who makes thousands next to nothing, so those get a quarter of the places at most. The others need a grant and a top-up each, with its fee. */
  #mayCome(now: number, filled: boolean): boolean {
    const { n, odd = 0 } = this.#newcomers(now);
    return n < AGENTS.most && (filled || odd < Math.ceil(AGENTS.most / 4));
  }
  #newcomer(now: number, filled: boolean): void {
    const day = this.#newcomers(now), n = day.n + 1, odd = (day.odd ?? 0) + (filled ? 0 : 1);
    this.#set("new:agents", JSON.stringify({ at: day.at, n, ...(odd ? { odd } : {}) }));
    if (n === AGENTS.told) this.#alert("Bir günde çok fazla yeni agent", `Son bir günde ${n} yeni agent için imza istendi. Bu kadar yeni kullanıcı beklemiyorsan sunucuda başka biri olabilir ya da biri yığınla hesap açıyor. ${AGENTS.most} olursa o gün yenileri reddedilir.\n\nIn English: signatures for ${n} new agents were asked for in one day.`, true);
  }

  // ── The pools ───────────────────────────────────────────────────────

  #used(scope: string, seconds: number, now: number): number {
    return Number(this.#sql.all("SELECT COALESCE(SUM(amount), 0) AS n FROM used WHERE scope = ? AND slot > ?", scope, Math.floor((now - seconds) / SLOT))[0]!.n);
  }

  #established(payee: string, now: number): boolean {
    const p = this.#sql.all("SELECT first_at, ok FROM payees WHERE payee = ?", payee)[0];
    return !!p && p.ok === 1 && now - Number(p.first_at) >= KNOWN.after;
  }

  /** Addresses that would be established now: did those payments really arrive? */
  async #confirm(asks: readonly Ask[]): Promise<void> {
    const now = this.#now();
    if (now < this.#confirmAgainAt) return;
    const due = [...new Set(asks.filter((a) => a.kind === "pay").map((a) => lc(a.to)))].flatMap((payee) => {
      const p = this.#sql.all("SELECT first_at, agents, ok FROM payees WHERE payee = ?", payee)[0];
      const paid = ((p?.agents as string | undefined) ?? "").split(" ").filter(Boolean);
      return p && p.ok === 0 && paid.length >= KNOWN.agents && now - Number(p.first_at) >= KNOWN.after ? [{ payee, paid }] : [];
    });
    if (!due.length) return;
    try {
      const { used } = await this.#chain.used(due.flatMap((d) => d.paid.map((x) => ({ agent: x.split(":")[0] as Address, nonce: x.split(":")[1] as Hex }))));
      let i = 0;
      this.#sql.tx(() => {
        for (const d of due) {
          const real = d.paid.filter(() => used[i++] === true);
          this.#sql.run("UPDATE payees SET agents = ?, ok = ? WHERE payee = ? AND ok = 0 AND agents = ?", real.join(" "), real.length >= KNOWN.agents ? 1 : 0, d.payee, d.paid.join(" "));
        }
      });
    } catch {
      this.#confirmAgainAt = this.#now() + 60; // until then they count as new
    }
  }

  /** The scopes this payment counts in, or why there is no room for it. */
  #room(agent: string, payee: string, amount: number, now: number): string[] | { code: string; message: string } {
    const l = this.limits(), mine = `mine:${agent}`, scopes = ["all", mine];
    const over = (scope: string, hour: number, day: number) => this.#used(scope, HOUR, now) + amount > hour || this.#used(scope, DAY, now) + amount > day;
    const part = this.#used(mine, DAY, now) + amount <= SMALL.below ? 1 : 1 - SMALL.percent / 100;
    const own = l.agentShare / 100;
    if (over("all", l.allHour * part, l.allDay * part) || over(mine, l.allHour * own, l.allDay * own)) return { code: "limit", message: "Allotr's own safety limit for all payments together is reached for now: try again later" };
    if (this.#established(payee, now)) return scopes;
    const first = Number(this.#sql.all("SELECT first_at FROM agents WHERE agent = ?", agent)[0]?.first_at ?? now);
    const parts: [string, number][] = [["new", 100 * part], [`agent:${agent}`, l.agentShare], ...(now - first < DAY ? [["fresh", l.freshShare * part] as [string, number]] : [])];
    for (const [scope, share] of parts)
      if (over(scope, (l.newHour * share) / 100, (l.newDay * share) / 100))
        return { code: "limit", message: "Allotr's own safety limit for payments to addresses it doesn't know yet is reached for now: try again later" };
    return [...scopes, ...parts.map(([s]) => s)];
  }

  #paid(payee: string, agent: string, nonce: Hex, now: number) {
    if (now - Number(this.#sql.all("SELECT first_at FROM agents WHERE agent = ?", agent)[0]?.first_at ?? now) < KNOWN.after) return;
    const p = this.#sql.all("SELECT agents FROM payees WHERE payee = ?", payee)[0];
    const agents = p ? (p.agents as string).split(" ").filter(Boolean) : [];
    if (agents.some((x) => x.startsWith(agent)) || agents.length >= KNOWN.agents) return;
    this.#sql.run("INSERT INTO payees (payee, first_at, agents) VALUES (?, ?, ?) ON CONFLICT (payee) DO UPDATE SET agents = excluded.agents", payee, now, [...agents, `${agent}:${nonce}`].join(" "));
  }

  #feesPerDay(): number {
    return (this.limits().allDay * FEES.percent) / 100;
  }

  /** Who asked for the most in the last day: accounts that do nothing but fill a limit stand out here. */
  #most(now: number): string {
    const rows = this.#sql.all("SELECT substr(scope, 6) AS agent, SUM(amount) AS n FROM used WHERE scope >= 'mine:' AND scope < 'mine;' AND slot > ? GROUP BY scope ORDER BY n DESC LIMIT 5", Math.floor((now - DAY) / SLOT));
    return rows.length ? `\n\nThe agents that asked for the most in the last day:\n${rows.map((r) => `${r.agent as string}: ${usdc(Number(r.n))}`).join("\n")}` : "";
  }

  /** Half of a pool is gone: the owner hears it before anybody is turned away. */
  #tell(now: number) {
    const l = this.limits();
    for (const [pool, name, hour, day] of [["new", "Payments to addresses not known yet", l.newHour, l.newDay], ["all", "Payments to everybody together", l.allHour, l.allDay], ["fees", "Fees to our own addresses", undefined, this.#feesPerDay()]] as [Pool, string, number | undefined, number][])
      for (const [w, seconds, limit] of [["h", HOUR, hour], ["d", DAY, day]] as const) {
        if (limit === undefined) continue;
        const n = this.#used(pool, seconds, now), key = `told:${pool}:${w}`;
        if (n * 2 < limit || now - Number(this.#kv(key) ?? 0) < seconds) continue;
        this.#set(key, String(now));
        this.#alert("Half of a signing limit is used", `${name}: ${usdc(n)} of ${usdc(limit)} in the last ${w === "h" ? "hour" : "day"}.\n\nAt the limit further ones are refused until time has passed. If this is ordinary business, raise the limit on the signer's page; if it isn't, lock it there.${this.#most(now)}`);
      }
  }

  /** Somebody is turned away: told once an hour, if it's more than that agent's own part that is used up. */
  #full<T extends { code: string; message: string }>(why: T, now: number): T {
    const l = this.limits(), room = 1 - SMALL.percent / 100;
    const full = this.#used("new", HOUR, now) >= l.newHour * room * 0.95 || this.#used("new", DAY, now) >= l.newDay * room * 0.95 || this.#used("all", HOUR, now) >= l.allHour * room * 0.95
      || this.#used("all", DAY, now) >= l.allDay * room * 0.95 || this.#used("fees", DAY, now) >= this.#feesPerDay() * 0.95;
    if (full && now - Number(this.#kv("told:full") ?? 0) >= HOUR) {
      this.#set("told:full", String(now));
      this.#alert("A signing limit is REACHED: requests are being refused", `${why.message}.\n\nIf this is ordinary business, raise the limit on the signer's page. If a few accounts below did this, close those accounts.${this.#most(now)}`);
    }
    return why;
  }

  // ── Refunds and unused signatures ───────────────────────────────────

  #enoughCameIn(a: Ask): boolean {
    const agent = lc(a.agent), owner = lc(a.to);
    const came = Number(this.#sql.all("SELECT COALESCE(SUM(spent), 0) AS n FROM grants WHERE agent = ? AND owner = ?", agent, owner)[0]!.n);
    const back = Number(this.#sql.all("SELECT total FROM refunds WHERE agent = ? AND owner = ?", agent, owner)[0]?.total ?? 0);
    return back - Math.min(a.amount, this.#replaces(a)?.amount ?? 0) + a.amount <= came;
  }

  async #readGrants(ids: number[]): Promise<void> {
    const all = [...new Set(ids)];
    if (!all.length) return;
    const facts = await this.#chain.grants(all);
    this.#sql.tx(() =>
      facts.forEach((g, i) => {
        // Only a user's own grant of USDC brings money from its owner. (Grants passed on aren't used here.)
        if (!g || g.parent !== 0 || lc(g.token) !== this.#usdc) return;
        this.#sql.run("INSERT INTO grants (id, agent, owner, spent) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET spent = MAX(spent, excluded.spent)", all[i]!, lc(g.agent), lc(g.owner), g.spent);
      }),
    );
  }

  /** Signatures whose time is over, by the chain's own clock too, and that nobody used are taken out of what they counted in. */
  async #release(a: Ask): Promise<void> {
    const now = this.#now(), over = now - GRACE;
    if (a.kind === "refund") await this.#canceled(a, now).catch((e) => console.error(`canceled refunds couldn't be looked for: ${(e as Error).name}`));
    // At a limit every payment comes by here: one look at the chain in ten seconds is enough for all of them
    const payments = now >= this.#lookAgainAt;
    if (payments) this.#lookAgainAt = now + 10;
    const rows = (a.kind === "refund"
      ? this.#sql.all("SELECT seq, agent, nonce FROM signed WHERE open = 1 AND until < ? AND agent = ? AND payee = ? AND kind = 'refund' ORDER BY until LIMIT ?", over, lc(a.agent), lc(a.to), RELEASE_AT_ONCE)
      : []
    ).concat(!payments ? [] : this.#sql.all("SELECT seq, agent, nonce FROM signed WHERE open = 1 AND until < ? AND at > ? AND kind IN ('pay', 'fee') ORDER BY amount DESC LIMIT ?", over, now - DAY - SLOT, RELEASE_AT_ONCE)) as { seq: number; agent: Address; nonce: Hex }[];
    if (!rows.length) return;
    if (rows.length >= RELEASE_AT_ONCE) this.#lookAgainAt = 0; // there are more
    const { at, used } = await this.#chain.used(rows);
    this.#sql.tx(() =>
      rows.forEach(({ seq }, i) => {
        const r = this.#sql.all("SELECT * FROM signed WHERE seq = ? AND open = 1", seq)[0]; // somebody else may have been here meanwhile
        if (!r || (used[i] === false && Number(r.until) >= at)) return; // the chain stood still or is behind: it may still be used
        this.#sql.run("UPDATE signed SET open = 0 WHERE seq = ?", seq);
        if (used[i] !== false) return;
        const amount = Number(r.amount);
        if (r.kind === "refund") this.#sql.run("UPDATE signed SET scopes = 'released' WHERE seq = ?", seq); // canceled afterwards, it isn't taken off once more
        if (r.kind === "refund") this.#sql.run("UPDATE refunds SET total = MAX(0, total - ?) WHERE agent = ? AND owner = ?", amount, r.agent as string, r.payee as string);
        for (const s of (r.scopes as string).split(" ").filter((x) => x && !/^(mine|agent):/.test(x))) this.#sql.run("UPDATE used SET amount = MAX(0, amount - ?) WHERE scope = ? AND slot = ?", amount, s, Math.floor(Number(r.at) / SLOT));
      }),
    );
  }

  #askedCanceled = new Map<string, number>();
  #searched = new Map<string, { done: Span[]; at: number }>(); // the same: which blocks since then
  /** Whoever has the key can cancel a refund. The token then says the same as for one that was used, but the money is still there. */
  async #canceled(a: Ask, now: number): Promise<void> {
    const agent = lc(a.agent), payee = lc(a.to), who = `${agent} ${payee}`;
    for (const [k, t] of this.#askedCanceled) if (now - t >= 60) this.#askedCanceled.delete(k);
    if (this.#askedCanceled.has(who) || this.#askedCanceled.size >= 50) return; // each costs several requests
    this.#askedCanceled.set(who, now);
    const rows = this.#sql.all("SELECT seq, agent, nonce, at FROM signed WHERE agent = ? AND payee = ? AND kind = 'refund' AND scopes = '' AND at > ? ORDER BY seq DESC LIMIT 50", agent, payee, now - 2 * DAY) as { seq: number; agent: Address; nonce: Hex; at: number }[];
    if (!rows.length) return;
    const done = this.#searched.get(who);
    const { off, done: spans, all } = await this.#chain.canceled(rows, Math.min(...rows.map((r) => r.at)), done?.done).catch((e) => (this.#askedCanceled.delete(who), Promise.reject(e as Error)));
    if (this.#searched.size >= 1_000) this.#searched.clear();
    if (all && now - (done?.at ?? now) >= 600) this.#searched.delete(who); // and from the beginning: a node may have had some of it only later
    else this.#searched.set(who, { done: spans, at: done?.at ?? now });
    this.#sql.tx(() => {
      for (const r of rows) if (off.has(lc(r.nonce))) {
        const still = this.#sql.all("SELECT amount FROM signed WHERE seq = ? AND scopes = ''", r.seq)[0];
        if (!still) continue;
        this.#sql.run("UPDATE signed SET open = 0, scopes = 'canceled' WHERE seq = ?", r.seq);
        this.#sql.run("UPDATE refunds SET total = MAX(0, total - ?) WHERE agent = ? AND owner = ?", Number(still.amount), agent, payee);
      }
    });
  }

  // ── For the eye (eye.ts) ────────────────────────────────────────────

  /** Agents that were asked for a signature once: no other can have money, because that takes a top-up. `old`: those given up, and those the
      server may still be signing for itself. */
  seenTo = Infinity; // and up to when the eye has read everything: what the server signed before it moved over may still lie ahead
  agents(among?: readonly string[], old = false): string[] {
    const sure = `(old = 0 OR (old = 2 AND sure > 0 AND sure <= ${Math.min(this.#now(), this.seenTo)}))`, which = old ? `NOT ${sure}` : sure;
    if (!among) return this.#sql.all(`SELECT agent FROM agents WHERE ${which}`).map((r) => r.agent as string);
    return [...new Set(among.map(lc))].filter((a) => this.#sql.all(`SELECT 1 AS one FROM agents WHERE agent = ? AND ${which}`, a).length);
  }
  agentCount(): number {
    return Number(this.#sql.all("SELECT COUNT(*) AS n FROM agents WHERE old <> 1")[0]!.n);
  }
  /** An agent sends no transactions. Its number only goes up when it is made an ordinary wallet again with a signature from here. */
  numbers(agent: string, from: number, to: number): number {
    let n = 0;
    for (let i = from; i < to && i < from + 100; i++) n += this.#sql.all("SELECT 1 AS one FROM signed WHERE agent = ? AND nonce = ? AND kind = 'plain'", lc(agent), plainNonce(i)).length;
    return n;
  }
  /** What was signed under this number: for whom and how much. `gateway`: where deposits at Circle go; the book has them as the agent's own. */
  knows(agent: string, nonce: string, gateway?: string): Known | boolean {
    const r = this.#sql.all("SELECT kind, payee, amount, amounts FROM signed WHERE agent = ? AND nonce = ?", lc(agent), lc(nonce))[0];
    if (!r) return false;
    return { to: r.kind === "deposit" && gateway ? gateway : (r.payee as string), value: BigInt(Number(r.amount)), ...(r.amounts ? { or: (r.amounts as string).split(" ").map(BigInt) } : {}) };
  }

  // ── Ending grants without the server ────────────────────────────────

  /** By agent too: asked for the top-up of a grant that isn't theirs, another agent must not take its place. */
  #unkept(grant: number, agent: string): boolean {
    const r = this.#sql.all("SELECT until FROM kept WHERE grantid = ? AND agent = ?", grant, agent)[0];
    return !r || Number(r.until) - this.#now() < KEEP_ANEW;
  }
  /** When a signature to be kept now should run out. */
  keepUntil(): number {
    return this.#now() + KEEP_FOR;
  }
  /** Is there nothing kept for it yet? In the order asked: the same grant may be named with another agent too. */
  unkept(all: readonly { grant: number; agent: string }[]): boolean[] {
    return all.map((x) => this.#unkept(x.grant, lc(x.agent)));
  }
  /** Only for grants that exist and are this agent's: whoever has the server could bury the real ones under a million made up. */
  async keep(all: readonly Kept[]): Promise<void> {
    const facts = all.length ? await this.#chain.grants(all.map((k) => k.grant)) : [];
    for (const [i, k] of all.entries()) if (facts[i] && !facts[i].revoked && facts[i].expiry > this.#now() && lc(facts[i].agent) === lc(k.agent) && lc(facts[i].token) === this.#usdc) this.#sql.run("INSERT INTO kept (grantid, agent, nonce, until, signature) VALUES (?, ?, ?, ?, ?) ON CONFLICT (grantid, agent) DO UPDATE SET nonce = excluded.nonce, until = excluded.until, signature = excluded.signature", k.grant, lc(k.agent), k.nonce, k.until, k.signature);
  }
  kept(): Kept[] {
    return this.#sql.all("SELECT grantid AS \"grant\", agent, nonce, until, signature FROM kept WHERE until > ? ORDER BY grantid DESC", this.#now() + 60) as Kept[];
  }

  // ── The server ──────────────────────────────────────────────────────

  /** It asks every minute how the signer is, and says what runs there. */
  hears(version: string | undefined): void {
    if (version === undefined) { // older code of the server's says nothing about itself
      const h = this.heard();
      if (h) this.#set("heard", JSON.stringify({ ...h, at: this.#now() }));
      return;
    }
    const v = /^[\w.:/@+-]{1,200}$/.test(version) ? version : version ? "(unreadable)" : "(none)", now = this.#now(), told = JSON.parse(this.#kv("told:version") ?? "null") as { at: number; version: string } | null;
    this.#set("heard", JSON.stringify({ at: now, version: v }));
    if (told?.version === v || (!told && !version) || now - (told?.at ?? 0) < 600) return; // one that changes all the time isn't an email each time
    this.#set("told:version", JSON.stringify({ at: now, version: v }));
    const day = JSON.parse(this.#kv("told:versions") ?? "null") as { at: number; n: number } | null, n = day && now - day.at < DAY ? day.n + 1 : 1;
    this.#set("told:versions", JSON.stringify({ at: n === 1 ? now : day!.at, n }));
    if (told && n <= 10)
      this.#alert("Sunucuda yeni sürüm çalışıyor", `Sunucu şimdi ${v} sürümünü çalıştırıyor, önceki ${told.version} idi.\n\nBunu sen yayınlamadıysan sunucuya biri girmiş olabilir: imza servisinin sayfasından kilitle.\n\nIn English: another version runs on the server now. If you didn't put it there, lock signing on the signer's page.`);
  }
  heard(): { at: number; version: string } | undefined {
    const v = this.#kv("heard");
    return v ? (JSON.parse(v) as { at: number; version: string }) : undefined;
  }

  // ── Reading ─────────────────────────────────────────────────────────

  /** What was signed, oldest first, after `seq`: the server compares it with its own list. */
  list(after: number, limit = 1000): SignedRow[] {
    return this.#sql.all("SELECT seq, agent, nonce, kind, payee AS \"to\", amount, at FROM signed WHERE seq > ? ORDER BY seq LIMIT ?", after, Math.min(limit, 1000)) as SignedRow[];
  }

  /** Somebody is about to look at a customer's payments. Without the number this returns nothing is shown to them. The same `id` counts once. */
  looked(l: Look): number {
    const { id, by } = l, who = words(l.who, 80), what = words(l.what, 400), why = words(l.why, 500), now = this.#now();
    if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id) || (by !== "command" && by !== "panel") || who.length < 2 || !what || why.length < 10) throw new Refused("bad_request", "who looks, at whose history, and a reason of at least 10 characters");
    const had = this.#sql.all("SELECT seq FROM looks WHERE id = ?", id)[0];
    if (had) return Number(had.seq);
    if (Number(this.#sql.all("SELECT COUNT(*) AS n FROM looks WHERE by = ? AND at > ?", by, now - DAY)[0]!.n) >= LOOKS_PER_DAY[by]) throw new Refused("limit", "too many looks in one day: wait, or ask the owner of this service");
    this.#sql.run("INSERT INTO looks (id, at, by, who, what, why) VALUES (?, ?, ?, ?, ?, ?)", id, now, by, who, what, why);
    const seq = Number(this.#sql.all("SELECT seq FROM looks WHERE id = ?", id)[0]!.seq);
    if (by === "command")
      this.#alert("Somebody looked at a customer's spending history", `Who: ${who}\nWhose: ${what}\nWhy: ${why}\nWhen: ${new Date(now * 1000).toISOString()}\nNumber: ${seq}\n\nIf this wasn't you or somebody you asked, somebody else is on the server: lock signing on the signer's page and change the keys.`);
    return seq;
  }
  /** The newest first. */
  looks(limit = 100, by?: Look["by"]): LookRow[] {
    return this.#sql.all("SELECT seq, at, by, who, what, why FROM looks WHERE by = ? OR ? = '' ORDER BY seq DESC LIMIT ?", by ?? "", by ?? "", Math.min(Math.max(1, limit), 1000)) as LookRow[];
  }

  status() {
    const now = this.#now(), n = (scope: string) => ({ hour: this.#used(scope, HOUR, now), day: this.#used(scope, DAY, now) });
    const last = this.#sql.all("SELECT COALESCE(MAX(seq), 0) AS seq FROM signed")[0]!;
    return { now, kept: Number(this.#sql.all("SELECT COUNT(*) AS n FROM kept WHERE until > ?", now)[0]!.n), lock: this.locked() ?? null, limits: this.limits(), used: { all: n("all"), new: n("new"), fees: n("fees") }, feesPerDay: this.#feesPerDay(), seq: Number(last.seq) };
  }

  /** The eye has read the chain in full up to this time only: what was signed after it is still needed. */
  keepFrom = Infinity;
  /** The newest signature was written by older code, which has run here in between: said once for each such one. */
  olderCode(): boolean {
    const last = this.#sql.all("SELECT seq, v FROM signed ORDER BY seq DESC LIMIT 1")[0];
    if (!last || last.v !== null || this.#kv("older") === String(last.seq)) return false;
    this.#set("older", String(last.seq));
    return true;
  }

  #prune() {
    const now = this.#now();
    if (this.#size() >= BIG.tight) this.#sql.run("DELETE FROM signed WHERE seq IN (SELECT seq FROM signed WHERE kind IN ('revoke', 'recall') AND at < ? ORDER BY seq LIMIT 2000)", now - 600); // room for what has to go on
    if (now - this.#prunedAt < HOUR) return;
    this.#prunedAt = now;
    this.#sql.run("DELETE FROM signed WHERE at < ? AND until < ? AND kind <> 'plain'", Math.min(now - KEEP, this.keepFrom), now - DAY); // those never end (numbers)
    this.#sql.run("DELETE FROM signed WHERE at < ? AND kind IN ('revoke', 'recall')", now - 2 * DAY); // nothing on the chain is ever compared with these
    this.#sql.run("DELETE FROM kept WHERE until < ?", now);
    this.#sql.run("DELETE FROM used WHERE slot < ?", Math.floor((now - 2 * DAY) / SLOT));
    this.#sql.run("DELETE FROM payees WHERE first_at < ? AND agents NOT LIKE ?", now - 60 * DAY, Array(KNOWN.agents).fill("%").join(" "));
  }
}
