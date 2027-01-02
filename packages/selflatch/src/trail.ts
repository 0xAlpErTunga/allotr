// Where stolen money goes on to. The first hour counts: the token's issuer and the exchanges can hold it only while it is somewhere they can
// reach, and they want addresses and transactions.
//
// It follows the token from the thief's address on, a few steps far, the largest sums first. An address that pays many others isn't the
// thief's any more but an exchange or a bridge: there it ends, and that is who to call. Small change a thief scatters to look like one, or to
// fill this list, isn't counted.

import type { Address, Hex } from "viem";
import { tooMuch, type MoneyLogs, type Odd, type Out } from "./chain.ts";
import type { State } from "./state.ts";

/** `count`: so many transfers to the same address within one look, `value` in all; `tx` is the first of them. */
export type Hop = { tx: Hex; block: bigint; from: string; to: string; value: bigint; count?: number };
/** `hops`: new ones, the largest first. `busy`: many others use these, an exchange or a bridge perhaps. `more`: there are more than are followed or named. */
export type Moved = { hops: Hop[]; busy: string[]; more: boolean };

const SPACE = "guard-trail", MOST = 40, FAR = 5; // addresses followed, steps from the thief
const CROWD = 30, BEFORE = 8; // whom an address pays before it counts as one of many others: since the theft, and in the time just before it
const DUST = 1_000n, NAMED = 50; // a payment of less than a thousandth of what came is small change; hops in one word
const FOR = 7 * 86_400, REQUESTS = 12;
/** at: read up to this block. got: how much of the stolen money came here. paid: to whom it went on. fresh: nobody has looked yet what it did before. */
type Place = { at: string; step: number; got?: string; paid?: string[]; busy?: 1; fresh?: 1 };
type Transfer = Extract<Out, { kind: "transfer" }>;
type Options = {
  logs: Pick<MoneyLogs, "out" | "latest">; state: State; now: () => number; chunk: bigint;
  /** Addresses that are yours: money that comes back to them isn't followed. */
  mine?: () => readonly string[] | Promise<readonly string[]>;
};

export class Trail {
  readonly #o: Options;
  constructor(o: Options) {
    this.#o = o;
  }
  #places = () => new Map(this.#o.state.keys(SPACE).filter((k) => k.startsWith("0x")).map((k) => [k, JSON.parse(this.#o.state.get(SPACE, k)!) as Place]));

  from(odd: Odd): void {
    const { state, now } = this.#o, places = this.#places();
    if (!state.get(SPACE, "since")) state.set(SPACE, "since", String(now()));
    for (const { to, value } of (odd.all ?? [{ to: odd.to!, value: odd.value }]).slice(0, MOST)) this.#add(places, to.toLowerCase(), { at: String(odd.block - 1n), step: 0, got: String(value), fresh: 1 });
  }
  /** False if there is no room for it. One that got less makes room. */
  #add(places: Map<string, Place>, a: string, p: Place): boolean {
    const { state } = this.#o, have = places.get(a);
    if (have) {
      have.got = String(BigInt(have.got ?? 0) + BigInt(p.got!));
      state.set(SPACE, a, JSON.stringify(have));
      return true;
    }
    if (places.size >= MOST) {
      const [least, l] = [...places].reduce((x, y) => (BigInt(y[1].got ?? 0) < BigInt(x[1].got ?? 0) ? y : x));
      if (BigInt(l.got ?? 0) >= BigInt(p.got!)) return false;
      places.delete(least);
      state.delete(SPACE, least);
    }
    places.set(a, p);
    state.set(SPACE, a, JSON.stringify(p));
    return true;
  }
  end(): void {
    for (const k of this.#o.state.keys(SPACE)) this.#o.state.delete(SPACE, k);
  }

  /** What moved since the last time, undefined if nothing did. */
  async follow(): Promise<Moved | undefined> {
    const { state, logs, now, chunk } = this.#o, since = Number(state.get(SPACE, "since") ?? 0);
    if (!since || now() - since > FOR) return undefined;
    const places = this.#places(), open = () => [...places].filter(([, p]) => !p.busy);
    if (!open().length) return undefined;
    const mine = new Set((await this.#o.mine?.() ?? []).map((a) => a.toLowerCase())), keep = (a: string, p: Place) => state.set(SPACE, a, JSON.stringify(p));
    // Ten blocks behind the newest: nodes don't agree on those yet
    const head = (await logs.latest()) - 10n, moved: Moved = { hops: [], busy: [], more: false };
    let left = REQUESTS, width = BigInt(state.get(SPACE, "width") ?? chunk); // a smaller one goes on next time: each halving costs a request
    const busy = (a: string, p: Place) => ((p.busy = 1), moved.busy.push(a), keep(a, p));
    const transfers = async (who: string[], from: bigint, to: bigint) => (left--, (await logs.out(who as Address[], from, to)).filter((x): x is Transfer => x.kind === "transfer" && x.value > 0n));
    while (left > 0) {
      // What did they do in the time just before the money came? A thief's address is new; an exchange's has paid many
      const fresh = open().filter(([, p]) => p.fresh && BigInt(p.at) < head);
      if (fresh.length) {
        const from = fresh.reduce((a, [, p]) => (BigInt(p.at) < a ? BigInt(p.at) : a), head), start = from > chunk ? from - chunk : 0n;
        const before = await transfers(fresh.map(([a]) => a), start, from).catch((e) => (tooMuch(e) ? undefined : Promise.reject(e as Error))); // so much that it can't be said at once
        for (const [a, p] of fresh) {
          delete p.fresh;
          if (before && new Set(before.filter((x) => x.from.toLowerCase() === a).map((x) => x.to.toLowerCase())).size > BEFORE) busy(a, p);
          else keep(a, p);
        }
        continue;
      }
      // The one furthest behind leads, and all that stand where it does go with it
      const at = open().reduce((least, [, p]) => (BigInt(p.at) < least ? BigInt(p.at) : least), head);
      if (at >= head) break;
      const group = open().filter(([, p]) => BigInt(p.at) === at), ahead = open().map(([, p]) => BigInt(p.at)).filter((b) => b > at);
      const to = [at + width, head, ...ahead].reduce((a, b) => (a < b ? a : b));
      let found: Transfer[];
      try {
        found = await transfers(group.map(([a]) => a), at + 1n, to);
      } catch (e) {
        if (!tooMuch(e)) throw e;
        if (to > at + 1n) { state.set(SPACE, "width", String(width = (to - at) / 2n)); continue; }
        [found, moved.more] = [[], true]; // one block so full that it can't be read: the rest goes on
      }
      if (width < chunk) state.set(SPACE, "width", String(width = width * 2n < chunk ? width * 2n : chunk));
      for (const [a, p] of group) {
        p.at = String(to);
        const got = BigInt(p.got ?? 0), sums = new Map<string, Transfer & { count: number }>(); // by whom it went to: many small ones to one address are a large one
        for (const x of found) if (x.from.toLowerCase() === a && !mine.has(x.to.toLowerCase())) {
          const k = x.to.toLowerCase(), have = sums.get(k);
          sums.set(k, have ? { ...have, value: have.value + x.value, count: have.count + 1 } : { ...x, count: 1 }); // the first transaction stands for all
        }
        const out = [...sums.values()].filter((x) => x.value * DUST >= got);
        p.paid = [...new Set([...(p.paid ?? []), ...out.map((x) => x.to.toLowerCase())])].slice(0, CROWD + 1);
        const crowd = p.paid.length > CROWD;
        for (const x of out.sort((x, y) => (x.value < y.value ? 1 : -1))) {
          const next = x.to.toLowerCase();
          moved.hops.push({ tx: x.tx, block: x.block, from: a, to: next, value: x.value, ...(x.count > 1 ? { count: x.count } : {}) });
          if (!crowd && p.step + 1 < FAR && next !== a && !places.get(next)?.busy && !this.#add(places, next, { at: String(x.block - 1n), step: p.step + 1, got: String(x.value), fresh: 1 })) moved.more = true;
        }
        if (crowd) busy(a, p);
        else if (places.get(a) === p) keep(a, p);
      }
    }
    moved.hops.sort((x, y) => (x.value < y.value ? 1 : -1));
    if (moved.hops.length > NAMED) ((moved.hops.length = NAMED), (moved.more = true));
    return moved.hops.length || moved.busy.length ? moved : undefined;
  }
}
