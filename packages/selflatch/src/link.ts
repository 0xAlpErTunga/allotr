// The service's side of the watcher outside (outside.ts): everything it is about to sign is written down there too before the signature leaves.

import { OverLimit } from "./brakes.ts";
import type { Stop } from "./latch.ts";
import type { State } from "./state.ts";
import type { Wallet } from "./watch.ts";
import { ask, checkKey, MAX_BODY, Unreachable, type Answer, type Note, type Said } from "./wire.ts";

export type Outside = {
  url: string;
  /** At least 32 random bytes in hex; the watcher has the same. */
  key: string;
  /** "refuse": nothing is signed without its receipt. Then a theft is told from a payment there at once, and whoever cuts the line stops your
      payments. "sign": signing goes on, and what it missed is sent as soon as it can be reached; until then it can only say that it can't tell. */
  whenUnreachable: "sign" | "refuse";
  timeoutMs?: number; // 3,000
  fetch?: typeof fetch;
};

const BOX = "guard-outbox", TOLD = "guard-told-wallets", BATCH = 100, MOST = 20_000; // notes that wait for the watcher, at most
const PAUSE = 10_000; // ms after a failure in which a signature doesn't wait for another one
/** `keep`: its signature goes out, or is out already, whatever the watcher says: so it stays until the watcher has it. */
type Waiting = { id: string; at: number; note: Note; keep: boolean; done?: () => void; fail?: (e: unknown) => void };
const STRANGE = 60_000; // ms after which what another process on this database hasn't said is said by this one: that one may have died

type LinkOptions = { outside: Outside; state: State; log: (l: string) => void; says: () => { version?: string; stop?: Stop; yours?: true }; wallets: () => Promise<readonly Wallet[]>; heard: (a: Answer) => void; ms?: () => number };

export class Link {
  readonly #o: LinkOptions;
  readonly #waiting = new Map<string, Waiting>(); // also what is on its way
  #queue: Waiting[] = [];
  #later: Waiting[] = []; // what the watcher couldn't write down: with the next beat
  #flying = 0;
  #n = 0;
  #failed = -Infinity;
  #last = 0;
  #told = 0; // when it was last written down that the watcher answered

  constructor(o: LinkOptions) {
    checkKey(o.outside.key);
    this.#o = o;
    this.#fetch(() => true); // from before a restart
  }
  #fetch(which: (at: number) => boolean): void {
    const { state } = this.#o;
    for (const k of state.keys(BOX)) {
      const text = this.#waiting.has(k) || !which(Number(k.split("-")[0])) ? undefined : state.get(BOX, k); // its own process may have said it just now
      if (!text) continue;
      const w: Waiting = { id: k, keep: true, ...(JSON.parse(text) as { at: number; note: Note }) };
      this.#waiting.set(k, w);
      this.#queue.push(w);
    }
  }
  /** ms, each later than the one before: the watcher goes by it. */
  #now = () => (this.#last = Math.max((this.#o.ms ?? Date.now)(), this.#last + 1));
  get #strict() {
    return this.#o.outside.whenUnreachable === "refuse";
  }

  /** Done when the watcher has it, or when signing goes on without. Throws when nothing may be signed. `anyway`: it is signed even if the
      watcher can't be reached, because everything is shut and the money has to get out. */
  async note(said: Note, anyway = false): Promise<void> {
    const at = this.#now(), id = `${at}-${process_()}-${++this.#n}`, note: Note = { ...said, id, ...(this.#strict ? {} : { at }) }, keep = anyway || !this.#strict, w: Waiting = { id, at, note, keep }, { state } = this.#o;
    if (keep) {
      if (this.#waiting.size >= MOST) throw new Error(`selflatch: the watcher outside has missed ${MOST} signatures; nothing more is signed until it can be reached`);
      state.set(BOX, w.id, JSON.stringify({ at, note }));
    }
    this.#waiting.set(w.id, w);
    this.#queue.push(w);
    if (keep && Date.now() - this.#failed < PAUSE) return; // beat() tries again
    const sent = new Promise<void>((done, fail) => ((w.done = done), (w.fail = fail)));
    this.#pump();
    try {
      await sent;
    } catch (e) {
      if (!keep || !(e instanceof Unreachable)) throw e;
    }
  }

  #pump(): void {
    while (this.#queue.length && this.#flying < 4) {
      const batch = this.#cut();
      this.#flying++;
      // An answer that was lost: the watcher has counted it, so the same is said once more rather than something new after it
      const fine = this.#failed === -Infinity;
      void this.#send(batch, [], this.#strict && fine).catch(() => {}).finally(() => (this.#flying--, this.#queue.length && Date.now() - this.#failed >= PAUSE && this.#pump()));
    }
  }
  /** One that can't be taken out now is only said once more. Whoever waits for its signature mustn't wait for that. */
  #drop(w: Waiting): void {
    try {
      this.#o.state.delete(BOX, w.id);
    } catch (e) {
      this.#o.log(`couldn't take out what the watcher outside has heard (${String((e as Error)?.message ?? e).slice(0, 120)})`);
    }
  }
  /** As many as go into one word. */
  #cut(): Waiting[] {
    let n = 0;
    for (let size = 0; n < Math.min(BATCH, this.#queue.length); n++) if ((size += JSON.stringify(this.#queue[n]!.note).length + 1) > MAX_BODY / 2 && n) break;
    return this.#queue.splice(0, n);
  }
  async #send(batch: Waiting[], wallets: Said["wallets"] = [], twice = false): Promise<Answer> {
    const { outside, state, says } = this.#o, mine = new Set(batch.map((w) => w.id)), at = this.#now();
    // What another process on this database still has to say counts too
    const open = this.#strict ? [...this.#waiting.keys()] : [...new Set([...this.#waiting.keys(), ...state.keys(BOX)])], upTo = open.reduce((a, id) => (mine.has(id) ? a : Math.min(a, Number(id.split("-")[0]))), at);
    const prev = Number(state.get("guard", "outside-answered") ?? 0);
    try {
      const word = (at: number) => ask<Answer>(outside, "service", { at, notes: batch.map((w) => w.note), upTo, strict: this.#strict, wallets, ...(prev ? { prev } : {}), ...says() } satisfies Said, at);
      const a = await word(at).catch((e) => (twice && e instanceof Unreachable ? word(this.#now()) : Promise.reject(e as Error)));
      if (a.refused?.length !== batch.length) throw new Error("selflatch: the watcher outside didn't answer for everything");
      this.#failed = -Infinity;
      if (at - this.#told > 60_000) (state.set("guard", "outside-answered", String(at)), (this.#told = at));
      batch.forEach((w, i) => {
        if (a.refused[i]?.later && w.keep) return void this.#later.push({ id: w.id, at: w.at, note: w.note, keep: true });
        this.#waiting.delete(w.id);
        if (w.keep) this.#drop(w);
      });
      try {
        this.#o.heard(a); // it may say that everything is stopped: then that is known before the signature goes out
      } finally {
        batch.forEach((w, i) => {
          const no = a.refused[i];
          if (!no) return w.done?.();
          if (no.later) return w.fail?.(new Unreachable(`selflatch: the watcher outside couldn't write it down (${no.what}); nothing was signed`));
          if (!w.fail) this.#o.log(`!!! URGENT the watcher outside wouldn't have let this be signed, but it was while it couldn't be reached: ${no.what}`);
          w.fail?.(no.brake ? new OverLimit(no.brake, no.what, no.again) : new Error(`selflatch: ${no.what}; nothing was signed`));
        });
      }
      return a;
    } catch (e) {
      if (e instanceof Unreachable) this.#failed = Date.now();
      for (const w of batch) {
        if (!this.#waiting.has(w.id)) continue;
        if (w.keep && (!w.fail || e instanceof Unreachable)) this.#later.push({ id: w.id, at: w.at, note: w.note, keep: true }); // for the next beat
        else {
          this.#waiting.delete(w.id);
          if (w.keep) this.#drop(w);
        }
        w.fail?.(e);
      }
      // Nobody waits in a line that leads nowhere: with "sign" it goes out now, and the watcher hears of it with the next beat
      if (e instanceof Unreachable) for (const w of this.#queue.splice(0)) (w.keep ? this.#later.push({ id: w.id, at: w.at, note: w.note, keep: true }) : this.#waiting.delete(w.id), w.fail?.(e));
      throw e;
    }
  }

  /** That it is there, and whatever the watcher missed. Throws while it can't be reached. */
  async beat(): Promise<Answer> {
    this.#fetch((at) => Math.abs(this.#now() - at) > STRANGE);
    this.#queue.unshift(...this.#later.splice(0));
    const { state } = this.#o, all = await this.#o.wallets(), told = new Set(state.keys(TOLD)), fresh = all.filter((w) => !told.has(w.address.toLowerCase()));
    let a: Answer | undefined;
    do {
      const wallets = fresh.splice(0, 500).map(({ address, name }) => ({ address: address.toLowerCase(), ...(name ? { name: name.slice(0, 80) } : {}) }));
      a = await this.#send(this.#cut(), wallets);
      for (const w of wallets) state.set(TOLD, w.address, "1");
    } while (fresh.length || this.#queue.length);
    // It knows fewer than it was told of: its memory is new, or an older copy. Everything once more, with the next beat
    if (a.known < state.keys(TOLD).length) for (const w of state.keys(TOLD)) state.delete(TOLD, w);
    return a;
  }
}
/** Tells two processes that share a database apart, and one from the same one before a restart. */
let mine: string | undefined;
const process_ = () => (mine ??= crypto.randomUUID().slice(0, 8));
