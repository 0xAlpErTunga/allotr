// The watch: goes through everything that leaves your wallets and says when something can't have been you.
//
// Every two minutes it reads the chain from where it was, without leaving anything out; what a node announces at once (live.ts) it looks at
// within a second. Either way it decides by the transaction itself and by a second node, never by an announcement alone.
//
// Only what nobody can bring about without one of your keys is a proof. Whatever an outsider could cause too is reported and stops nothing:
// otherwise anybody could shut you down for the price of the noise.

import { formatUnits, type Address } from "viem";
import { strangers, tooMuch, type MoneyLogs, type Odd, type Out } from "./chain.ts";
import type { Live } from "./live.ts";
import type { Ledger } from "./ledger.ts";
import type { State } from "./state.ts";

const MINUTE = 60, HOUR = 3_600, DAY = 86_400;
const AGAIN = 10 * MINUTE; // of the chain looked at once more each time: a node that was behind may have left something out
const SOON = [300, 300, 500, 500, 1_000, 1_000, 2_000, 2_000, 2_000, 5_000, 5_000, 10_000, 10_000, 20_000]; // ms between looks at something just announced; after that the next round has it
const BEHIND = 20; // seconds a search stays behind the newest block
// Names in the memory (State)
const MAIN = "guard", SEEN = "guard-seen", ASKING = "guard-asking";

/** Seconds, and requests to the node in one round. Whoever knows yours knows how long they have: set your own and keep them to yourself. */
export type WatchLimits = {
  gap: number; // longer than this without the watch: what was signed meanwhile may not be written down (older code, a restored copy)
  quiet: number; // what happened on the chain before that is no proof. Must be more than your longest signature is good for
  ask: number; // how long a second node is asked about something that would stop everything
  late: number; // so far behind the newest block is an error
  requests: number; // catching up after a pause goes over several rounds
  full: number; // of these with transfers in them, when somebody fills the chain with empty ones
  skipped: number; // parts of the chain still to be read in full; the oldest beyond that are given up, and it is said
};
export const EXAMPLE_LIMITS: WatchLimits = { gap: 5 * MINUTE, quiet: 20 * MINUTE, ask: 5 * MINUTE, late: 20 * MINUTE, requests: 50, full: 30, skipped: 200 };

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

export type WatchOptions = {
  logs: MoneyLogs;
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
  /** Looks like one but proves nothing: "quiet" = it happened while the watch was just starting, "unknown" = the second node doesn't have it, or sees nothing wrong in it. */
  onDoubt(f: Finding, why: "quiet" | "unknown"): void;
  /** Somebody fills the chain with empty transfers that name your wallets, maybe to hide something. Said at most every six hours. */
  onNoise(from: bigint, to: bigint): void;
  /** True while nothing new has to be looked at because everything is stopped already. */
  shut?: () => boolean;
  log: (line: string) => void;
  now?: () => number; // unix seconds
  wait?: (ms: number) => Promise<void>;
};

const first = (e: unknown) => String((e as Error)?.message ?? e).split("\n")[0]!.slice(0, 160);
type Part = [from: bigint, to: bigint];

/** All of them, one after the other, even when one can't be decided yet; that is said at the end. */
async function each<T>(all: readonly T[], job: (one: T) => Promise<void>): Promise<void> {
  const failed: unknown[] = [];
  for (const one of all) await job(one).catch((e) => void failed.push(e));
  if (failed.length) throw failed[0];
}

/** Called at a start and in every round: after a gap, what the chain shows from before proves nothing for a while. */
export function beat(state: State, now: number, limits: Pick<WatchLimits, "gap" | "quiet">, start = false): void {
  if (start && now - Number(state.get(MAIN, "beat") ?? 0) > limits.gap) state.set(MAIN, "quiet-until", String(now + limits.quiet));
  state.set(MAIN, "beat", String(now));
}
/** Until when what happened is no proof, unix seconds; 0 = never. */
export const quietUntil = (state: State): number => Number(state.get(MAIN, "quiet-until") ?? 0);

export class WalletWatch {
  readonly #o: WatchOptions;
  readonly #now: () => number;
  readonly #asking = new Map<string, number>();
  readonly #busy = new Set<string>();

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
    const { logs, ledger, state, live, blockSeconds, limits, chunk } = this.#o, errors: unknown[] = [];
    const apart = async (part: () => unknown) => void (await (async () => part())().catch((e) => void errors.push(e))); // one that fails doesn't hide what the others see
    await apart(() => {
      for (const k of state.keys(SEEN)) if (k.startsWith("0x") && this.#now() - Number(state.get(SEEN, k)) > 30 * DAY) state.delete(SEEN, k);
    });
    const newest = await logs.latest();
    const blocks = (seconds: number) => BigInt(Math.ceil(seconds / blockSeconds)), scan = { chunk, head: newest - blocks(BEHIND), again: blocks(AGAIN), late: blocks(limits.late) };
    const when = (block: bigint) => this.#now() - Number(newest - block) * blockSeconds;
    for (const g of this.#o.groups) await apart(async () => {
      const wallets = await g.wallets();
      await this.#scan(g.key, wallets.map((w) => w.address) as Address[], { ...scan, logs: g.logs ?? logs }, async (found) => {
        if (!g.logs) for (const o of found) if (o.kind !== "transfer" || o.value > 0n) live?.found(o, when(o.block));
        await each(this.#odd(g, wallets, found), (o) => this.#robbed(g, wallets, o, when));
      });
    });
    // What a part of the chain still to be read may hold has to stay in the list, or your own payments there would be thefts
    await apart(() => ledger.prune?.(Math.min(this.#now(), ...this.#o.groups.map((g) => when(this.#readTo(g.key) ?? newest)))));
    if (errors.length) throw errors[0];
  }
  /** Up to where everything was read in full. */
  #readTo(key: string): bigint | undefined {
    const at = this.#get(key);
    if (at === undefined) return undefined;
    return this.#skipped(key).reduce((least, [from]) => (from < least ? from : least), BigInt(at));
  }
  #skipped = (key: string) => (JSON.parse(this.#get(`${key}-skipped`) ?? "[]") as [string, string][]).map(([a, b]): Part => [BigInt(a), BigInt(b)]);

  #odd(g: WalletGroup, wallets: readonly Wallet[], found: readonly Out[]): Odd[] {
    if (!found.length) return [];
    const { ledger } = this.#o, by = new Map(wallets.map((w) => [w.address.toLowerCase(), w]));
    return strangers(found.filter((o) => by.has(o.from.toLowerCase())), {
      knows: (from, nonce) => ledger.knows(from, nonce), approvals: !!g.approvals,
      ...(ledger.knowsTx ? { sent: (from, tx) => ledger.knowsTx!(from, tx) } : {}),
      mayGo: (from, to) => !!by.get(from.toLowerCase())!.to?.some((a) => a.toLowerCase() === to.toLowerCase()),
    });
  }
  #robbed(g: WalletGroup, wallets: readonly Wallet[], o: Odd, when: (block: bigint) => number): Promise<void> {
    const { token } = this.#o, logs = g.logs ?? this.#o.logs, wallet = wallets.find((w) => w.address.toLowerCase() === o.from.toLowerCase())!;
    return this.prove({
      seen: `${o.tx}:${o.from.toLowerCase()}${g.logs ? `:${g.key}` : ""}`, group: g.key, wallet, odd: o,
      what: g.say ? g.say(o, wallet) : `${formatUnits(o.value, token.decimals)} ${token.symbol} left ${o.from}${wallet.name ? ` (${wallet.name})` : ""}${o.to ? ` for ${o.to}` : ""}: ${o.why}. Transaction ${o.tx}`,
    }, {
      ...(g.always ? {} : { at: () => this.#o.logs.time(o.block).catch(() => when(o.block)) }),
      // The whole transaction once more, as the other node has it: one that left something out would make a theft of a payment of yours
      sure: async () => {
        const there = await logs.confirm(o.tx, o.block);
        return Array.isArray(there) ? this.#odd(g, wallets, there).some((x) => x.from.toLowerCase() === o.from.toLowerCase()) : there;
      },
    });
  }

  /** Goes through the chain from where it was, in pieces. Anyone can fill it with transfers of nothing from any wallet: then the pieces get
      smaller, and when that takes too long the rest is searched for what needs a key only, to get to the end in this round. What was
      skipped so is written down and read in full in the next rounds. */
  async #scan(key: string, wallets: readonly Address[], o: { logs: Pick<MoneyLogs, "out">; chunk: bigint; head: bigint; again: bigint; late: bigint }, judge: (found: Out[]) => Promise<void>): Promise<void> {
    const { limits } = this.#o, { logs, chunk, head } = o, saved = this.#get(key);
    if (saved === undefined || BigInt(saved) > head + 10_000n) { // the first look, or another chain's number
      this.#set(`${key}-first`, head.toString());
      this.#set(`${key}-skipped`, "[]");
      return this.#set(key, head.toString());
    }
    if (!wallets.length) return this.#set(key, head.toString());
    const old = BigInt(saved), first = BigInt(this.#get(`${key}-first`) ?? saved);
    const cut = (from: bigint, to: bigint): Part[] => {
      const parts: Part[] = [];
      for (let a = from; a <= to && parts.length < limits.requests; a += chunk) parts.push([a, a + chunk - 1n < to ? a + chunk - 1n : to]);
      return parts;
    };
    let noisy = false;
    /** Takes from `todo` what it could read, in at most so many requests. */
    const read = async (todo: Part[], requests: number, signedOnly = false, done?: (part: Part) => void): Promise<void> => {
      for (; todo.length && requests > 0; requests--) {
        const [from, to] = todo[0]!;
        let found: Out[];
        try {
          found = await logs.out(wallets, from, to, signedOnly);
        } catch (e) {
          if (!tooMuch(e) || (signedOnly && from === to)) throw e;
          noisy = true;
          if (from < to) {
            const middle = (from + to) / 2n;
            todo.splice(0, 1, [from, middle], [middle + 1n, to]);
            continue;
          }
          found = await logs.out(wallets, from, to, true);
          this.#noise(from, to);
        }
        await judge(found);
        todo.shift();
        done?.([from, to]); // only after everything found was dealt with: a crash in between looks again
      }
    };
    const skipped = this.#skipped(key);
    const keep = () => this.#set(`${key}-skipped`, JSON.stringify(skipped.map((p) => p.map(String))));

    let todo = cut(old + 1n, head);
    const upTo = ([, to]: Part) => this.#set(key, to.toString());
    await read(todo, limits.full, false, upTo);
    if (todo.length && !noisy) await read(todo, limits.requests - limits.full, false, upTo);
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
        keep();
      }
    }
    // Once more what was just looked at, for what a node that was behind had left out
    await read(cut(old - o.again > first ? old - o.again + 1n : first + 1n, old), limits.requests - limits.full);
    const at = BigInt(this.#get(key)!);
    if (head - at > o.late) throw new Error(`still ${head - at} blocks behind`);
  }
  #noise(from: bigint, to: bigint): void {
    if (this.#now() - Number(this.#get("noise-told") ?? 0) < 6 * HOUR) return;
    this.#keep(MAIN, "noise-told", String(this.#now()));
    this.#o.onNoise(from, to);
  }

  // ── Announced by a node (live.ts) ─────────────────────────────────────

  #wait = (ms: number) => (this.#o.wait ? this.#o.wait(ms) : new Promise<void>((done) => void setTimeout(done, ms).unref()));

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
   * `at`: when it happened, if it is only odd because the list doesn't have it; without it, it is proof at any time. `sure`: asks a second node.
   */
  async prove(f: Finding, { at, sure: ask }: { at?: () => Promise<number>; sure?: () => Promise<boolean | undefined | "missing"> } = {}): Promise<void> {
    const { state, limits } = this.#o, { seen } = f, now = this.#now();
    if (state.get(SEEN, seen) !== undefined) return;
    const until = quietUntil(state), quiet = !!at && !!until && (await at()) < until;
    // One node alone could be wrong, and a stop is too much to do on its word. If the other one can't be asked, again in the next round,
    // but not for ever: whoever has a key can't be helped by an outage. One that doesn't know the transaction gets the same time to catch up.
    const sure = quiet || !ask ? true : await ask();
    if (state.get(SEEN, seen) !== undefined) return; // announced and searched for at the same time: the other one was faster
    if (sure === undefined || sure === "missing") {
      const since = Number(state.get(ASKING, seen) ?? this.#asking.get(seen) ?? 0);
      if (!since) (this.#asking.set(seen, now), this.#keep(ASKING, seen, String(now))); // here too: a full disk mustn't make it wait for ever
      if (!since || now - since < limits.ask) throw new Error(`a second node ${sure ? "doesn't know" : "couldn't be asked about"} ${seen} yet`);
    }
    if (quiet || sure === false || sure === "missing") {
      state.set(SEEN, seen, String(now));
      state.delete(ASKING, seen);
      return this.#o.onDoubt(f, quiet ? "quiet" : "unknown");
    }
    const rest = this.#o.onProof(f);
    // Nothing may fail from here on because of a full disk or a busy database. What isn't written down is found again in the next round.
    this.#keep(SEEN, seen, String(now)); // dealt with, also after it was opened again
    await rest?.();
  }
}
