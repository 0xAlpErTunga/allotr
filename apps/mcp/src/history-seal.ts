// The spending history's words, encrypted in the database: where was bought, by which sub-agent, at which payment address, in which
// transaction, and everything else that says so (approvals, open checks, task titles, strikes, reports). Somebody who gets hold of the file,
// of a backup or of a snapshot of the volume can't read them.
//
//   what stays readable   amounts, times, kinds and task numbers: limits and charts are added up from them
//   the key               MCP_HISTORY_KEY (32 bytes hex), only in the environment. Keep a copy with your passwords: without it the history
//                         of every account can't be read any more. Money doesn't depend on it.
//   what it doesn't hide  payments are on a public chain. Whoever knows an agent's wallet address (it is in this database too) can look up
//                         there which addresses it paid, and amounts and times help to find it. And this server can read everything: it does
//                         the buying. The key protects a copy of the database, not a server somebody has taken over.
//
// The same words of the same account give the same ciphertext, so the database can still group and look up by them. Between accounts they
// differ: nobody can buy something themselves and then look who else has the same ciphertext. Lengths are rounded up (64 bytes, 32 for the
// names of sub-agents); addresses and transactions are all equally long and take the room of their bytes: there is one of each per payment.
//
// - AES-256-GCM; the nonce is made from the account, the kind of word and the text itself (HMAC with a second key), so it only repeats for
//   the same text. The account and the kind are authenticated: a value copied to another account's row doesn't open.
// - Format: "h1:" + base64url(nonce | ciphertext | tag).
// - Changing the key: MCP_HISTORY_KEY is the new one, MCP_HISTORY_KEY_OLD the one before; at the start everything is encrypted again.
// - Going back to a version that doesn't know this: start once with MCP_HISTORY=open (everything is decrypted), then deploy the older one.

import { createCipheriv, createDecipheriv, createHmac, hkdfSync } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { statfsSync } from "node:fs";
import { getAddress } from "viem";
import { payerKey, payerMark } from "@allotrxyz/shared/payer-mark";

export type Word = "agent" | "url" | "payTo" | "tx" | "text" | "record";

const MARK = "h1:";
const BLOCK: Record<Word, number> = { agent: 32, url: 64, payTo: 64, tx: 64, text: 64, record: 64 };
const SHAPE = /^h1:[A-Za-z0-9_-]{64,}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const CACHE = 4_000;

// Addresses and transactions: 1 and the bytes, or 0 and whatever else stood there
const HEX = /^0x(?:[0-9a-f]{2}){20,}$/; // shorter ones would be too short to tell from a word (SHAPE)
function pack(word: Word, text: string): Buffer {
  const short = word === "payTo" || word === "tx";
  if (short && HEX.test(text)) return Buffer.from(`01${text.slice(2)}`, "hex");
  const bytes = Buffer.from(short ? `\0${text}` : text, "utf8"), block = BLOCK[word], padded = Buffer.alloc(Math.ceil((bytes.length + 1) / block) * block);
  bytes.copy(padded);
  padded[bytes.length] = 0x80; // where the text ends
  return padded;
}
function unpack(word: Word, b: Buffer): string {
  const short = word === "payTo" || word === "tx";
  return short && b[0] === 1 ? `0x${b.toString("hex", 1)}` : b.toString("utf8", short ? 1 : 0, b.lastIndexOf(0x80));
}

export class HistoryKeyError extends Error {}

class Key {
  readonly #enc: Buffer;
  readonly #mac: Buffer;
  /** Says which key it is without giving it away: kept in the database, so that a wrong key is noticed at the start. */
  readonly mark: string;
  readonly payer: (address: string) => string;
  constructor(hex: string, name: string) {
    const h = hex.trim().replace(/^0x/, "");
    if (!/^[0-9a-fA-F]{64}$/.test(h)) throw new HistoryKeyError(`${name} must be 32 bytes (64 hex characters)`);
    const part = (info: string) => Buffer.from(hkdfSync("sha256", Buffer.from(h, "hex"), "", `allotr history ${info}`, 32));
    this.#enc = part("encrypt");
    this.#mac = part("nonce");
    this.payer = payerMark(payerKey(h));
    this.mark = part("mark").subarray(0, 8).toString("hex");
  }
  seal(about: string, word: Word, text: string): string {
    const nonce = createHmac("sha256", this.#mac).update(`${about}\0${text}`).digest().subarray(0, 12);
    const c = createCipheriv("aes-256-gcm", this.#enc, nonce);
    c.setAAD(Buffer.from(about, "utf8"));
    return MARK + Buffer.concat([nonce, c.update(pack(word, text)), c.final(), c.getAuthTag()]).toString("base64url");
  }
  open(about: string, word: Word, sealed: string): string | undefined {
    const raw = Buffer.from(sealed.slice(MARK.length), "base64url");
    const d = createDecipheriv("aes-256-gcm", this.#enc, raw.subarray(0, 12), { authTagLength: 16 });
    d.setAAD(Buffer.from(about, "utf8"));
    d.setAuthTag(raw.subarray(raw.length - 16));
    try {
      return unpack(word, Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]));
    } catch {
      return undefined;
    }
  }
}

export class HistorySeal {
  readonly #key: Key | undefined; // what is written is sealed with this; none: it is written as it is
  readonly #keys: Key[];
  readonly #cache = new Map<string, string>();
  readonly #log: (line: string) => void;
  #told = false;

  /** `open`: everything is written readable, and what is sealed is still read. */
  constructor(o: { key?: string | undefined; old?: string | undefined; open?: boolean; log?: (line: string) => void } = {}) {
    const key = o.key ? new Key(o.key, "MCP_HISTORY_KEY") : undefined, old = o.old ? new Key(o.old, "MCP_HISTORY_KEY_OLD") : undefined;
    this.#keys = [key, old].filter((k) => k !== undefined);
    this.#key = o.open ? undefined : key;
    this.#log = o.log ?? ((l) => console.error(l));
  }
  /** From the environment: undefined without a key. */
  static fromEnv(env: Record<string, string | undefined>, log?: (line: string) => void): HistorySeal | undefined {
    const key = env.MCP_HISTORY_KEY?.trim();
    if (!key) return undefined;
    return new HistorySeal({ key, old: env.MCP_HISTORY_KEY_OLD?.trim(), open: env.MCP_HISTORY?.trim() === "open", ...(log && { log }) });
  }

  get on(): boolean {
    return !!this.#key;
  }
  get mark(): string | undefined {
    return this.#key?.mark;
  }
  /** What stands for an agent in the facilitator's counts of who paid a listed address. */
  payer(address: string): string {
    return this.#key?.payer(address) ?? address;
  }
  knows(mark: string): boolean {
    return this.#keys.some((k) => k.mark === mark);
  }

  seal(account: string, word: Word, text: string): string {
    const t = word === "payTo" && ADDRESS.test(text) ? text.toLowerCase() : text; // one address, however it is written, is looked up as one
    return this.#key ? this.#key.seal(`${account}\0${word}`, word, t) : text;
  }
  maybe<T extends string | null | undefined>(account: string, word: Word, text: T): string | null {
    return text === null || text === undefined ? null : this.seal(account, word, text);
  }

  #try(account: string, word: Word, value: string): string | undefined {
    for (const k of this.#keys) {
      const text = k.open(`${account}\0${word}`, word, value);
      if (text !== undefined) return text;
    }
    return undefined;
  }
  /** Sealed, and with none of these keys. */
  broken(account: string, word: Word, value: string): boolean {
    return SHAPE.test(value) && this.#try(account, word, value) === undefined;
  }

  /** What isn't sealed comes back as it is. */
  open(account: string, word: Word, value: string): string {
    if (!SHAPE.test(value)) return value;
    const at = word === "url" || word === "agent" || word === "payTo" ? `${account}\0${word}\0${value}` : undefined; // the same few, again and again
    const known = at && this.#cache.get(at);
    if (known !== undefined && known !== "") return known;
    let text = this.#try(account, word, value);
    if (text === undefined) {
      // No payment may stop because of one unreadable line of history; a wrong key is refused at the start (checkKey)
      if (this.#keys.length && !this.#told) (this.#told = true), this.#log("!!! a part of the spending history can't be decrypted: the line was changed or belongs to another key");
      return this.#keys.length ? "unreadable" : value;
    }
    if (word === "payTo" && ADDRESS.test(text)) text = getAddress(text);
    if (at) {
      if (this.#cache.size >= CACHE) this.#cache.delete(this.#cache.keys().next().value!);
      this.#cache.set(at, text);
    }
    return text;
  }
}

export const OPEN_HISTORY = new HistorySeal();

// ── What is sealed where ─────────────────────────────────────────────────────

const COLUMNS: Record<string, [column: string, word: Word][]> = {
  history: [["agent", "agent"], ["url", "url"], ["pay_to", "payTo"], ["tx", "tx"]],
  tasks: [["title", "text"]],
  allocations: [["agent", "agent"]],
  approvals: [["agent", "agent"], ["url", "url"], ["reason", "text"], ["pay_to", "text"], ["sent", "text"], ["body", "text"]],
  pending_checks: [["agent", "agent"]],
  ledger: [["data", "record"]],
  blocklist: [["value", "text"], ["data", "record"]],
  buyer_reports: [["host", "text"], ["url", "url"], ["pay_to", "payTo"], ["tx", "tx"], ["text", "text"]],
};
/** buyer_report_sites belongs to no account: what stands there is encrypted for this name. */
export const SITES_ACCOUNT = "_global";
/** Small settings that say where somebody bought or with which sub-agent: in the name, or in the value. */
export const SEALED_NAMES: ReadonlySet<string> = new Set(["unlocked", "seller-ok", "seller-unlooked"]);
export const SEALED_VALUES: ReadonlySet<string> = new Set(["anomaly", "task-title"]);

// What is written down about it: which keys there are lines of, when the last readable one was encrypted, and whether the file still has to be cleaned
type Meta = { marks: string[]; at: number; due?: true };
const AT = ["_global", "meta", "history-key"] as const;
const readMeta = (db: DatabaseSync): Meta => {
  const r = db.prepare("SELECT value FROM kv WHERE account = ? AND ns = ? AND key = ?").get(...AT) as { value: string } | undefined;
  return r ? (JSON.parse(r.value) as Meta) : { marks: [], at: 0 };
};
const writeMeta = (db: DatabaseSync, m: Meta) =>
  m.marks.length
    ? db.prepare("INSERT INTO kv (account, ns, key, value) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET value = excluded.value").run(...AT, JSON.stringify(m))
    : db.prepare("DELETE FROM kv WHERE account = ? AND ns = ? AND key = ?").run(...AT);

/** Is anything in this database sealed? */
export const isSealed = (db: DatabaseSync): boolean => readMeta(db).marks.length > 0;

/** When the last readable line was encrypted (unix s): what was copied before that can still be read by anybody. */
export const sealedAt = (db: DatabaseSync): number | undefined => readMeta(db).at || undefined;

export type Brought = { changed: number; broken: number };

/**
 * Brings every line to what `seal` writes: encrypts what is readable (also what an older version wrote in between), encrypts again what has
 * the key before, or decrypts everything. In steps, each of them whole; a stop in the middle goes on at the next start. A line that doesn't
 * open stays as it is (`broken`): whatever is wrong with it, it can only be put right while it is there.
 */
export function bringHistoryTo(db: DatabaseSync, seal: HistorySeal, now: number, tx: <T>(fn: () => T) => T, step = 2_000): Brought {
  const meta = readMeta(db), { marks } = meta, done: Brought = { changed: 0, broken: 0 };
  if (marks.some((m) => !seal.knows(m)))
    throw new HistoryKeyError("this database's spending history was encrypted with another MCP_HISTORY_KEY. Set the right one; if the key was changed, set the one before as MCP_HISTORY_KEY_OLD");
  const other = marks.some((m) => m !== seal.mark); // lines that have to be opened first
  if (!marks.length && !seal.on) return done;
  // From here on nobody may start with another key. `at` is 0 until everything is encrypted for the first time
  if (seal.on && (other || !marks.length)) tx(() => writeMeta(db, { marks: [...new Set([...marks, seal.mark!])], at: meta.at, due: true }));
  const todo = (column: string) => `(${column} IS NOT NULL AND ${!seal.on ? `${column} GLOB 'h1:*'` : other ? "1" : `${column} NOT GLOB 'h1:*'`})`;
  let readable = false;
  const again = (account: string, word: Word, v: string | null) => {
    if (v === null) return null;
    if (seal.broken(account, word, v)) return (done.broken++, v);
    if (!isSealedText(v)) readable = true;
    return seal.seal(account, word, seal.open(account, word, v));
  };
  const has = (table: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  const walk = (table: string, columns: [string, Word][], where = "1", account = "account") => {
    if (!has(table)) return;
    const names = columns.map(([c]) => c);
    const read = db.prepare(`SELECT rowid AS id, ${account} AS account, ${names.join(", ")} FROM ${table} WHERE rowid > ? AND ${where} AND (${names.map(todo).join(" OR ")}) ORDER BY rowid LIMIT ?`);
    // OR REPLACE: the same line is there encrypted already; the readable one was written later, by an older version
    const write = db.prepare(`UPDATE OR REPLACE ${table} SET ${names.map((c) => `${c} = ?`).join(", ")} WHERE rowid = ?`);
    for (let last = -1; ; ) {
      const rows = read.all(last, step) as ({ id: number; account: string } & Record<string, string | null>)[];
      if (!rows.length) return;
      tx(() => {
        for (const r of rows) {
          const to = columns.map(([c, word]) => again(r.account, word, r[c] ?? null));
          if (to.some((v, i) => v !== (r[names[i]!] ?? null))) done.changed += Number(write.run(...to, r.id).changes);
        }
      });
      last = rows.at(-1)!.id;
    }
  };
  db.exec("PRAGMA secure_delete = ON"); // what was readable doesn't stay in the pages it leaves
  try {
    for (const [table, columns] of Object.entries(COLUMNS)) walk(table, columns);
    walk("buyer_report_sites", [["host", "text"]], "1", `'${SITES_ACCOUNT}'`);
    const list = (s: ReadonlySet<string>) => [...s].map((n) => `'${n}'`).join(", ");
    walk("kv", [["key", "text"]], `ns IN (${list(SEALED_NAMES)})`);
    walk("kv", [["value", "record"]], `ns IN (${list(SEALED_VALUES)})`);
    // The facilitator's counts need to tell payers apart, no more: their marks have no way back (and need none: a month later they are gone)
    if (seal.on && has("fac_discovery_calls"))
      tx(() => {
        const mark = db.prepare("UPDATE OR REPLACE fac_discovery_calls SET payer = ? WHERE payer = ?");
        for (const { payer } of db.prepare("SELECT DISTINCT payer FROM fac_discovery_calls WHERE payer GLOB '0x*'").all() as { payer: string }[]) (mark.run(seal.payer(payer), payer), (readable = true), done.changed++);
      });
  } finally {
    db.exec("PRAGMA secure_delete = OFF");
  }
  const first = seal.on && !meta.at;
  if (done.changed || other || first) tx(() => writeMeta(db, { marks: seal.mark ? [seal.mark] : [], at: readable || first ? now : meta.at, ...(done.changed || first || meta.due ? { due: true } : {}) }));
  return done;
}
const isSealedText = (v: string) => SHAPE.test(v);

/** How many lines are encrypted and how many readable, without any key: to check an update, or that a database is ready for an older version. */
export function historyState(db: DatabaseSync): { encrypted: number; readable: number; due: boolean } {
  const lines = { encrypted: 0, readable: 0 };
  const count = (table: string, columns: string[], where = "1") => {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) return;
    const any = (is: string) => columns.map((c) => `(${c} IS NOT NULL AND ${c} ${is} 'h1:*')`).join(" OR ");
    const r = db.prepare(`SELECT COUNT(*) FILTER (WHERE ${any("GLOB")}) AS encrypted, COUNT(*) FILTER (WHERE ${any("NOT GLOB")}) AS readable FROM ${table} WHERE ${where}`).get() as typeof lines;
    lines.encrypted += r.encrypted;
    lines.readable += r.readable;
  };
  const list = (s: ReadonlySet<string>) => [...s].map((n) => `'${n}'`).join(", ");
  for (const [table, columns] of Object.entries(COLUMNS)) count(table, columns.map(([c]) => c));
  count("buyer_report_sites", ["host"]);
  count("kv", ["key"], `ns IN (${list(SEALED_NAMES)})`);
  count("kv", ["value"], `ns IN (${list(SEALED_VALUES)})`);
  return { ...lines, due: cleaningDue(db) };
}

/** Is something from before still to be cleaned out of the file (forgetReadable)? Stays true over a restart until it has worked. */
export const cleaningDue = (db: DatabaseSync): boolean => !!readMeta(db).due;

const written = new WeakSet<DatabaseSync>(); // only its log is left to empty
const errcode = (e: unknown) => ((e as { errcode?: number }).errcode ?? 0) & 0xff;
/**
 * Writes the file anew, so that neither it nor its log keeps what stood there before. "busy": somebody else is reading or writing, try again.
 * "no room": that needs about twice the file's size free on the disk for a moment, and a full disk would stop payments.
 */
export function forgetReadable(db: DatabaseSync, free: (path: string) => number = (p) => { const s = statfsSync(p); return s.bavail * s.bsize; }): "done" | "busy" | "no room" {
  const { file } = db.prepare("PRAGMA database_list").get() as { file: string };
  const n = (name: string) => Number(Object.values(db.prepare(`PRAGMA ${name}`).get() as object)[0]);
  try {
    if (file && !written.has(db) && free(file) < 2.5 * n("page_count") * n("page_size") + 50e6) return "no room";
    if (!written.has(db)) (db.exec("VACUUM"), written.add(db));
    const clean = { ...readMeta(db) };
    delete clean.due;
    // The log is emptied before that is written down as done: otherwise a stop in between would leave it full of old pages
    if ((db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number } | undefined)?.busy) return "busy";
    writeMeta(db, clean);
    return "done";
  } catch (e) {
    if (errcode(e) === 13) return "no room"; // SQLITE_FULL
    if (errcode(e) === 5 || errcode(e) === 6) return "busy"; // SQLITE_BUSY, SQLITE_LOCKED
    throw e;
  }
}
