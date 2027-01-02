// A line to a node that says at once when something happens with your wallets, so that the watch (watch.ts) doesn't have to ask all the time.
// It only ever makes the watch look earlier: what is announced here proves nothing, and the search every two minutes goes on and finds what
// this line left out. It also tells when this line should have announced something and didn't.
//
// It costs by what is announced, not by time: nearly nothing while nothing happens. What anyone can fake (transfers of nothing) is dropped here.

import { pad, type Address, type Hex } from "viem";
import { readLog, TOPICS, type Out, type RawLog } from "./chain.ts";

const PER_LINE = 500; // wallets in one subscription
const ANSWER = 10_000, PULSE = 30_000, WALLETS = 15_000; // ms: an answer is late; a sign of life is asked for; new wallets are looked for
const GATHER = 200; // ms for the rest of a transaction's events
const HOLD = 6 * 3_600_000; // a new line from time to time: one that only seems alive doesn't stay for ever
const WARM = 60; // seconds after a wallet was added before silence about it counts
const REMEMBER = 3_600; // seconds
/** A timer that alone doesn't keep the process alive, where there is such a thing. */
export const idle = <T>(timer: T): T => ((timer as { unref?: () => unknown }).unref?.(), timer);

export type Live = {
  /** Throws if nothing would be announced now. */
  check(): void;
  /** What the search found on the chain, and about when it happened: was it announced? */
  found(o: Out, at: number): void;
};

/** The same provider's address for a line that stays open. Only where it is known to be the same (Alchemy); `set`: another one, or "off". */
export function liveUrl(rpc: readonly string[], set: string | undefined): string | undefined {
  if (set) return set === "off" ? undefined : set;
  const alchemy = rpc.find((u) => /^https:\/\/[a-z0-9-]+\.g\.alchemy\.com\//i.test(u));
  return alchemy?.replace(/^https/i, "wss");
}

type Sock = Pick<WebSocket, "send" | "close" | "addEventListener">;
type Line = { sock: Sock; ask: (method: string, params: unknown[]) => Promise<unknown>; wallets: Map<string, number>; timers: NodeJS.Timeout[]; dead: boolean };

export type LiveOptions = {
  url: string;
  chainId: number | (() => number | Promise<number>);
  token: Address;
  /** Events of another contract to hear of over the same line, e.g. of one that holds your users' permissions. In the order they happened. */
  also?: { address: Address; topics: readonly Hex[]; seen: (log: RawLog) => void };
  wallets: () => Promise<readonly string[]>;
  log: (line: string) => void;
  open?: (url: string) => Sock;
  now?: () => number;
};
type Listener = (found: Out[]) => Promise<void>;

export class LiveWatch implements Live {
  readonly #o: LiveOptions;
  #to: Listener | undefined;
  #line: Line | undefined;
  #why = "it isn't connected yet";
  #deaf: string | undefined;
  #tries = 0;
  #retry: NodeJS.Timeout | undefined;
  #closed = false;
  readonly #told = new Map<string, number>(); // transaction → when it was announced
  readonly #open = new Map<string, Out[]>(); // transactions whose events are still coming in

  constructor(o: LiveOptions) {
    this.#o = o;
  }
  #now = () => this.#o.now?.() ?? Math.floor(Date.now() / 1000);

  start(to: Listener): void {
    this.#to = to;
    void this.#connect();
  }
  close(): void {
    this.#closed = true;
    clearTimeout(this.#retry);
    if (this.#line) this.#end(this.#line);
  }

  check(): void {
    if (!this.#line) throw new Error(this.#why);
    if (this.#tries) throw new Error(`it is only just open again (${this.#why})`);
    if (this.#deaf) throw new Error(this.#deaf);
  }

  found(o: Out, at: number): void {
    if (this.#told.has(o.tx)) return void (this.#deaf = undefined);
    const since = this.#line?.wallets.get(o.from.toLowerCase());
    if (since === undefined || at < since + WARM || this.#connecting || this.#now() - at > REMEMBER / 2) return;
    this.#deaf = `it didn't announce transaction ${o.tx}`;
    this.#o.log(`${this.#deaf}; a new line is opened`);
    void this.#connect();
  }

  /** Opens a new line, and only then lets go of the old one. */
  #connecting = false;
  async #connect(): Promise<void> {
    if (this.#connecting || this.#closed) return;
    this.#connecting = true;
    clearTimeout(this.#retry);
    let line: Line | undefined;
    try {
      line = await this.#dial();
      const { chainId } = this.#o;
      if (Number(await line.ask("eth_chainId", [])) !== (typeof chainId === "function" ? await chainId() : chainId)) throw new Error("it leads to another network");
      if (this.#o.also) await this.#subscribe(line, { address: this.#o.also.address, topics: [this.#o.also.topics] });
      await this.#follow(line);
      if (line.dead || this.#closed) throw new Error("it was closed again at once");
      const old = this.#line;
      this.#line = line;
      if (old) this.#end(old);
      this.#o.log(`money leaving ${line.wallets.size} wallets is announced at once`);
      const mine = line;
      const every = (ms: number, job: () => unknown) => mine.timers.push(idle(setInterval(() => void (async () => job())().catch((e) => this.#lost(mine, (e as Error).message)), ms)));
      every(PULSE, async () => (await mine.ask("eth_chainId", []), mine.dead || (this.#tries = 0))); // one that is closed again at once counts as not open
      let following = false;
      every(WALLETS, async () => {
        if (following) return;
        following = true;
        await this.#follow(mine).finally(() => (following = false));
      });
      every(HOLD, () => this.#connect());
    } catch (e) {
      if (line) this.#end(line);
      this.#why = (e as Error).message;
      this.#later((e as Error).message);
    } finally {
      this.#connecting = false;
    }
  }
  #later(why: string): void {
    if (this.#closed) return;
    const ms = Math.min(this.#tries < 15 ? 60_000 : 300_000, 1_000 * 2 ** this.#tries++); // a node that doesn't even answer a goodbye leaves a socket behind each time
    if (this.#tries === 1 || this.#tries % 30 === 0) this.#o.log(`the line that announces money leaving our wallets doesn't stand (${why}); the search every two minutes goes on`);
    clearTimeout(this.#retry);
    this.#retry = idle(setTimeout(() => void this.#connect(), ms * (0.75 + Math.random() / 2)));
  }
  #lost(line: Line, why: string): void {
    if (line.dead) return;
    this.#end(line);
    if (this.#line !== line) return; // one that wasn't in use yet says it itself
    this.#line = undefined;
    this.#why = why;
    this.#later(why);
  }
  #end(line: Line): void {
    line.dead = true;
    for (const t of line.timers) clearInterval(t);
    try {
      line.sock.close();
    } catch {}
  }

  #dial(): Promise<Line> {
    return new Promise((done, fail) => {
      let sock: Sock;
      try {
        sock = (this.#o.open ?? ((u) => new WebSocket(u)))(this.#o.url);
      } catch {
        throw new Error("its address is wrong");
      }
      const waiting = new Map<number, { done: (v: unknown) => void; fail: (e: Error) => void }>();
      let id = 0;
      const ask = (method: string, params: unknown[]) => new Promise<unknown>((ok, no) => {
        const n = ++id, late = idle(setTimeout(() => (waiting.delete(n), no(new Error("it doesn't answer"))), ANSWER));
        waiting.set(n, { done: (v) => (clearTimeout(late), ok(v)), fail: (e) => (clearTimeout(late), no(e)) });
        try {
          sock.send(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }));
        } catch (e) {
          waiting.delete(n);
          clearTimeout(late);
          no(e as Error);
        }
      });
      const line: Line = { sock, ask, wallets: new Map(), timers: [], dead: false };
      const opening = idle(setTimeout(() => gone("it doesn't open"), ANSWER));
      // The address holds the provider's key: an error's own text is never passed on
      const gone = (why: string) => {
        clearTimeout(opening);
        for (const w of waiting.values()) w.fail(new Error(why));
        waiting.clear();
        fail(new Error(why));
        this.#lost(line, why);
        this.#end(line);
      };
      sock.addEventListener("open", () => (clearTimeout(opening), done(line)));
      sock.addEventListener("close", (e) => gone(`it was closed (${(e as CloseEvent).code ?? "?"})`));
      sock.addEventListener("error", () => gone("it broke off"));
      sock.addEventListener("message", (e) => {
        let m: { id?: number; result?: unknown; error?: { code?: number }; method?: string; params?: { result?: RawLog } };
        try {
          m = (JSON.parse(String((e as MessageEvent).data)) ?? {}) as typeof m;
        } catch {
          return;
        }
        if (m.method === "eth_subscription" && m.params?.result) return this.#event(m.params.result);
        const w = m.id === undefined ? undefined : waiting.get(m.id);
        if (!w) return;
        waiting.delete(m.id!);
        if (m.error || m.result === undefined) w.fail(new Error(`the node refuses (${m.error?.code ?? "no answer"})`));
        else w.done(m.result);
      });
    });
  }

  async #subscribe(line: Line, filter: { address: Address; topics: unknown[] }): Promise<void> {
    await line.ask("eth_subscribe", ["logs", filter]);
  }
  /** The wallets that aren't followed yet. */
  async #follow(line: Line): Promise<void> {
    const fresh = [...new Set((await this.#o.wallets()).map((w) => w.toLowerCase()))].filter((w) => !line.wallets.has(w));
    for (let i = 0; i < fresh.length; i += PER_LINE) {
      const part = fresh.slice(i, i + PER_LINE);
      await this.#subscribe(line, { address: this.#o.token, topics: [TOPICS, part.map((w) => pad(w as Hex))] });
      for (const w of part) line.wallets.set(w, this.#now());
    }
  }

  #event(l: RawLog): void {
    if (l.removed) return;
    try {
      if (this.#o.also?.topics.includes(l.topics[0])) return this.#o.also.seen(l);
      const o = readLog(l);
      if (o.kind === "transfer" && o.value === 0n) return;
      if (!this.#told.has(o.tx)) {
        const now = this.#now();
        for (const [tx, at] of this.#told) if (now - at > REMEMBER) this.#told.delete(tx); else break;
        this.#told.set(o.tx, now);
      }
      const have = this.#open.get(o.tx);
      if (have) return void have.push(o);
      const all = [o];
      this.#open.set(o.tx, all);
      idle(setTimeout(() => (this.#open.delete(o.tx), void this.#to?.(all)), GATHER));
    } catch (e) {
      this.#o.log(`an announcement couldn't be read (${(e as Error).message.split("\n")[0]})`);
    }
  }
}
