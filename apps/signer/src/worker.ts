// The signer as a Cloudflare Worker. One Durable Object holds the book (book.ts), so every signature passes through one place that decides;
// the sealed key is opened, used and forgotten in the Worker.
//
// Secrets (wrangler secret put): SEAL_KEY opens the agents' keys, SERVER_KEY is shared with the server, ALERT_KEY sends the owner's emails,
// RPC_URL the chain. Not one of them is ever returned, logged or put in an error.

import { DurableObject } from "cloudflare:workers";
import { getAddress, hashTypedData, type Address, type Hex, type LocalAccount } from "viem";
import type { Phone } from "selflatch/phone";
import { revokeTypedData } from "@allotrxyz/spend-controller";
import { limitKey } from "@allotrxyz/shared";
import { networkByKey, type NetworkInfo } from "@allotrxyz/shared/networks";
import { AUTH_MAC, authentic } from "./auth.ts";
import { Refused, readAsk, type Ask, type WireAsk } from "./asks.ts";
import { Book, type Kept, type Look, type LookRow, type Sql, type Verdict } from "./book.ts";
import { chainFacts } from "./chain.ts";
import { Eye, type Seen } from "./eye.ts";
import { carryOut, endings, readOrder, type Ending, type Order } from "./owner.ts";
import { ownerPage } from "./page.ts";
import { phones } from "./phones.ts";
import { Sealer, SealError } from "./seal.ts";

export type Env = {
  BOOK: DurableObjectNamespace<BookObject>;
  NETWORK: string;
  OWN_FEE_ADDRESSES: string; // comma-separated: where top-up and refund fees may go
  OWNERS: string; // comma-separated: the wallets whose orders count
  SEAL_KEY: string;
  SEAL_KEY_OLD?: string;
  SERVER_KEY: string;
  RPC_URL?: string;
  RESTORED?: string; // the book was put back to an earlier day at this time (unix seconds, eye.ts)
  LOG_CHUNK?: string; // blocks RPC_URL takes in one search (eth_getLogs): the more, the fewer requests the eye needs
  ALERT_KEY?: string; // Resend, allowed to send only
  ALERT_FROM?: string;
  ALERT_TO?: string;
  PHONE_NTFY?: string; // rings a phone too (phones.ts)
  PHONE_PUSHOVER?: string;
  OWNER_RATE?: { limit(o: { key: string }): Promise<{ success: boolean }> };
};

const bookOf = (env: Env) => env.BOOK.get(env.BOOK.idFromName("book"), { locationHint: "weur" });
const MAX_BODY = 512 * 1024, MAX_ASKS = 200, MAX_KEYS = 200;
const list = (s: string | undefined): Address[] => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean).map((x) => getAddress(x));

export class BookObject extends DurableObject<Env> {
  readonly #book: Book;
  readonly #eye: Eye;
  readonly #chain: ReturnType<typeof chainFacts>;
  #looking = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const n = networkByKey(env.NETWORK), s = ctx.storage.sql;
    const sql: Sql = { all: (q, ...p) => s.exec(q, ...p).toArray(), run: (q, ...p) => void s.exec(q, ...p), tx: (fn) => ctx.storage.transactionSync(fn) };
    const alert = (subject: string, text: string, urgent = false) => {
      ctx.waitUntil(this.#mail(`[${n.name}] ${subject}`, text));
      if (urgent) for (const ring of phones(env)) ctx.waitUntil(this.#ring(ring, `${n.name}: ${subject}`));
    };
    this.#chain = chainFacts(n, env.RPC_URL, Number(env.LOG_CHUNK) || undefined);
    this.#book = new Book({ sql, chain: this.#chain, usdc: n.usdc.address, alert, size: () => s.databaseSize ?? 0 });
    this.#eye = new Eye({ sql, book: this.#book, network: n, rpcUrls: env.RPC_URL, chunk: Number(env.LOG_CHUNK) || undefined, restored: env.RESTORED, feeAddresses: list(env.OWN_FEE_ADDRESSES), alert });
  }

  /** The eye's round. Cloudflare calls it once the time is up; whatever happens in it, the next one is set first. */
  async alarm(): Promise<void> {
    await this.#again(this.#eye.pause());
    if (Date.now() - this.#looking < 15 * 60_000) return; // one that was cut off never says that it is over
    this.#looking = Date.now();
    try {
      await this.#eye.look();
    } finally {
      this.#looking = 0;
    }
  }
  /** Every ten minutes, by another clock of Cloudflare's: if the alarm is gone or stands still, it is set again. */
  async wake(): Promise<void> {
    const at = await this.ctx.storage.getAlarm().catch(() => null);
    if ((at === null || at < Date.now() - 60_000) && !(await this.#again(0))) await this.alarm(); // it can't be set: then the look is here
    this.#eye.blind();
  }
  /** With a full disk that may fail, and then the look has to go on all the same. */
  async #again(ms: number): Promise<boolean> {
    try {
      await this.ctx.storage.setAlarm(Date.now() + ms);
      return true;
    } catch (e) {
      console.error(`!!! the eye's next look couldn't be set: ${(e as Error).name}`);
      return false;
    }
  }

  async #ring(phone: Phone, short: string): Promise<void> {
    for (let i = 0; i < 4; i++) {
      try {
        return await phone({ urgent: true, short, text: short });
      } catch {
        console.error("the phone couldn't be reached");
      }
      await new Promise((r) => setTimeout(r, 3_000 * (i + 1)));
    }
  }

  async #mail(subject: string, text: string): Promise<void> {
    const { ALERT_KEY: key, ALERT_FROM: from, ALERT_TO: to } = this.env;
    console.error(`!!! ${subject}`);
    if (!key || !from || !to) return;
    for (let i = 0; i < 3; i++) {
      try {
        const r = await fetch("https://api.resend.com/emails", {
          method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ from, to: to.split(","), subject, text }), signal: AbortSignal.timeout(10_000),
        });
        if (r.ok) return;
        console.error(`the alert email was refused: HTTP ${r.status}`);
      } catch {
        console.error("the alert email couldn't be sent");
      }
      await new Promise((r) => setTimeout(r, 2_000 * (i + 1)));
    }
  }

  decide(asks: Ask[]): Promise<Verdict[]> {
    return this.#book.decide(asks);
  }
  lock(why: string, by: "server" | "signer") {
    return this.#book.lock(why, by);
  }
  adopted(agents: string[]): { code: string; message: string } | undefined {
    try {
      return void this.#book.adopted(agents);
    } catch (e) {
      if (e instanceof Refused) return { code: e.code, message: e.message };
      throw e;
    }
  }
  list(after: number) {
    return this.#book.list(after);
  }
  status(version?: string): ReturnType<Book["status"]> & { eye: Seen } {
    try {
      this.#book.hears(version);
    } catch (e) {
      console.error(`what the server said couldn't be written down: ${(e as Error).name}`); // a full disk: it has to hear of a theft all the same
    }
    return { ...this.#book.status(), eye: this.#eye.status() };
  }
  keep(all: Kept[]) {
    return this.#book.keep(all);
  }
  unkept(all: { grant: number; agent: string }[]) {
    return this.#book.unkept(all);
  }
  keepUntil() {
    return this.#book.keepUntil();
  }
  looked(l: Look): { seq: number } | { code: string; message: string } {
    try {
      return { seq: this.#book.looked(l) };
    } catch (e) {
      if (e instanceof Refused) return { code: e.code, message: e.message }; // its kind doesn't survive the way out of here
      throw e;
    }
  }
  looks(limit?: number): LookRow[] {
    return this.#book.looks(limit);
  }
  orderNumber() {
    return this.#book.orderNumber();
  }
  async order(o: Order): Promise<{ ok: true; status: ReturnType<typeof carryOut> & { eye: Seen; endings?: Ending[]; taken?: number; left?: number } } | { ok: false; code: string; message: string }> {
    try {
      const status = { ...carryOut(this.#book, o), eye: this.#eye.status() };
      return { ok: true, status: o.action === "revokes" ? { ...status, ...(await endings(this.#book.kept(), this.#chain, networkByKey(this.env.NETWORK))) } : status };
    } catch (e) {
      if (e instanceof Refused) return { ok: false, code: e.code, message: e.message };
      throw e;
    }
  }
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } });
const refusal = (code: string, message: string) => ({ error: { code, message } });

/** The body, or undefined once it is longer than allowed: what its length header says isn't relied on. */
async function bodyOf(req: Request): Promise<string | undefined> {
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY) return undefined;
  const parts: Uint8Array[] = [];
  let length = 0;
  for (const reader = req.body?.getReader(); reader; ) {
    const { done, value } = (await reader.read()) as { done: boolean; value?: Uint8Array };
    if (done) break;
    if ((length += value!.byteLength) > MAX_BODY) return void (await reader.cancel().catch(() => {}));
    parts.push(value!);
  }
  const all = new Uint8Array(length);
  let at = 0;
  for (const p of parts) (all.set(p, at), (at += p.byteLength));
  return new TextDecoder().decode(all);
}

let sealer: Sealer | undefined; // per instance: the keys are imported once

async function sign(asks: WireAsk[], env: Env, n: NetworkInfo, book: DurableObjectStub<BookObject>, later: (p: Promise<unknown>) => unknown): Promise<unknown[]> {
  const rules = { network: n, controller: n.spendController!.address, ownFeeAddresses: list(env.OWN_FEE_ADDRESSES), now: Math.floor(Date.now() / 1000) };
  const read = await Promise.all(asks.map(async (w) => {
    try {
      const ask = readAsk(w, rules);
      return { ask, account: await sealer!.account(ask.agent, w.key) }; // before it counts anywhere: a request without the agent's key is nothing
    } catch (e) {
      if (e instanceof Refused) return { refused: e };
      if (e instanceof SealError) return { refused: new Refused("key", e.message) };
      throw e;
    }
  }));
  const alarm = read.find((r) => r.refused?.alarm)?.refused;
  if (alarm) await book.lock(`The server asked for something it never asks for: ${alarm.message} (${alarm.code}). Somebody else may be using it.`, "signer");
  const good = read.flatMap((r) => (r.ask ? [r] : []));
  const verdicts = good.length ? await book.decide(good.map((r) => r.ask!)) : [];
  const due = good.flatMap((r, j): Due[] => { const v = verdicts[j]!; return v.ok && v.keep !== undefined ? [[v.keep, r.account!]] : []; }); // a list: another agent asked about the same grant mustn't take its place
  await later(keepEndings(due, n, book).catch((e) => console.error(`!!! the signatures that end grants couldn't be kept: ${(e as Error).name}`)));
  let i = 0;
  return Promise.all(read.map(async (r) => {
    if (!r.ask) return refusal(r.refused!.code, r.refused!.message);
    const v = verdicts[i++]!;
    return v.ok ? { signature: await r.account!.sign({ hash: r.ask.digest }) } : refusal(v.code, v.message);
  }));
}

/** For grants the signer meets for the first time: a signature that ends them, made now and kept (book.ts). Who has it can do nothing else with it. */
type Due = readonly [grant: number, account: LocalAccount];
async function keepEndings(due: readonly Due[], n: NetworkInfo, book: DurableObjectStub<BookObject>): Promise<void> {
  if (!due.length) return;
  const until = await book.keepUntil();
  await book.keep(await Promise.all(due.map(async ([grant, account]): Promise<Kept> => {
    const nonce = `0x${[...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("")}` as Hex;
    const td = revokeTypedData({ grantId: BigInt(grant), signer: account.address, nonce, deadline: BigInt(until), address: n.spendController!.address, chainId: n.chain.id });
    return { grant, agent: account.address, nonce, until, signature: await account.sign!({ hash: hashTypedData(td) }) };
  })));
}

export default {
  async scheduled(_event: unknown, env: Env): Promise<void> {
    await bookOf(env).wake();
  },
  async fetch(req: Request, env: Env, ctx?: { waitUntil(p: Promise<unknown>): void }): Promise<Response> {
    const url = new URL(req.url), n = networkByKey(env.NETWORK);
    const book = bookOf(env);
    if (req.method === "GET" && url.pathname === "/") return ownerPage(n);
    if (url.pathname === "/owner" && env.OWNER_RATE && !(await env.OWNER_RATE.limit({ key: limitKey(req.headers.get("cf-connecting-ip") ?? "") })).success) return json(refusal("rate_limited", "too many requests: try again in a minute"), 429);
    if (req.method === "GET" && url.pathname === "/owner") return json({ number: await book.orderNumber(), chainId: n.chain.id });
    if (url.pathname !== "/owner" && !req.headers.has(AUTH_MAC)) return json(refusal("unauthorized", "unauthorized"), 401);
    if (req.method !== "POST") return json(refusal("not_found", "nothing here"), 404);
    const body = await bodyOf(req);
    if (body === undefined) return json(refusal("too_large", "too large"), 413);

    const parse = (): Record<string, unknown> => {
      try {
        const v = JSON.parse(body) as unknown;
        if (typeof v === "object" && v !== null) return v as Record<string, unknown>;
      } catch {
        // below
      }
      throw new Refused("bad_request", "not JSON");
    };
    try {
      if (url.pathname === "/owner") {
        const b = parse();
        const r = await book.order(await readOrder(b.order, b.signature, list(env.OWNERS), n.chain.id, Math.floor(Date.now() / 1000)));
        return r.ok ? json(r.status) : json(refusal(r.code, r.message), 400);
      }
      if (!(await authentic(env.SERVER_KEY, "POST", url.pathname, req.headers, body))) return json(refusal("unauthorized", "unauthorized"), 401);
      sealer ??= new Sealer(n.chain.id, env.SEAL_KEY, env.SEAL_KEY_OLD);
      const b = parse(), rows = <T>(v: unknown, max: number): T[] => {
        if (!Array.isArray(v) || v.length > max) throw new Refused("bad_request", `a list of at most ${max}`);
        return v as T[];
      };
      switch (url.pathname) {
        case "/sign":
          return json({ results: await sign(rows<WireAsk>(b.asks, MAX_ASKS), env, n, book, (p) => (ctx ? ctx.waitUntil(p) : p)) });
        case "/agents": { // new agents: their keys are made here and leave sealed
          const count = Math.min(MAX_KEYS, Math.max(1, Number(b.count) || 1));
          return json({ agents: await Promise.all(Array.from({ length: count }, () => sealer!.create())) });
        }
        case "/adopt": { // the agents from before the signer: once, when the server moves over
          const keys = rows<string>(b.keys, MAX_KEYS);
          if (!keys.every((k) => typeof k === "string" && /^0x[0-9a-fA-F]{64}$/.test(k))) throw new Refused("bad_request", "not keys");
          const agents = await Promise.all(keys.map((k) => sealer!.seal(k as Hex)));
          const no = await book.adopted(agents.map((a) => a.address));
          if (no) throw new Refused(no.code, no.message);
          return json({ agents });
        }
        case "/keep": { // grants from before the signer kept a signature that ends each: for the button that ends them all
          const all = rows<{ agent: string; key: string; grant: number }>(b.grants, MAX_KEYS).filter((g) => Number.isSafeInteger(g?.grant) && g.grant > 0);
          const open = await book.unkept(all.map(({ grant, agent }) => ({ grant, agent: String(agent) })));
          const due = await Promise.all(all.filter((_, i) => open[i]).map(async (g): Promise<Due> => [g.grant, await sealer!.account(getAddress(g.agent), g.key)]));
          await keepEndings(due, n, book);
          return json({ kept: due.length });
        }
        case "/renew": // after SEAL_KEY was changed
          return json({ agents: await Promise.all(rows<{ address: string; key: string }>(b.agents, MAX_KEYS).map(async (a) => ({ address: a.address, key: await sealer!.renew(a.address, a.key) }))) });
        case "/lock":
          return json({ lock: await book.lock(typeof b.why === "string" && b.why ? b.why : "the server asked for it", "server") });
        case "/signed":
          return json({ signed: await book.list(Number(b.after) || 0) });
        case "/looked": { // somebody is about to look at a customer's spending history; there is no way to take a line back
          const r = await book.looked({ id: b.id, by: b.by, who: b.who, what: b.what, why: b.why } as Look);
          return "seq" in r ? json(r) : json(refusal(r.code, r.message), 400);
        }
        case "/looks":
          return json({ looks: await book.looks(Number(b.limit) || undefined) });
        case "/status":
          return json({ ...(await book.status(typeof b.version === "string" ? b.version : undefined)), feeAddresses: list(env.OWN_FEE_ADDRESSES) });
      }
      return json(refusal("not_found", "nothing here"), 404);
    } catch (e) {
      if (e instanceof Refused) return json(refusal(e.code, e.message), 400);
      if (e instanceof SealError) return json(refusal("key", e.message), 400);
      console.error(`!!! ${url.pathname}: ${(e as Error).name}`); // not its message: it may quote what it was given
      return json(refusal("internal", "the signer had a problem: try again"), 500);
    }
  },
} satisfies ExportedHandler<Env>;
