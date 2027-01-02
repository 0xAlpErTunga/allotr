// The second look: not at what happened to the wallets, but at how they stand, the way a bank checks its own ledger against the statement of
// another bank. It finds what the search for transfers can't: a key that was used for something else than this token, and a node that leaves
// something out (unless as much came in between two looks: then the balance says nothing).
//
//   code     the wallet was signed over to a contract (EIP-7702)            only the key can do that: a theft
//   number   more transactions were signed with the key than are in the list   the same
//   balance  fell by more than what left, as far as the first node tells      the second node is asked what left. What it knows and the list
//            doesn't is a theft like any other; if it doesn't know more either, it is told and stops nothing
//
// The balances come from the second node, if there is one: a node that hides a theft would hide it here too.
//
// Each wallet is on its own: one that can't be settled yet is compared again with how it stood before, and the others go on.

import { formatUnits, type Address } from "viem";
import { tooMuch, type MoneyLogs, type Out } from "./chain.ts";
import type { Known } from "./ledger.ts";
import type { State } from "./state.ts";
import type { Finding, Wallet, WalletGroup } from "./watch.ts";
import type { WalletPage, WalletPages } from "./wallets.ts";

export type Books = {
  pages: WalletPages;
  /** Another provider's. */
  second?: { pages: WalletPages; logs: Pick<MoneyLogs, "out"> };
};
type Sure = () => Promise<boolean | undefined | "missing">;
export type BooksOptions = Books & {
  logs: Pick<MoneyLogs, "out">;
  state: State;
  token: { symbol: string; decimals: number };
  chunk: bigint; // blocks in one search
  requests: number; // for what left the wallets whose balance fell
  numbers: number; // wallets whose number is asked for in one round, beside those that plainly sent something
  /** How many different transaction numbers in [from, to) are in the list. Undefined: these wallets never send any. `false`: the list doesn't say. */
  signed: ((wallet: string, from: number, to: number) => number) | undefined | false;
  /** What an authorization in the list was for. */
  knows: (wallet: string, nonce: string) => Known | boolean;
  quietUntil: () => number;
  now: () => number;
  log: (line: string) => void;
  prove: (f: Finding, o: { at?: () => Promise<number>; sure?: Sure; doubt?: boolean }) => Promise<void>;
  /** What the search would have said of these. */
  judge: (g: WalletGroup, wallets: readonly Wallet[], found: readonly Out[]) => Promise<void>;
};

const SPACE = "guard-books", SEEN = "guard-seen", DAY = 86_400; // seconds between two looks after which the balances are only written down anew
const MOST_SENT = 50; // wallets whose number is asked for because they plainly did something, in one round
/** As it stood when it was last found in order. t: the token, v: the native coin, c: signed over, n: its number, a: when that was asked, u: by
    one node only. o: how often it was signed over and given back. b, f: it isn't settled since this block, and since when. */
type Row = { t: string | null; v: string; c: 0 | 1; n?: number; a?: number; u?: 1; o?: number; b?: string; f?: number; /** Since when both nodes have said a lower number than n. */ l?: number; /** n before it was put right downwards: maybe they were wrong, not it. */ h?: number };
const key = (g: string, w: string) => `${g} ${w}`;

/** One look at all wallets of a group as of this block, which the search has already reached. */
export async function checkBooks(o: BooksOptions, g: WalletGroup, wallets: readonly Wallet[], block: bigint): Promise<void> {
  if (!wallets.length) return;
  const { state, now } = o, t = now(), who = wallets.map((w) => w.address.toLowerCase() as Address), name = (i: number) => (wallets[i]!.name ? ` (${wallets[i]!.name})` : "");
  const last = JSON.parse(state.get(SPACE, g.key) ?? "null") as { block: string; at: number } | null;
  if (last && BigInt(last.block) >= block) return;
  const fresh = !last || t - last.at > DAY;
  const two = o.second;
  let pages: WalletPage[], other = false;
  try {
    pages = await (two ?? o).pages.read(who, block);
    other = !!two;
  } catch (e) {
    if (!two) throw e;
    pages = await o.pages.read(who, block); // the other one is behind, or down: better one node than none
  }
  const rows = who.map((w) => JSON.parse(state.get(SPACE, key(g.key, w)) ?? "null") as Row | null);
  const next = pages.map((p, i): Row => {
    const r = rows[i], c = p.code > 0 ? 1 : 0, back = (r?.o ?? 0) + (r?.c && !c ? 1 : 0);
    return { t: p.token === undefined ? null : String(p.token), v: String(p.native), c, ...(r?.n === undefined ? {} : { n: r.n, a: r.a!, ...(r.u ? { u: 1 as const } : {}), ...(r.h === undefined ? {} : { h: r.h }) }), ...(back ? { o: back } : {}) };
  });
  const failed: unknown[] = [];
  /** `keep`: what stays as it was written down last, to be compared with that again. */
  const apart = (job: () => Promise<void>, keep?: () => void) => job().catch((e) => (void failed.push(e), keep?.()));
  /** Ask the node that hasn't been asked yet. */
  const also = (ask: (p: WalletPages) => Promise<boolean | undefined>): Sure => async () => {
    const second = two && (other ? o.pages : two.pages);
    if (!second) return true;
    return ask(second).catch(() => undefined);
  };

  // ── Code ────────────────────────────────────────────────────────────
  // No honest version of this service ever did that, so it counts right after a start too
  if (!g.contracts) for (const [i, p] of pages.entries()) {
    if (!p.code || rows[i]?.c) continue;
    await apart(async () => {
      const to = await (other ? two! : o).pages.signedOverTo(who[i]!, block);
      await o.prove({
        seen: `code:${who[i]}:${to ?? "?"}${next[i]!.o ? `:${next[i]!.o}` : ""}`, group: g.key, wallet: wallets[i]!,
        what: `${wallets[i]!.address}${name(i)} was signed over to ${to ? `the contract ${to}` : "a contract"} (EIP-7702), which this service never does: whoever did it has the key`,
      }, { doubt: !rows[i], sure: also(async (s) => (await s.read([who[i]!], block))[0]!.code > 0) });
    }, () => void (next[i]!.c = 0));
  }

  // ── Balance ─────────────────────────────────────────────────────────
  const since = (i: number) => (rows[i]?.b !== undefined ? BigInt(rows[i].b) : BigInt(last?.block ?? block)), down = (i: number) => BigInt(rows[i]!.t!) - pages[i]!.token!;
  const fell = pages.flatMap((p, i) => (p.token !== undefined && rows[i]?.t != null && p.token < BigInt(rows[i].t) && (!fresh || rows[i].b !== undefined) ? [i] : []));
  const unsettled = (i: number) => void ((next[i]!.t = rows[i]!.t), (next[i]!.b = String(since(i))), (next[i]!.f = rows[i]!.f ?? t));
  /** Never a proof. At most one word about the same wallet in six hours: somebody else may be able to bring it about. */
  const missing = (i: number, much: bigint, why: string, sure?: Sure) => {
    const seen = `books:${who[i]}:${rows[i]!.b ?? since(i)}`, k = `said ${key(g.key, who[i]!)}`, said = Number(state.get(SEEN, k) ?? 0);
    if (!sure && t - said < DAY / 4) return Promise.resolve(o.log(`money is missing from ${who[i]} once more, and nobody can tell where it went`));
    if (!sure) state.set(SEEN, k, String(t));
    return o.prove({ seen, group: g.key, wallet: wallets[i]!, what: `${formatUnits(much, o.token.decimals)} ${o.token.symbol} are missing from ${wallets[i]!.address}${name(i)}: its balance fell between blocks ${since(i)} and ${block}, and ${why}` }, sure ? { sure } : { doubt: true });
  };
  if (fell.length) await apart(async () => {
    /** What left these wallets, one search for all. Where a single block is too full, what was signed for; `full`: even that may not be all. */
    const left = async (logs: Pick<MoneyLogs, "out">, which: readonly number[]) => {
      const found: Out[] = [], from = which.reduce((a, i) => (since(i) < a ? since(i) : a), block), todo: [bigint, bigint][] = [], list = which.map((i) => who[i]!);
      for (let a = from + 1n; a <= block; a += o.chunk) todo.push([a, a + o.chunk - 1n < block ? a + o.chunk - 1n : block]);
      const long = todo.length > o.requests, signed: Out[] = [];
      let full = false;
      for (let n = 0; todo.length && !long; n++) {
        if (n >= 3 * o.requests) { full = true; break; }
        const [a, b] = todo[0]!;
        try {
          found.push(...(await logs.out(list, a, b)));
        } catch (e) {
          if (!tooMuch(e)) throw e;
          if (a < b) { todo.splice(0, 1, [a, (a + b) / 2n], [(a + b) / 2n + 1n, b]); continue; }
          full = true;
          signed.push(...(await logs.out(list, a, b, "auth")));
        }
        todo.shift();
      }
      const sum = (i: number) => found.reduce((s, x) => (x.kind === "transfer" && x.block > since(i) && x.from.toLowerCase() === who[i] ? s + x.value : s), 0n)
        + signed.reduce((s, x) => { const k = x.kind === "auth" && x.from.toLowerCase() === who[i] && o.knows(x.from, x.nonce); return k && typeof k === "object" ? s + k.value : s; }, 0n);
      return { found, long, full, sum, missing: which.filter((i) => down(i) > sum(i)) };
    };
    const first = await left(o.logs, fell);
    if (first.long || !first.missing.length) return; // after a long pause: the search goes through that, and the balances start anew
    // Is the balance right at all? The other node says
    const check = (other ? o : two)?.pages, same = check ? await check.read(first.missing.map((i) => who[i]!), block) : undefined;
    // Some public nodes don't search at all. Then it is asked again for a while, and told in the end (`sure` in watch.ts)
    const more = two ? await left(two.logs, first.missing).catch(() => undefined) : first;
    if (two && more) await o.judge(g, first.missing.map((i) => wallets[i]!), more.found);
    for (const [j, i] of first.missing.entries()) await apart(async () => {
      const old = rows[i]!.f !== undefined && t - rows[i]!.f! > DAY / 24; // an hour is enough; it starts anew then, and that is said
      if (same && same[j]!.token !== pages[i]!.token) {
        if (old) return missing(i, down(i), "two nodes don't agree on what is left");
        throw new Error(`two nodes don't agree on the balance of ${who[i]}`);
      }
      if (more && !more.missing.includes(i)) return o.log(`the first node left out money that left ${who[i]}: the second one knows of it`);
      const much = down(i) - (more ?? first).sum(i), full = first.full || more?.full;
      if (full || more || old) return missing(i, much, full ? "somebody filled the chain there, so nobody can tell where to" : !two ? "the node doesn't say where to" : more ? "neither node says where to" : "one node doesn't say where to, and the other can't be asked");
      await missing(i, much, "one node doesn't say where to, and the other can't be asked", async () => "missing"); // only the first node said anything, and that was nothing
    }, () => unsettled(i));
  }, () => { for (const i of fell) if (next[i]!.b === undefined) unsettled(i); });

  // ── Number ──────────────────────────────────────────────────────────
  if (o.signed !== false && !g.sends) await apart(async () => {
    const quiet = o.quietUntil(), some = o.numbers * (quiet && t > quiet && rows.some((r) => (r?.a ?? 0) < quiet) ? 5 : 1); // what couldn't be told apart while starting is soon behind us
    const asked = (i: number) => rows[i]?.a ?? 0, longest = who.map((_, i) => i).sort((a, b) => asked(a) - asked(b));
    const did = (i: number) => !!rows[i] && (String(pages[i]!.native) !== rows[i]!.v || (pages[i]!.code > 0 ? 1 : 0) !== rows[i]!.c), moved = longest.filter(did);
    const due = new Set([...moved.slice(0, MOST_SENT), ...longest.slice(0, some)]), which = [...due];
    for (const i of moved) if (!due.has(i)) next[i]!.v = rows[i]!.v; // its turn comes in the next round
    const ask = async (list: readonly number[]) => {
      const all = list.map((i) => who[i]!), got = await (other ? two! : o).pages.numbers(all, block).catch((e) => (other ? all.map(() => undefined) : Promise.reject(e as Error)));
      const open = got.flatMap((n, j) => (n === undefined ? [j] : []));
      if (other && open.length) (await o.pages.numbers(open.map((j) => all[j]!), block)).forEach((n, j) => void (got[open[j]!] = n)); // the other one doesn't say: better one node than none
      return got;
    };
    const again = () => { for (const i of which) next[i]!.v = rows[i]?.v ?? "?"; }; // so that they are asked for again at once
    let numbers: (number | undefined)[];
    try {
      numbers = await ask(which);
    } catch (e) {
      again();
      throw e;
    }
    for (const [j, i] of which.entries()) await apart(async () => {
      const n = numbers[j], was = rows[i]?.n;
      if (n === undefined) throw new Error(`no node says how many transactions ${who[i]} has signed`);
      if (was === undefined) {
        // What everything later is compared with: one that is behind, or says nothing, would make thefts of your own transactions
        const check = two && (await (other ? o : two).pages.numbers([who[i]!], block).catch(() => undefined))?.[0];
        next[i] = { ...next[i]!, n: Math.max(n, check ?? 0), a: t, ...(two && check === undefined ? { u: 1 as const } : {}) };
        return;
      }
      const high = rows[i]!.h;
      if (high !== undefined && n >= high) return void ((next[i] = { ...next[i]!, n: high, v: "?" }), delete next[i]!.h); // compared with that in the next round
      if (n > was) {
        const known = o.signed ? o.signed(who[i]!, was, n) : 0;
        if (n - was > known) {
          await o.prove({
            seen: `number:${who[i]}:${n}`, group: g.key, wallet: wallets[i]!,
            what: `${n - was - known} ${n - was - known === 1 ? "transaction was" : "transactions were"} signed with the key of ${wallets[i]!.address}${name(i)} that this service never signed (its number went from ${was} to ${n})`,
          }, { ...(o.signed && !g.always ? { at: async () => rows[i]!.a ?? 0 } : {}), doubt: !!rows[i]!.u, sure: also(async (s) => { const there = (await s.numbers([who[i]!], block))[0]; return there === undefined ? undefined : there >= n; }) });
        }
      }
      if (n >= was) { // one that is behind says less
        next[i] = { ...next[i]!, n, a: t };
        delete next[i]!.u;
        return;
      }
      // Wallets don't count backwards: then it was written down wrong, and as long as that stands nothing would be noticed
      const check = two && (await (other ? o : two).pages.numbers([who[i]!], block).catch(() => undefined))?.[0];
      if (two && (check === undefined || check >= was)) return;
      const since = rows[i]!.l ?? t;
      if (t - since < DAY / 24) return void (next[i]!.l = since);
      await o.prove({ seen: `lower:${who[i]}:${was}:${n}`, group: g.key, wallet: wallets[i]!, what: `the key of ${wallets[i]!.address}${name(i)} has signed ${Math.max(n, check ?? 0)} transactions and not ${was}, as a node had said before: until now nobody could have noticed a few more` }, { doubt: true });
      next[i] = { ...next[i]!, n: Math.max(n, check ?? 0), a: t, h: was };
    }, () => void (next[i]!.v = rows[i]?.v ?? "?"));
  });

  next.forEach((row, i) => {
    const text = JSON.stringify(row);
    if (text !== JSON.stringify(rows[i])) state.set(SPACE, key(g.key, who[i]!), text, true);
  });
  state.set(SPACE, g.key, JSON.stringify({ block: block.toString(), at: t }));
  const all = state.keys(SPACE).filter((k) => k.startsWith(`${g.key} `));
  if (all.length > 2 * wallets.length + 1_000) { // mostly wallets that are no longer watched
    const mine = new Set(who.map((w) => key(g.key, w)));
    for (const k of all) if (!mine.has(k)) state.delete(SPACE, k);
  }
  if (failed.length) throw failed[0];
}
