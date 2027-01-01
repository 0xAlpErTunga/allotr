// Bought answers that don't fit into one tool result: long texts and files. Kept for a day, so the agent can read the rest without
// paying again and the user can download a file by a link.
//
//   who can read one   whoever has its id: 192 random bits, given to the agent with the answer. The link holds the same id, so anyone it is
//                      passed on to can open it. The tool (read_answer) also wants the account that bought it.
//   on the disk        encrypted with a key made from the id, which is not stored anywhere here: neither the operator nor a copy of the
//                      volume can open a kept answer. The file name has the time it ends, a digest of the account and a digest of the id.
//   how much           per account and in all (`limits`). What is over goes from the account that keeps the most, oldest first, so one
//                      account can't push out the others' answers; answers whose payment wasn't confirmed go before all others. The
//                      databases on the same volume always keep their free space.
//
// Read piece by piece (each has its own seal), so neither a download nor a page of a long text brings the whole answer into memory.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { open, rename, rm, type FileHandle } from "node:fs/promises";
import { join } from "node:path";

export type AnswerMeta = { text: boolean; type: string; name: string; host: string; payTo?: string; size: number };
export type Kept = { id: string; url: string; until: number };
export type Part = { meta: AnswerMeta; url: string; text: string; from: number; to: number };

/** One account's view (tools.ts). */
export type AnswerShelf = {
  hours: number;
  keep(bytes: Uint8Array, meta: Omit<AnswerMeta, "size">, paid: boolean): Promise<Kept | null>;
  read(id: string, from: number, chars: number): Promise<Part | null>;
};

export type KeptAnswersOptions = {
  dir: string;
  link: (id: string) => string;
  hours?: number; // default 24
  maxPerAccount?: number; // bytes; default 50 MB
  /** The volume's size and free space: 15% of it (at most 1 GB) is for answers, and nothing is kept when less than 25% (at most 1 GB) would stay free. */
  volume?: () => { total: number; free: number };
  /** Nothing of a seller an admin has closed is handed out any more, to nobody. It isn't deleted for that: it goes when its time is over. */
  closed?: (host: string, payTo?: string) => boolean;
  now?: () => number; // unix s
  log?: (line: string) => void;
};

const PIECE = 65_536;
const SEAL = 16; // GCM tag after each piece
const ID = /^[A-Za-z0-9_-]{32}$/;
const FILE = /^(\d{10})-([0-9a-f]{16})-([0-9a-f]{64})(-unpaid)?$/;
const DOWNLOADS = 20; // of one answer: a link for the user and the agent, not a place to publish files from
const OPEN_PER_ACCOUNT = 3;
const OPEN_IN_ALL = 60;
const DOWNLOAD_SECONDS = 300;
const STALLED_SECONDS = 30; // a reader that takes nothing for so long
const SAFE_SECONDS = 10; // when all places are taken, the slowest download older than this makes room for a new one
const SMALLEST = 16_384; // what a small one counts as: it takes a whole block on the disk and a file name

const digest = (kind: string, v: string) => createHash("sha256").update(`allotr answer ${kind}:${v}`);
const nameOf = (id: string) => digest("name", id).digest("hex");
const tagOf = (account: string) => digest("account", account).digest("hex").slice(0, 16);

// Every answer has its own key, so a counter is a nonce that never repeats. 0 = the description, 1… = the pieces.
const nonce = (n: number) => {
  const b = Buffer.alloc(12);
  b.writeUInt32BE(n, 8);
  return b;
};
function seal(key: Buffer, n: number, data: Uint8Array): Buffer {
  const c = createCipheriv("aes-256-gcm", key, nonce(n));
  return Buffer.concat([c.update(data), c.final(), c.getAuthTag()]);
}
function unseal(key: Buffer, n: number, data: Buffer): Buffer {
  const d = createDecipheriv("aes-256-gcm", key, nonce(n));
  d.setAuthTag(data.subarray(data.length - SEAL));
  return Buffer.concat([d.update(data.subarray(0, data.length - SEAL)), d.final()]);
}

type Entry = { file: string; tag: string; until: number; bytes: number; downloads: number; ready: boolean; paid: boolean };
type Download = { entry: Entry; began: number; sent: number; stop: () => void };
const counted = (size: number) => Math.max(SMALLEST, Math.ceil(size / 4096) * 4096);

export class KeptAnswers {
  readonly hours: number;
  readonly #o: KeptAnswersOptions;
  readonly #now: () => number;
  readonly #entries = new Map<string, Entry>(); // digest of the id → …, oldest first
  readonly #running = new Set<Download>();

  constructor(o: KeptAnswersOptions) {
    this.#o = o;
    this.hours = o.hours ?? 24;
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    mkdirSync(o.dir, { recursive: true, mode: 0o700 });
    for (const f of readdirSync(o.dir).sort()) {
      const m = FILE.exec(f);
      if (m) this.#entries.set(m[3]!, { file: f, tag: m[2]!, until: Number(m[1]), bytes: counted(statSync(join(o.dir, f)).size), downloads: 0, ready: true, paid: !m[4] });
      else if (f.endsWith(".part")) rmSync(join(o.dir, f), { force: true }); // the server stopped while writing it
    }
    this.sweep();
  }

  for(account: string): AnswerShelf {
    return { hours: this.hours, keep: (b, m, paid) => this.keep(account, b, m, paid), read: (id, from, chars) => this.read(account, id, from, chars) };
  }

  /** Null when it can't be kept (the volume is nearly full, a write error): the caller says so. */
  async keep(account: string, bytes: Uint8Array, about: Omit<AnswerMeta, "size">, paid = true): Promise<Kept | null> {
    try {
      return await this.#keep(account, bytes, about, paid);
    } catch (e) {
      this.#failed("a bought answer couldn't be kept", e);
      return null;
    }
  }

  async #keep(account: string, bytes: Uint8Array, about: Omit<AnswerMeta, "size">, paid: boolean): Promise<Kept | null> {
    this.sweep();
    const id = randomBytes(24).toString("base64url");
    const key = digest("key", id).digest();
    const meta = seal(key, 0, Buffer.from(JSON.stringify({ ...about, size: bytes.length } satisfies AnswerMeta)));
    const head = Buffer.alloc(4);
    head.writeUInt32BE(meta.length);
    const size = counted(head.length + meta.length + bytes.length + Math.ceil(bytes.length / PIECE) * SEAL);
    const tag = tagOf(account), name = nameOf(id), until = this.#now() + this.hours * 3600;
    if (!this.#makeRoom(tag, size, paid)) return null;
    // Counted before it is written: answers that arrive together don't get the same room
    const entry: Entry = { file: `${until}-${tag}-${name}${paid ? "" : "-unpaid"}`, tag, until, bytes: size, downloads: 0, ready: false, paid };
    this.#entries.set(name, entry);
    const path = join(this.#o.dir, entry.file), part = `${path}.part`;
    try {
      const f = await open(part, "wx", 0o600);
      try {
        await f.writeFile(Buffer.concat([head, meta]));
        for (let at = 0, n = 1; at < bytes.length; at += PIECE, n++) await f.writeFile(seal(key, n, bytes.subarray(at, at + PIECE)));
        await f.sync(); // it was paid for: a power cut shouldn't take it
      } finally {
        await f.close();
      }
      await rename(part, path);
      if (!this.#entries.has(name)) return await rm(path, { force: true }), null; // the account was deleted meanwhile
      entry.ready = true;
      return { id, url: this.#o.link(id), until };
    } catch (e) {
      this.#entries.delete(name);
      await rm(part, { force: true }).catch(() => {});
      throw e;
    }
  }

  #failed(what: string, e: unknown): void {
    this.#o.log?.(`${what}: ${(e as Error).message.replaceAll(this.#o.dir, "…").replace(/[0-9a-f]{16,}/g, "…")}`);
  }

  /** A part of a text, from a byte position on: at most `chars` characters. Null = not there (any more), or another account's. */
  async read(account: string, id: string, from: number, chars: number): Promise<Part | null> {
    const entry = this.#find(id);
    if (!entry || entry.tag !== tagOf(account)) return null;
    const f = await this.#openFile(entry, id);
    if (!f) return null;
    try {
      const { meta } = f;
      if (this.#o.closed?.(meta.host, meta.payTo)) return null;
      const url = this.#o.link(id);
      if (!meta.text || from >= meta.size) return { meta, url, text: "", from: meta.size, to: meta.size };
      const found: Buffer[] = [];
      const first = Math.floor(from / PIECE), last = Math.min(Math.floor((from + chars * 4) / PIECE), Math.floor((meta.size - 1) / PIECE));
      for (let i = first; i <= last; i++) found.push(await f.piece(i));
      let bytes = Buffer.concat(found).subarray(from - first * PIECE);
      let start = from;
      while (bytes.length && (bytes[0]! & 0xc0) === 0x80) (bytes = bytes.subarray(1)), start++; // not in the middle of a letter
      const text = headOf(bytes, chars);
      return { meta, url, text, from: start, to: start + Buffer.byteLength(text) };
    } finally {
      await f.close();
    }
  }

  /** Everything an account kept (it is being deleted). */
  forget(account: string): void {
    const tag = tagOf(account);
    for (const [name, e] of this.#entries) if (e.tag === tag) this.#drop(name, e);
  }

  /** Removes what has run out. */
  sweep(): void {
    const now = this.#now();
    for (const [name, e] of this.#entries) if (e.until <= now) this.#drop(name, e);
  }

  /** The link: GET or HEAD. */
  async download(id: string, method: string): Promise<Response> {
    const plain = (status: number, text: string, more: Record<string, string> = {}) =>
      new Response(method === "HEAD" ? null : `${text}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8", ...SAFE_HEADERS, ...more } });
    if (method !== "GET" && method !== "HEAD") return plain(405, "GET only", { allow: "GET, HEAD" });
    const entry = this.#find(id);
    if (!entry) return plain(404, `This link doesn't work any more. A bought answer can be downloaded for ${this.hours} hours.`);
    if (method === "GET") {
      if (entry.downloads >= DOWNLOADS) return plain(410, `This answer has been downloaded ${DOWNLOADS} times, which is the most a link allows.`);
      const now = this.#now(), running = [...this.#running];
      if (running.filter((d) => d.entry.tag === entry.tag).length < OPEN_PER_ACCOUNT && running.length >= OPEN_IN_ALL) {
        const speed = (d: Download) => d.sent / (now - d.began);
        running.filter((d) => now - d.began > SAFE_SECONDS).sort((a, b) => speed(a) - speed(b))[0]?.stop();
      }
      if (running.filter((d) => d.entry.tag === entry.tag).length >= OPEN_PER_ACCOUNT || this.#running.size >= OPEN_IN_ALL)
        return plain(429, "Too many downloads at once. Try again in a minute.", { "retry-after": "60" });
    }
    // Counted before anything is awaited, so that requests arriving together don't all get through
    const get = method === "GET";
    let stopped = false;
    const run: Download = { entry, began: this.#now(), sent: 0, stop: () => ((stopped = true), this.#running.delete(run)) };
    if (get) entry.downloads++, this.#running.add(run);
    const f = await this.#openFile(entry, id).catch(() => null);
    if (!f || stopped) return this.#running.delete(run), await f?.close(), plain(404, "This answer can't be read any more.");
    const { meta } = f;
    if (this.#o.closed?.(meta.host, meta.payTo)) return this.#running.delete(run), await f.close(), plain(403, "Allotr is closed to the seller of this answer, so it can't be downloaded any more.");
    const headers = {
      ...SAFE_HEADERS,
      "content-type": meta.text ? "text/plain; charset=utf-8" : meta.type,
      "content-length": String(meta.size),
      "content-disposition": `attachment; filename="${meta.name}"`,
    };
    if (!get) return await f.close(), new Response(null, { headers });
    let i = 0, left = meta.size;
    let timer: ReturnType<typeof setInterval>;
    let last = this.#now();
    const end = async () => {
      clearInterval(timer);
      this.#running.delete(run);
      await f.close().catch(() => {});
    };
    const body = new ReadableStream<Uint8Array>({
      start: (c) => {
        run.stop = () => {
          if (stopped) return;
          stopped = true;
          c.error(new Error("the download was ended"));
          void end();
        };
        // A reader that takes nothing would hold its place for good
        timer = setInterval(() => {
          const now = this.#now();
          if (now - last > STALLED_SECONDS || now - run.began > DOWNLOAD_SECONDS) run.stop();
        }, 5000);
        timer.unref();
      },
      pull: async (c) => {
        last = this.#now();
        try {
          if (left > 0) {
            const p = await f.piece(i++);
            if (stopped) return;
            left -= p.length;
            run.sent += p.length;
            c.enqueue(p);
          }
          if (left <= 0) (stopped = true), await end(), c.close();
        } catch (e) {
          if (stopped) return;
          stopped = true;
          await end();
          c.error(e);
        }
      },
      cancel: () => ((stopped = true), end()),
    }, { highWaterMark: 0 });
    return new Response(body, { headers });
  }

  #find(id: string): Entry | undefined {
    const e = ID.test(id) ? this.#entries.get(nameOf(id)) : undefined;
    return e?.ready && e.until > this.#now() ? e : undefined;
  }

  async #openFile(entry: Entry, id: string): Promise<{ meta: AnswerMeta; piece: (i: number) => Promise<Buffer>; close: () => Promise<void> } | null> {
    let f: FileHandle;
    try {
      f = await open(join(this.#o.dir, entry.file), "r");
    } catch {
      return null; // dropped a moment ago
    }
    try {
      const key = digest("key", id).digest();
      const exactly = async (at: number, length: number) => {
        const b = Buffer.alloc(length);
        for (let got = 0; got < length; ) {
          const { bytesRead } = await f.read(b, got, length - got, at + got);
          if (!bytesRead) throw new Error("a kept answer is shorter than it should be");
          got += bytesRead;
        }
        return b;
      };
      const length = (await exactly(0, 4)).readUInt32BE();
      if (length > 4096) throw new Error("a kept answer isn't readable");
      const meta = JSON.parse(unseal(key, 0, await exactly(4, length)).toString()) as AnswerMeta;
      const at = 4 + length;
      return { meta, close: () => f.close(), piece: async (i) => unseal(key, i + 1, await exactly(at + i * (PIECE + SEAL), Math.min(PIECE, meta.size - i * PIECE) + SEAL)) };
    } catch (e) {
      await f.close();
      throw e;
    }
  }

  #drop(name: string, e: Entry): void {
    this.#entries.delete(name);
    // An open file would keep its space, and nobody would count it
    for (const d of [...this.#running]) if (d.entry === e) d.stop();
    if (e.ready)
      try {
        rmSync(join(this.#o.dir, e.file), { force: true });
      } catch (err) {
        this.#failed("⚠ a kept answer couldn't be removed", err);
      }
  }

  #makeRoom(tag: string, size: number, paid: boolean): boolean {
    const perAccount = this.#o.maxPerAccount ?? 50_000_000;
    let inAll = 1_000_000_000;
    if (this.#o.volume) {
      const v = this.#o.volume();
      inAll = Math.min(inAll, v.total * 0.15);
      // Dropping others to get there would help only until something else fills the volume
      const onTheWay = [...this.#entries.values()].reduce((sum, e) => sum + (e.ready ? 0 : e.bytes), 0);
      if (v.free - onTheWay - size < Math.min(v.total * 0.25, 1_000_000_000)) return this.#o.log?.("⚠ a bought answer wasn't kept: too little free space on the volume"), false;
    }
    if (size > perAccount || size > inAll) return false;
    const sums = new Map<string, number>([[tag, 0]]);
    let total = size;
    for (const e of this.#entries.values()) sums.set(e.tag, (sums.get(e.tag) ?? 0) + e.bytes), (total += e.bytes);
    while (sums.get(tag)! + size > perAccount || total > inAll) {
      const own = sums.get(tag)! + size > perAccount;
      const from = own ? tag : [...sums].reduce((a, b) => (b[1] > a[1] ? b : a))[0];
      const all = [...this.#entries];
      const oldest = all.find(([, e]) => e.ready && !e.paid && (!own || e.tag === tag)) ?? (own || paid ? all.find(([, e]) => e.tag === from && e.ready) : undefined);
      if (!oldest) return false; // only ones that are being written right now, or paid ones that an unpaid one would push out
      const { tag: whose, bytes } = oldest[1];
      this.#drop(...oldest);
      sums.set(whose, sums.get(whose)! - bytes);
      total -= bytes;
    }
    return true;
  }
}

/**
 * A seller wrote what is in there: it is only ever saved, never shown as a page of ours. It isn't kept by caches or found by search
 * engines, and the address (whoever knows it can open the answer) isn't told to other sites.
 */
const SAFE_HEADERS = {
  "cache-control": "private, no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox",
  "referrer-policy": "no-referrer", "x-robots-tag": "noindex",
};

/** The first `chars` characters of a UTF-8 text, whole letters only. */
export function headOf(bytes: Uint8Array, chars: number): string {
  // At most 4 bytes a letter; `stream` leaves out a letter that is cut at the end
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(0, chars * 4), { stream: true });
  if (text.length <= chars) return text;
  const code = text.charCodeAt(chars - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? chars - 1 : chars);
}

/**
 * The links' requests: by host when the links have a name of their own (files.<the sellers' domain>), else by path (/files/… at our own
 * address). Null = not one of them.
 */
export function answerLinks(o: { answers: KeptAnswers; base: string }): (req: Request) => Promise<Response> | null {
  const { hostname, pathname } = new URL(o.base);
  return (req) => {
    if ((req.headers.get("host") ?? "").toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "") !== hostname) return null;
    const path = new URL(req.url).pathname;
    return path.startsWith(pathname) ? o.answers.download(path.slice(pathname.length), req.method) : null;
  };
}
