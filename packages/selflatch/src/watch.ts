// The watch: goes through everything that leaves your wallets and says when something can't have been you.
//
// Every two minutes it reads the chain from where it was, without leaving anything out; what a node announces at once (live.ts) it looks at
// within a second. Either way it decides by the transaction itself and by a second node, never by an announcement alone.
//
// Only what nobody can bring about without one of your keys is a proof. Whatever an outsider could cause too is reported and stops nothing:
// otherwise anybody could shut you down for the price of the noise.

import { formatUnits, type Address, type Hex } from "viem";
import { checkBooks, type Books } from "./books.ts";
import { strangers, tooMuch, type MoneyLogs, type Odd, type Out } from "./chain.ts";
import { idle, type Live } from "./live.ts";
import type { Ledger } from "./ledger.ts";
import type { State } from "./state.ts";

const MINUTE = 60, HOUR = 3_600, DAY = 86_400;
const AGAIN = 10 * MINUTE; // of the chain looked at once more each time: a node that was behind may have left something out
const SOON = [300, 300, 500, 500, 1_000, 1_000, 2_000, 2_000, 2_000, 5_000, 5_000, 10_000, 10_000, 20_000]; // ms between looks at something just announced; after that the next round has it
const BEHIND = 20; // seconds a search stays behind the newest block
// Names in the memory (State)
const MAIN = "guard", SEEN = "guard-seen", ASKING = "guard-asking", WAITING = "guard-waiting", SINCE = "guard-since";
const MOST_WAITING = 2_000; // beyond that the search waits too

/** Seconds, and requests to the node in one round. Whoever knows yours knows how long they have: set your own and keep them to yourself. */
export type WatchLimits = {
  gap: number; // longer than this without the watch: what was signed meanwhile may not be written down (older code, a restored copy)
  quiet: number; // what happened on the chain before that is no proof. Must be more than your longest signature is good for
  ask: number; // how long a second node is asked about something that would stop everything
  late: number; // so far behind the newest block is an error
  requests: number; // catching up after a pause goes over several rounds
  full: number; // of these with transfers in them, when somebody fills the chain with empty ones
  skipped: number; // parts of the chain still to be read in full; the oldest beyond that are given up, and it is said
  numbers: number; // wallets whose transaction number is compared with the list in one round, in turns (books.ts)
};
export const EXAMPLE_LIMITS: WatchLimits = { gap: 5 * MINUTE, quiet: 20 * MINUTE, ask: 5 * MINUTE, late: 20 * MINUTE, requests: 50, full: 30, skipped: 200, numbers: 5 };

export type Wallet = {
  address: string;
  /** Said with the address when something is wrong, e.g. whose it is. */
  name?: string;
  /** Where its money may go without anything written down, e.g. a cold wallet, or the pool it swaps in. */
  to?: readonly string[];
};
export type WalletGroup = {
  /** How far the chain was read is kept under this name: never change it. */
  key: string;
  /** All wallets whose keys are yours, or those among the ones named. Look them up each time: a wallet that is missing here isn't watched. */
  wallets(among?: readonly string[]): readonly Wallet[] | Promise<readonly Wallet[]>;
  /** They let others take their token (a swap does): that alone is no theft. */
  approvals?: boolean;
  /** They sign transactions the list doesn't have: their number isn't compared with it. */
  sends?: boolean;
  /** They are signed over to contracts on purpose (EIP-7702). */
  contracts?: boolean;
  /** What leaves them is told and stops nothing: wallets given up because their keys may be in other hands already. */
  notice?: boolean;
  /** Counts right after a start too. Only for wallets whose money never goes anywhere but `to`. */
  always?: boolean;
  /** Something else that only these wallets' keys can move, read elsewhere: e.g. what a contract takes from your users with their signature.
      As transfers from the wallet; `to` says where they may go. Announce it with hint(found, key). */
  logs?: Pick<MoneyLogs, "out" | "of" | "confirm">;
  /** What is said of one, if not that the token left the wallet. */
  say?: (o: Odd, w: Wallet) => string;
};

/** Something only one of your keys could have done. `seen`: what it is known by, so that it counts once. `group`, `odd`: where and what on the chain. */
export type Finding = { seen: string; what: string; group?: string; wallet?: Wallet; odd?: Odd };

/** "quiet": it happened while the watch was just starting. "unknown": the second node doesn't have it, or sees nothing wrong in it. "odd": something
    doesn't add up, but not in a way only a key could bring about. "waiting": whoever signs hasn't said yet what it signed until then (only with
    `settled`); it is looked at again as soon as that is known. */
export type Doubt = "quiet" | "unknown" | "odd" | "waiting";

export type WatchOptions = {
  logs: MoneyLogs;
  /** To look not only at what happened but also at how the wallets stand (books.ts): code, number, balance. */
  books?: Books;
  groups: readonly WalletGroup[];
  ledger: Ledger;
  state: State;
  token: { symbol: string; decimals: number };
  limits: WatchLimits;
  chunk: bigint; // blocks in one search
  blockSeconds: number;
  /** A node that announces at once; give its start() this watch's hint(). */
  live?: Live;
  /** A theft. Everything must be stopped when this returns; what it gives back (getting the money out, telling people) is awaited afterwards. */
  onProof(f: Finding): (() => Promise<void>) | undefined;
  /** Looks like one but proves nothing. */
  onDoubt(f: Finding, why: Doubt): void;
  /** Somebody fills the chain with empty transfers that name your wallets, maybe to hide something. Said at most every six hours. */
  onNoise(from: bigint, to: bigint): void;
  /** For a list that is kept somewhere else than where the signing is done: does it have by now everything that was signed up to then (unix
      seconds)? What isn't in it is no theft before. */
  settled?: (when: number) => boolean;
  /** True while nothing new has to be looked at because everything is stopped already. */
  shut?: () => boolean;
  log: (line: string) => void;
  now?: () => number; // unix seconds
  wait?: (ms: number) => Promise<void>;
};

const first = (e: unknown) => String((e as Error)?.message ?? e).split("\n")[0]!.slice(0, 160);
type Part = [from: bigint, to: bigint];
type Own = { tx: Hex; block: string; from: Address; at: number };
type Waiting = { at: number; since: number; told?: 1 };

/** All of them, one after the other, even when one can't be decided yet; that is said at the end. */
async function each<T>(all: readonly T[], job: (one: T) => Promise<void>): Promise<void> {
  const failed: unknown[] = [];
  for (const one of all) await job(one).catch((e) => void failed.push(e));
  if (failed.length) throw failed[0];
}

/** Called at a start and in every round: after a gap, what the chain shows from before proves nothing for a while. */
export function beat(state: State, now: number, limits: Pick<WatchLimits, "gap" | "quiet">, start = false, most = limits.quiet): void {
  // The clock was wrong when that was written: nothing would be a proof until it got there. Or it is wrong now: so that has to last an hour
  const far = Number(state.get(MAIN, "quiet-far") ?? 0);
  if (quietUntil(state) <= now + most) { if (far) state.delete(MAIN, "quiet-far"); }
  else if (!far || far > now) state.set(MAIN, "quiet-far", String(now));
  else if (now - far >= HOUR) state.set(MAIN, "quiet-until", String(now + most));
  if (start && now - Number(state.get(MAIN, "beat") ?? 0) > limits.gap) {
    state.set(MAIN, "quiet-until", String(Math.max(Math.min(quietUntil(state), now + most), now + limits.quiet))); // what it was told before may reach further
    if (!state.get(MAIN, "quiet-since")) state.set(MAIN, "quiet-since", String(now));
  } else if (state.get(MAIN, "quiet-since") && quietUntil(state) < now) state.delete(MAIN, "quiet-since");
  state.set(MAIN, "beat", String(now));
}
/** Until when what happened is no proof, unix seconds; 0 = never. */
export const quietUntil = (state: State): number => Number(state.get(MAIN, "quiet-until") ?? 0);

/** Throws when a service that is stopped and started all the time, or only woken now and then, has been quiet for much longer than one quiet time lasts:
    nothing it sees is ever a proof then, and it would look as if all were well. */
export function notQuietForEver(state: State, now: number, most: number): void {
  const since = Number(state.get(MAIN, "quiet-since") ?? 0);
  if (since && quietUntil(state) > now && now - since > most + 2 * HOUR) throw new Error(`it has been started again and again since ${new Date(since * 1000).toISOString()}, so nothing it saw could count as a theft yet. Let it run all the time, or set limits.gap to more than the time between two looks`);
}

export class WalletWatch {
  readonly #o: WatchOptions;
  readonly #now: () => number;
  readonly #asking = new Map<string, number>();
  readonly #busy = new Set<string>();
  #turn = 0; // the newest round
  readonly #read = new Map<string, bigint>(); // how far the chain was read, by group, if that couldn't be written down
  readonly #met = new Map<string, Set<string>>(); // wallets by group that aren't new

  constructor(o: WatchOptions) {
    this.#o = o;
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
  }

  #get = (key: string) => this.#o.state.get(MAIN, key);
  #set = (key: string, value: string) => this.#o.state.set(MAIN, key, value);
  /** For what must go on even when the disk is full. */
  #keep = (space: string, key: string, value: string) => {
    try {
      this.#o.state.set(space, key, value);
    } catch (e) {
      this.#o.log(`couldn't write ${key} (${first(e)})`);
    }
  };

  // ── Every two minutes ─────────────────────────────────────────────────

  /** One round. Throws when it couldn't look at everything; the next one goes on from there. Call it again only when it is done. */
  async round(): Promise<void> {
    const { logs, ledger, state, live, blockSeconds, limits, chunk } = this.#o, errors: unknown[] = [], turn = ++this.#turn;
    const apart = async (part: () => unknown) => void (await (async () => part())().catch((e) => void errors.push(e))); // one that fails doesn't hide what the others see
    await apart(() => {
      for (const k of state.keys(SEEN)) if (/^(?:waiting )?0x/.test(k) && this.#now() - Number(state.get(SEEN, k)) > 30 * DAY) state.delete(SEEN, k);
    });
    const newest = await logs.latest(), blocks = (seconds: number) => BigInt(Math.ceil(seconds / blockSeconds)), head = newest > blocks(BEHIND) ? newest - blocks(BEHIND) : 0n;
    // The number alone could be anything: a node that stands still, or one that has lost its place, would be believed that nothing happens
    const then = await logs.time(head).catch((e) => (errors.push(e), this.#now() - BEHIND)), off = this.#now() - then; // without it the look goes on, but it isn't a whole one
    if (off > limits.late) throw new Error(`the newest block of this node is ${Math.floor(off / 60)} minutes old: it stands still`);
    if (off < -limits.ask) throw new Error(`the newest block of this node is ${Math.floor(-off / 60)} minutes ahead of the clock here: one of them is wrong`);
    const scan = { chunk, head, again: blocks(AGAIN), late: blocks(limits.late), turn }, when = (block: bigint) => then - Number(head - block) * blockSeconds;
    await apart(() => this.#waited(when));
    for (const g of this.#o.groups) await apart(async () => {
      const wallets = await g.wallets();
      if (!g.always) this.#meet(g.key, wallets);
      await this.#scan(g.key, wallets.map((w) => w.address) as Address[], { ...scan, logs: g.logs ?? logs }, async (found) => {
        if (!g.logs) for (const o of found) if (o.kind !== "transfer" || o.value > 0n) live?.found(o, when(o.block));
        const odd = this.#odd(g, wallets, found), own = found.findLast((o) => o.kind === "auth" && !odd.some((x) => x.tx === o.tx));
        if (own) this.#keep(MAIN, `${g.key}-own`, JSON.stringify({ tx: own.tx, block: own.block.toString(), from: own.from, at: when(own.block) } satisfies Own)); // for drill()
        await each(odd, (o) => this.#robbed(g, wallets, o, when));
      });
      const books = this.#o.books;
      if (books && !g.logs && this.#get(g.key) === scan.head.toString()) await checkBooks({ // only once the search has got as far
        ...books, logs, state, token: this.#o.token, chunk, requests: limits.full, numbers: limits.numbers,
        signed: this.#o.settled && !this.#o.settled(when(scan.head)) ? false : ledger.numbers ? (w, a, b) => ledger.numbers!(w, a, b) : ledger.sent ? false : undefined,
        knows: (w, n) => ledger.knows(w, n), quietUntil: () => quietUntil(state), now: this.#now, log: this.#o.log, prove: (f, how) => this.prove(f, how),
        judge: (group, some, found) => each(this.#odd(group, some, found), (o) => this.#robbed(group, some, o, when)),
      }, g, wallets, scan.head).catch((e) => Promise.reject(new Error(`couldn't look at how the wallets stand: ${first(e)}`)));
    });
    // What a part of the chain still to be read may hold has to stay in the list, or your own payments there would be thefts
    await apart(() => ledger.prune?.(Math.min(this.#now(), then, ...this.#o.groups.map((g) => when(this.#readTo(g.key) ?? newest)))));
    if (errors.length) throw errors[0];
  }
  /** What a wallet did before it was first given to us isn't in the list and is no theft: it belonged to something else then. */
  #meet(key: string, wallets: readonly Wallet[]): void {
    const { state } = this.#o, at = this.#get(key);
    let met = this.#met.get(key);
    if (!met) this.#met.set(key, (met = new Set(state.keys(SINCE).filter((k) => k.startsWith(`${key} `)).map((k) => k.slice(key.length + 1)))));
    for (const { address } of wallets) {
      const w = address.toLowerCase();
      if (met.has(w)) continue;
      state.set(SINCE, `${key} ${w}`, at ?? "0", true); // up to there the chain was read without it
      met.add(w);
    }
  }
  /** Up to where everything was read in full. */
  #readTo(key: string): bigint | undefined {
    const at = this.#get(key);
    if (at === undefined) return undefined;
    return this.#skipped(key).reduce((least, [from]) => (from < least ? from : least), BigInt(at));
  }
  #skipped = (key: string) => (JSON.parse(this.#get(`${key}-skipped`) ?? "[]") as [string, string][]).map(([a, b]): Part => [BigInt(a), BigInt(b)]);

  /**
   * Would a theft be found today? Takes the last payment of yours that it saw and reads it from the node once more, as if it weren't in the list:
   * it has to come out as a theft then, and as none with the list. Throws if not; false = there was no payment in the last day to try it with.
   */
  async drill(key: string): Promise<boolean> {
    const own = JSON.parse(this.#get(`${key}-own`) ?? "null") as Own | null, g = this.#o.groups.find((x) => x.key === key), logs = g?.logs ?? this.#o.logs;
    if (!own || !g || this.#now() - own.at > DAY) return false;
    const block = BigInt(own.block), found = (await logs.out([own.from], block, block).catch((e) => (tooMuch(e) ? logs.out([own.from], block, block, "auth") : Promise.reject(e as Error)))).filter((o) => o.tx === own.tx);
    if (!strangers(found, { knows: () => false }).length) throw new Error(`a payment of your own (transaction ${own.tx}), taken for a stranger's, wasn't found: a theft wouldn't be either`);
    if (this.#odd(g, await g.wallets([own.from]), found).length) throw new Error(`a payment of your own (transaction ${own.tx}) is taken for a theft now: the list has lost it`);
    if ((await this.#o.logs.confirm(own.tx, block).catch(() => undefined)) === "missing") throw new Error(`the second node doesn't know a payment of your own (transaction ${own.tx}): a theft wouldn't be believed either. Is it on the same chain?`);
    return true;
  }

  #odd(g: WalletGroup, wallets: readonly Wallet[], found: readonly Out[]): Odd[] {
    if (!found.length) return [];
    const { ledger } = this.#o, by = new Map(wallets.map((w) => [w.address.toLowerCase(), w]));
    return strangers(found.filter((o) => by.has(o.from.toLowerCase())), {
      knows: (from, nonce) => ledger.knows(from, nonce), approvals: !!g.approvals,
      ...(ledger.knowsTx ? { sent: (from, tx) => ledger.knowsTx!(from, tx) } : {}),
      mayGo: (from, to) => !!by.get(from.toLowerCase())!.to?.some((a) => a.toLowerCase() === to.toLowerCase()),
    });
  }
  async #robbed(g: WalletGroup, wallets: readonly Wallet[], o: Odd, when: (block: bigint) => number): Promise<void> {
    const { token, settled, state } = this.#o, logs = g.logs ?? this.#o.logs, wallet = wallets.find((w) => w.address.toLowerCase() === o.from.toLowerCase())!;
    const f: Finding = {
      seen: `${o.tx}:${o.from.toLowerCase()}${g.logs ? `:${g.key}` : ""}`, group: g.key, wallet, odd: o,
      what: g.say ? g.say(o, wallet) : `${formatUnits(o.value, token.decimals)} ${token.symbol} left ${o.from}${wallet.name ? ` (${wallet.name})` : ""}${o.to ? ` for ${o.to}` : ""}: ${o.why}. Transaction ${o.tx}`,
    };
    const at = () => this.#o.logs.time(o.block).catch(() => when(o.block));
    const since = g.always ? undefined : state.get(SINCE, `${g.key} ${o.from.toLowerCase()}`), before = since !== undefined && o.block <= BigInt(since);
    if (settled && !g.always && state.get(SEEN, f.seen) === undefined) {
      const time = await at();
      if (!settled(time)) {
        const k = `${g.key} ${o.tx}`, known = state.get(WAITING, k);
        if (!known && state.keys(WAITING).length >= MOST_WAITING) throw new Error("too much left the wallets that the service hasn't spoken of yet");
        if (!known) state.set(WAITING, k, JSON.stringify({ at: time, since: this.#now() } satisfies Waiting));
        else if (this.#now() - (JSON.parse(known) as Waiting).since >= this.#o.limits.ask && state.get(SEEN, `waiting ${f.seen}`) === undefined) {
          state.set(SEEN, `waiting ${f.seen}`, String(this.#now()));
          this.#o.onDoubt(f, "waiting");
        }
        return;
      }
    }
    return this.prove(f, {
      ...(g.always ? {} : { at }), doubt: !!g.notice, before,
      // The whole transaction once more, as the other node has it: one that left something out would make a theft of a payment of yours
      sure: async () => {
        const there = await logs.confirm(o.tx, o.block);
        return Array.isArray(there) ? this.#odd(g, wallets, there).some((x) => x.from.toLowerCase() === o.from.toLowerCase()) : there;
      },
    });
  }

  /** What waited for the list to be complete: once more from the start, now that it is, or to say that it still isn't. */
  async #waited(when: (block: bigint) => number): Promise<void> {
    const { settled, state, logs, limits } = this.#o;
    if (!settled) return;
    const due = state.keys(WAITING).map((k) => [k, JSON.parse(state.get(WAITING, k)!) as Waiting] as const).filter(([, w]) => settled(w.at) || (!w.told && this.#now() - w.since >= limits.ask));
    await each(due.slice(0, 200), async ([k, w]) => {
      const [key, tx] = k.split(" ") as [string, Hex], g = this.#o.groups.find((x) => x.key === key), done = settled(w.at);
      if (g) {
        const found = await (g.logs ?? logs).of(tx).catch(async (e) => {
          // Taken back by the chain itself: nothing left the wallet then
          const gone = (x: unknown) => (x as Error).name === "TransactionReceiptNotFoundError";
          if (!gone(e) || this.#now() - w.since < HOUR || (await (g.logs ?? logs).confirm(tx, 0n).catch((x) => (gone(x) ? "missing" : undefined))) !== "missing") throw e;
          this.#o.log(`transaction ${tx} is no longer on the chain, for an hour now: nothing came of it`);
          return [];
        });
        const wallets = await g.wallets([...new Set(found.map((x) => x.from.toLowerCase()))]);
        await each(this.#odd(g, wallets, found), (o) => this.#robbed(g, wallets, o, when));
      }
      if (done) state.delete(WAITING, k);
      else state.set(WAITING, k, JSON.stringify({ ...w, told: 1 } satisfies Waiting));
    });
  }

  /** Goes through the chain from where it was, in pieces. Anyone can fill it with transfers of nothing from any wallet: then the pieces get
      smaller, and when that takes too long the rest is searched for what needs a key only, to get to the end in this round. What was
      skipped so is written down and read in full in the next rounds. */
  async #scan(key: string, wallets: readonly Address[], o: { logs: Pick<MoneyLogs, "out">; chunk: bigint; head: bigint; again: bigint; late: bigint; turn: number }, judge: (found: Out[]) => Promise<void>): Promise<void> {
    /** One that hung and was given up, and now goes on beside the next one, would undo what that one has written down. */
    const still = <T>(x: T): T => { if (this.#turn !== o.turn) throw new Error("this round was given up"); return x; };
    const { limits } = this.#o, { logs, chunk, head } = o, saved = still(this.#get(key));
    if (saved !== undefined && BigInt(saved) > head + o.late) throw new Error(`this node is ${BigInt(saved) - head} blocks behind what was read already. Another chain needs a memory of its own`);
    if (saved === undefined) { // the first look
      this.#set(`${key}-first`, head.toString());
      this.#set(`${key}-skipped`, "[]");
      return this.#set(key, head.toString());
    }
    if (!wallets.length) return this.#set(key, head.toString());
    const here = this.#read.get(key) ?? 0n, old = here > BigInt(saved) ? here : BigInt(saved), first = BigInt(this.#get(`${key}-first`) ?? saved);
    const cut = (from: bigint, to: bigint): Part[] => {
      const parts: Part[] = [];
      for (let a = from; a <= to && parts.length < limits.requests; a += chunk) parts.push([a, a + chunk - 1n < to ? a + chunk - 1n : to]);
      return parts;
    };
    let noisy = false;
    /** Takes from `todo` what it could read, in at most so many requests. */
    const read = async (todo: Part[], requests: number, signedOnly: boolean | "auth" = false, done?: (part: Part) => void): Promise<void> => {
      for (; todo.length && requests > 0; requests--) {
        const [from, to] = todo[0]!;
        let found: Out[];
        try {
          found = await logs.out(wallets, from, to, signedOnly);
        } catch (e) {
          if (!tooMuch(e)) throw e;
          noisy = true;
          if (from < to) {
            const middle = (from + to) / 2n;
            todo.splice(0, 1, [from, middle], [middle + 1n, to]);
            continue;
          }
          // One block too full for one answer. What is left out is only what anybody could have put there
          found = await (signedOnly ? Promise.reject(e as Error) : logs.out(wallets, from, to, true)).catch((x) => (tooMuch(x) ? logs.out(wallets, from, to, "auth") : Promise.reject(x as Error)));
          this.#noise(from, to);
        }
        still(await judge(still(found)));
        todo.shift();
        done?.([from, to]); // only after everything found was dealt with: a crash in between looks again
      }
    };
    const skipped = this.#skipped(key);
    const keep = () => this.#set(`${key}-skipped`, JSON.stringify(skipped.map((p) => p.map(String))));

    // What is new, and once more what was just looked at, for what a node that was behind had left out. Mostly that is one request
    const again = old - o.again > first ? old - o.again + 1n : first + 1n, upTo = ([, to]: Part) => this.#set(key, to.toString());
    /** On a full disk the look goes on to the end, or it would never get past its first part. The round still says that it failed. */
    const reached = (part: Part) => { try { (upTo(part), this.#read.delete(key), (unwritten = undefined)); } catch (e) { (this.#read.set(key, part[1]), (unwritten = e as Error)); } };
    let todo = cut(old + 1n, head), all = false, unwritten: Error | undefined;
    if (todo.length && !skipped.length && head - again < chunk) {
      const found = await logs.out(wallets, again < old ? again : old + 1n, head).catch((e) => (tooMuch(e) ? undefined : Promise.reject(e as Error)));
      if (found) {
        still(await judge(still(found)));
        reached(todo.pop()!);
        all = true;
      }
    }
    await read(todo, limits.full, false, reached);
    if (todo.length && !noisy) await read(todo, limits.requests - limits.full, false, reached);
    else if (todo.length) {
      todo = cut(todo[0]![0], todo.at(-1)![1]);
      await read(todo, limits.requests - limits.full, true, (part) => {
        const last = skipped.find(([, to]) => to + 1n === part[0]);
        if (last) last[1] = part[1];
        else skipped.unshift(part); // the newest first: that is where a thief would be now
        keep();
        upTo(part);
      });
    }
    if (skipped.length) {
      try {
        await read(skipped, limits.full);
        for (const [from, to] of skipped.splice(limits.skipped)) this.#noise(from, to);
      } finally {
        if (this.#turn === o.turn) keep();
      }
    }
    if (!all) await read(cut(again, old), limits.requests - limits.full);
    if (unwritten) throw unwritten;
    const at = BigInt(this.#get(key)!);
    if (head - at > o.late) throw new Error(`still ${head - at} blocks behind`);
  }
  #noise(from: bigint, to: bigint): void {
    if (this.#now() - Number(this.#get("noise-told") ?? 0) < 6 * HOUR) return;
    this.#keep(MAIN, "noise-told", String(this.#now()));
    this.#o.onNoise(from, to);
  }

  // ── Announced by a node (live.ts) ─────────────────────────────────────

  #wait = (ms: number) => (this.#o.wait ? this.#o.wait(ms) : new Promise<void>((done) => void idle(setTimeout(done, ms))));

  /**
   * One transaction a node has just announced. That is only a reason to look at once: nothing is stopped on the word of this line, the
   * transaction's receipt and the same second node decide. What can't be settled within a minute is left to the next round. Never throws.
   * `key`: of the group with `logs` of its own it was announced for.
   */
  async hint(found: readonly Out[], key?: string): Promise<void> {
    const { shut } = this.#o, groups = this.#o.groups.filter((g) => (key ? g.key === key : !g.logs)), logs = groups[0]?.logs ?? this.#o.logs;
    try {
      if (!found.length || shut?.()) return;
      const odd = async (all: readonly Out[]) => {
        const among = [...new Set(all.map((x) => x.from.toLowerCase()))], acts: (() => Promise<void>)[] = [], failed: unknown[] = [];
        for (const g of groups) {
          try {
            const wallets = await g.wallets(among);
            for (const o of this.#odd(g, wallets, all)) acts.push(() => this.#robbed(g, wallets, o, this.#now));
          } catch (e) {
            failed.push(e); // the other groups' wallets are looked at all the same
          }
        }
        if (failed.length && !acts.length) throw failed[0];
        return acts;
      };
      if ((await odd(found)).length) await this.soon(`${key ? `${key} ` : ""}${found[0]!.tx}`, async () => each(await odd(await logs.of(found[0]!.tx)), (act) => act()));
    } catch (e) {
      this.#o.log(`couldn't follow what was announced (${first(e)})`);
    }
  }

  /** Until it works, for about a minute. The same thing isn't looked at twice at a time. */
  async soon(what: string, look: () => Promise<void>): Promise<void> {
    if (this.#busy.has(what) || this.#busy.size >= 20) return;
    this.#busy.add(what);
    let last: unknown;
    try {
      for (const ms of [0, ...SOON]) {
        if (ms) await this.#wait(ms);
        try {
          return await look();
        } catch (e) {
          last = e;
        }
      }
      this.#o.log(`${what} was announced but can't be settled yet, the next round goes on (${first(last)})`);
    } finally {
      this.#busy.delete(what);
    }
  }

  // ── Is it one? ────────────────────────────────────────────────────────

  /**
   * Every finding ends here, also those of your own (something else only your keys can do). Counts each once.
   * `doubt`: it never is a proof, only to be told. `before`: nor is this, it happened before the wallet was watched.
   * `at`: when it happened, if it is only odd because the list doesn't have it; without it, it is proof at any time. `sure`: asks a second node.
   */
  async prove(f: Finding, { at, sure: ask, doubt = false, before = false }: { at?: () => Promise<number>; sure?: () => Promise<boolean | undefined | "missing">; doubt?: boolean; before?: boolean } = {}): Promise<void> {
    const { state, limits } = this.#o, { seen } = f, now = this.#now();
    if (state.get(SEEN, seen) !== undefined) return;
    // One that was being asked about already when this was started over stays one
    const until = quietUntil(state), quiet = before || (!!at && !!until && state.get(ASKING, seen) === undefined && (await at()) < until);
    // One node alone could be wrong, and a stop is too much to do on its word. If the other one can't be asked, again in the next round,
    // but not for ever: whoever has a key can't be helped by an outage. One that doesn't know the transaction gets the same time to catch up.
    const sure = quiet || doubt || !ask ? true : await ask();
    if (state.get(SEEN, seen) !== undefined) return; // announced and searched for at the same time: the other one was faster
    if (sure === undefined || sure === "missing") {
      const asked = Number(state.get(ASKING, seen) ?? this.#asking.get(seen) ?? 0), since = asked > now ? 0 : asked; // the clock was set back
      if (!since) (this.#asking.set(seen, now), this.#keep(ASKING, seen, String(now))); // here too: a full disk mustn't make it wait for ever
      if (!since || now - since < limits.ask) throw new Error(`a second node ${sure ? "doesn't know" : "couldn't be asked about"} ${seen} yet`);
    }
    if (quiet || doubt || sure === false || sure === "missing") {
      state.set(SEEN, seen, String(now));
      state.delete(ASKING, seen);
      return this.#o.onDoubt(f, doubt ? "odd" : quiet ? "quiet" : "unknown");
    }
    const rest = this.#o.onProof(f);
    // Nothing may fail from here on because of a full disk or a busy database. What isn't written down is found again in the next round.
    this.#keep(SEEN, seen, String(now)); // dealt with, also after it was opened again
    try {
      state.delete(ASKING, seen);
    } catch {}
    await rest?.();
  }
}
