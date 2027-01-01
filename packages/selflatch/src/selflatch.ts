// Everything put together for the usual case: one token on one chain, wallets whose keys are in your hands, one machine.

import type { LocalAccount } from "viem";
import { viemMoneyLogs, type Node } from "./chain.ts";
import { AREAS, changeLatch, latchReader, type Stop } from "./latch.ts";
import { noted, unwritable, type Ledger } from "./ledger.ts";
import { LiveWatch } from "./live.ts";
import type { State } from "./state.ts";
import { beat, EXAMPLE_LIMITS, quietUntil, WalletWatch, type Finding, type Wallet, type WatchLimits } from "./watch.ts";

const EVERY = 120; // seconds between rounds
const REMIND = 86_400; // seconds between two words about the same blindness
const RECOVERIES = 10; // rounds, before a person is called
const ONCE_MORE = 600; // seconds between two recoveries while it stays shut: money may still come in
const SLOW = 300_000; // ms until a recovery is said to hang; the watch goes on without it

/** What you should hear of. Send "latched", "recover-failed", "blind" and "doubt" to a phone: nothing opens again until somebody has looked. */
export type Told =
  | { kind: "latched"; finding: Finding }
  | { kind: "recovered"; tries: number }
  | { kind: "recover-failed"; error: string; tries: number; last: boolean } // `last`: it goes on every ten minutes, but nothing more is said until it works
  | { kind: "stopped" | "opened"; by: string; note: string }
  | { kind: "doubt"; finding: Finding; why: "quiet" | "unknown" } // looks like a theft but proves nothing, or the second node doesn't see it; nothing was stopped
  | { kind: "noise"; from: bigint; to: bigint } // somebody fills the chain with empty transfers that name your wallets
  | { kind: "blind"; what: "chain" | "line"; since: number; error: string } // again every day until it sees. "line": only the instant announcing; the search goes on
  | { kind: "sees-again"; what: "chain" | "line" };

export type SelflatchOptions = {
  /** viem's PublicClient. */
  client: Node;
  /** A node of another provider. A theft is asked there too before anything stops. Without it the first node alone is believed, and one that
      leaves something out can stop everything. */
  second?: Node;
  token: { address: `0x${string}`; symbol?: string; decimals?: number }; // 6 decimals unless said otherwise
  /** All wallets whose keys are yours. Asked again in every round, so it may come from your database. */
  wallets: () => readonly Wallet[] | Promise<readonly Wallet[]>;
  /** These wallets let contracts take their token (a swap does): an approval alone is no theft then. What such a contract takes in a
      transaction that isn't yours still is, unless it goes to an address in the wallet's `to`. */
  approvals?: boolean;
  /** The latch: a small file the other services on this machine can look at too (selflatch/latch). */
  file: string;
  /** Where the list of signatures and the watch's memory are kept: openStore() of selflatch/sqlite, or your own. */
  ledger: Ledger;
  state: State;
  /** wss:// address of a node that announces at once. Without it a theft is noticed by the search, within about two minutes. */
  live?: string | undefined;
  /** Gets the money out of reach and takes back what can be taken back. Runs after everything has stopped; called again every two minutes
      until it doesn't throw, also after a restart, and every ten minutes for as long as it stays shut, because money can still come in. So
      it has to be able to go on where it was, and do nothing when there is nothing to do. */
  recover?: () => Promise<void>;
  tell: (t: Told) => unknown;
  limits?: Partial<WatchLimits>;
  blockSeconds?: number; // known from the client's chain for most
  chunk?: bigint; // blocks in one search, no more than your node takes; 2,000
  log?: (line: string) => void;
  now?: () => number; // unix seconds
};

export class Latched extends Error {
  readonly stop: Stop;
  constructor(stop: Stop) {
    super("selflatch: everything is stopped until a person opens it again; nothing was signed");
    this.name = "Latched";
    this.stop = stop;
  }
}

export type Selflatch = {
  /** The signer to use everywhere from now on: it writes down what it signs, and signs nothing while the latch is shut.
      `whileShut`: for recover() only, and for giving users their own money back. */
  signer(account: LocalAccount, o?: { whileShut?: boolean }): LocalAccount;
  stopped(): Stop | undefined;
  /** Throws Latched. Ask it before anything that moves money or takes some in. */
  assertOpen(): void;
  /** By hand. */
  stop(by: string, why: string): void;
  /** Only a person should call this, after the keys have been replaced. A script can, beside the service: createSelflatch() with the same
      options, and no start(). */
  open(by: string, note?: string): void;
  /** A theft you have found yourself, by something else only your keys can do. `seen`: counts once. */
  proof(f: { seen: string; what: string }): Promise<void>;
  start(): void;
  close(): void;
  /** One round now; start() does this every two minutes. Never throws. */
  round(): Promise<void>;
  status(): { stopped: Stop | undefined; quietUntil: number; chain: { ok: number; error?: string }; line?: { error?: string } };
};

const first = (e: unknown) => String((e as Error)?.message ?? e).split("\n")[0]!.slice(0, 160);

export function createSelflatch(o: SelflatchOptions): Selflatch {
  const { state, ledger, client } = o, now = o.now ?? (() => Math.floor(Date.now() / 1000)), log = o.log ?? ((l) => console.error(`selflatch: ${l}`));
  const limits = { ...EXAMPLE_LIMITS, ...o.limits }, blockSeconds = o.blockSeconds ?? (client.chain?.blockTime ?? 0) / 1000;
  for (const [name, v] of Object.entries({ ...limits, blockSeconds })) if (!Number.isFinite(v) || v <= 0) throw new Error(`selflatch: ${name} must be a number above 0`);
  if (limits.full >= limits.requests) throw new Error("selflatch: limits.full must be less than limits.requests");
  const tell = (t: Told) => void (async () => o.tell(t))().catch((e) => log(`!!! URGENT this couldn't be told (${first(e)}): ${t.kind}`));

  // ── The latch ─────────────────────────────────────────────────────────
  const latch = latchReader(o.file, AREAS, { log });
  const stopped = () => latch.stopped("all");
  let unwritten: Stop | undefined; // a stop that couldn't be written to the file
  const shut = (stop: Stop) => {
    try {
      changeLatch(o.file, AREAS, ({ stops }) => ({ stops: { all: stop, ...stops } })); // the first reason stays
      unwritten = undefined;
      latch.force(undefined);
    } catch (e) {
      unwritten = stop;
      latch.force({ stops: { all: stop } });
      log(`!!! URGENT the latch couldn't be written to ${o.file} (${first(e)}): this process signs nothing, but others on this machine go on. Stop them by hand`);
    }
  };

  // ── Getting the money out ─────────────────────────────────────────────
  let recoveredAt = 0;
  let here: string | undefined; // the same as in the memory, for when that can't be written
  const tries = () => here ?? state.get("guard", "recover");
  const keepTries = (v: string | undefined) => {
    here = v;
    try {
      if (v === undefined) state.delete("guard", "recover");
      else state.set("guard", "recover", v);
    } catch (e) {
      log(`couldn't write how far recovering got (${first(e)})`);
    }
  };
  let recovering: Promise<void> | undefined;
  const recover = () => (recovering ??= (async () => {
    const before = tries(), n = Number(before ?? 0) + 1;
    recoveredAt = now();
    try {
      await o.recover!();
      keepTries(undefined);
      if (before !== undefined) tell({ kind: "recovered", tries: n });
    } catch (e) {
      const last = n === RECOVERIES;
      if (stopped()) keepTries(String(n));
      if (n === 1 || last) tell({ kind: "recover-failed", error: first(e), tries: n, last });
      else log(`recovering failed again, ${n} times now (${first(e)})`);
    }
  })().finally(() => (recovering = undefined)));
  /** One that hangs mustn't hold the watch. It isn't started a second time beside itself. */
  const recoverInTime = async () => {
    if (recovering) return;
    let slow: NodeJS.Timeout | undefined;
    await Promise.race([recover(), new Promise<void>((done) => (slow = setTimeout(() => {
      tell({ kind: "recover-failed", error: "it hasn't come to an end in 5 minutes; it isn't started again until it does", tries: Number(tries() ?? 0) + 1, last: false });
      done();
    }, SLOW)))]).finally(() => clearTimeout(slow));
  };
  const pending = () => {
    const n = tries();
    return n !== undefined && Number(n) < RECOVERIES ? true : now() - recoveredAt >= ONCE_MORE;
  };

  // ── The watch ─────────────────────────────────────────────────────────
  beat(state, now(), limits, true);
  // An empty list would pass over whatever happens meanwhile, for good
  const wallets = async () => {
    const all = await o.wallets();
    if (all.length) { if (!state.get("guard", "wallets")) state.set("guard", "wallets", "1"); }
    else if (state.get("guard", "wallets")) throw new Error("wallets() gave none although there were some before");
    return all;
  };
  const live: LiveWatch | undefined = o.live ? new LiveWatch({
    url: o.live, chainId: () => client.chain?.id ?? client.getChainId(), token: o.token.address, log, now, wallets: async () => (await wallets()).map((w) => w.address),
  }) : undefined;
  const at = (n: Node | undefined) => (n as { transport?: { url?: string } } | undefined)?.transport?.url;
  if (!o.second || (at(client) && at(client) === at(o.second))) log(`⚠ there is ${o.second ? "the same node twice" : "no second node"}: what the first one says is believed alone, and if it leaves something out of a payment of yours, everything stops`);
  const logs = viemMoneyLogs(client, o.token.address, o.second);
  const watch = new WalletWatch({
    logs: { ...logs, ...(o.second ? {} : { confirm: logs.of }) }, ledger, state, limits, blockSeconds, chunk: o.chunk ?? 2_000n, log, now,
    token: { symbol: o.token.symbol ?? "USDC", decimals: o.token.decimals ?? 6 },
    groups: [{ key: "block", wallets, approvals: !!o.approvals }],
    ...(live ? { live } : {}),
    onProof(finding) {
      const again = !!stopped() && !unwritten && !!state.get("guard", "latched"); // the thief goes on; it was told and is being dealt with
      shut({ at: now(), by: "selflatch", why: finding.what.slice(0, 500) });
      if (again) return undefined;
      try {
        state.set("guard", "latched", String(now()));
      } catch {}
      if (o.recover) keepTries("0");
      log(`!!! URGENT ${finding.what}`);
      tell({ kind: "latched", finding });
      return o.recover ? recoverInTime : undefined;
    },
    onDoubt: (finding, why) => tell({ kind: "doubt", finding, why }),
    onNoise: (from, to) => tell({ kind: "noise", from, to }),
  });

  const sight = { chain: { ok: now(), told: 0, error: undefined as string | undefined }, line: { ok: now(), told: 0, error: undefined as string | undefined } };
  const see = async (what: "chain" | "line", look: () => unknown) => {
    const s = sight[what];
    try {
      await look();
      ((s.ok = now()), (s.error = undefined));
      if (s.told) ((s.told = 0), tell({ kind: "sees-again", what }));
    } catch (e) {
      s.error = first(e);
      if (what === "chain") log(`couldn't look at the chain (${s.error})`);
      if (now() - s.ok >= Math.max(limits.late, 3 * EVERY) && now() - s.told >= REMIND) ((s.told = now()), tell({ kind: "blind", what, since: s.ok, error: s.error }));
    }
  };
  let round: Promise<void> | undefined, timer: NodeJS.Timeout | undefined;
  const look = () => (round ??= (async () => {
    await see("chain", async () => {
      beat(state, now(), limits);
      if (unwritten) shut(unwritten);
      held();
      if (o.recover && stopped() && (tries() !== undefined || state.get("guard", "latched")) && pending()) await recoverInTime();
      await watch.round();
    });
    if (live) await see("line", () => live.check());
  })().finally(() => (round = undefined)));

  /** Only open() opens: a file that was removed or changed by hand is written again. It is written once at the start too: a latch that can't
      be must not be found out at the theft. */
  const held = () => {
    const since = state.get("guard", "latched");
    if (stopped()) return;
    if (!since) return void (here !== undefined && keepTries(undefined)); // opened by another process
    shut({ at: Number(since), by: "selflatch", why: "a theft was found and nobody has opened it with open() since" });
    log("!!! URGENT the latch was open without open(): it is shut again");
  };
  try {
    changeLatch(o.file, AREAS, (s) => s);
  } catch (e) {
    throw new Error(`selflatch: the latch can't be written to ${o.file} (${first(e)})`);
  }
  latch.force(undefined);
  held();

  const assertOpen = () => {
    const stop = stopped();
    if (stop) throw new Latched(stop);
  };
  return {
    stopped, assertOpen,
    signer(account, { whileShut = false } = {}) {
      const s = noted(account, o.token.address, ledger);
      const typed = (async (td: unknown, ...a: unknown[]) => {
        const why = unwritable(td, o.token.address);
        return why ? refuse(why) : (s.signTypedData as (...a: unknown[]) => unknown)(td, ...a);
      }) as unknown as LocalAccount["signTypedData"];
      const ask = <F>(f: F) => (async (...a: unknown[]) => (whileShut || assertOpen(), (f as (...a: unknown[]) => unknown)(...a))) as F;
      const refuse = async (what: string) => Promise.reject(new Error(`selflatch: ${what} can't be written down, and would count as a theft later`)), never = (what: string) => (() => refuse(what)) as never;
      return {
        ...s, signTypedData: ask(typed), signTransaction: ledger.sent ? ask(s.signTransaction) : never("a transaction (this ledger has no `sent`)"), signMessage: ask(s.signMessage),
        sign: never("a signature for a bare hash"), signAuthorization: never("giving the wallet to a contract (EIP-7702)"),
      };
    },
    stop(by, why) {
      shut({ at: now(), by, why });
      tell({ kind: "stopped", by, note: why });
    },
    open(by, note = "") {
      state.delete("guard", "latched"); // first: another process that watches would shut it again
      keepTries(undefined); // nothing is moved behind this person's back
      changeLatch(o.file, AREAS, () => ({ stops: {} }));
      unwritten = undefined;
      latch.force(undefined);
      tell({ kind: "opened", by, note });
    },
    proof: (f) => watch.prove({ seen: `own:${f.seen}`, what: f.what }),
    start() {
      if (timer) return;
      void look();
      timer = setInterval(() => void look(), EVERY * 1000);
      live?.start((found) => watch.hint(found));
    },
    close() {
      clearInterval(timer);
      timer = undefined;
      live?.close();
    },
    round: look,
    status: () => ({ stopped: stopped(), quietUntil: quietUntil(state), chain: { ok: sight.chain.ok, ...(sight.chain.error ? { error: sight.chain.error } : {}) }, ...(live ? { line: sight.line.error ? { error: sight.line.error } : {} } : {}) }),
  };
}
