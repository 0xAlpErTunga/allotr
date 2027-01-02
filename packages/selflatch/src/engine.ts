// What createSelflatch() and createOutside() share: the watch, one latch, getting the money out, and saying what happened. Nothing of Node in
// here, so that the second one can run where there is no disk.

import { formatUnits, isAddress } from "viem";
import type { BrakeTold } from "./brakes.ts";
import { rightPlace, viemMoneyLogs, type Node } from "./chain.ts";
import { hush } from "./hush.ts";
import type { Stop } from "./latch.ts";
import type { Ledger } from "./ledger.ts";
import { LiveWatch } from "./live.ts";
import { inWords } from "./phone.ts";
import type { State } from "./state.ts";
import { Trail, type Moved } from "./trail.ts";
import { within } from "./within.ts";
import { viemWallets } from "./wallets.ts";
import { beat, EXAMPLE_LIMITS, notQuietForEver, quietUntil, WalletWatch, type Doubt, type Finding, type Wallet, type WatchLimits, type WatchOptions } from "./watch.ts";

/** Where the one stop is kept. */
export type Latch = {
  stopped(): Stop | undefined;
  /** Keeps the one that is there, if there is one. Throws when it can't be written: the engine then holds it itself and tries again. */
  shut(stop: Stop): void;
  open(): void;
  /** Where it is, for a line in the log. */
  name: string;
};

const EVERY = 120; // seconds between rounds
const REMIND = 86_400; // seconds between two words about the same blindness
const RECOVERIES = 10; // rounds, before a person is called
const ONCE_MORE = 600; // seconds between two recoveries while it stays shut: money may still come in
const HUNG = 900; // seconds after which a round that hasn't come to an end is given up, and the next one begins
const SLOW = 300_000; // ms until a recovery is said to hang; the watch goes on without it
const BY = "selflatch"; // who stopped it, when it was a theft

/** What can stop seeing. "chain": the search. "line": only the instant announcing; the search goes on. "canary": the canary's transfer wasn't
    found in time, so a theft might not be either. "test": the same of the look it takes once a day at a payment of yours as if it were a thief's. "outside": the watcher outside can't be reached, or says it sees nothing itself. */
export type Sight = "chain" | "line" | "canary" | "test" | "outside";
/** What you should hear of. Send "latched", "recover-failed", "blind", "silent", "setup" and "doubt" to a phone: nothing opens again until somebody has looked. */
export type Told =
  | { kind: "latched"; finding: Finding }
  | { kind: "robbed"; finding: Finding } // one more wallet, while everything is shut already; the first five are told, all are in the log
  | { kind: "recovered"; tries: number }
  | { kind: "recover-failed"; error: string; tries: number; last: boolean } // `last`: it goes on every ten minutes, but nothing more is said until it works
  | { kind: "stopped" | "opened"; by: string; note: string }
  | { kind: "still-shut"; stop: Stop } // an hour after it was shut, and every day
  | { kind: "moved"; moved: Moved; again?: true } // where the stolen money went on to: for the token's issuer and the exchanges, while it can still be held
  | { kind: "doubt"; finding: Finding; why: Doubt } // looks like a theft but proves nothing, or the second node doesn't see it; nothing was stopped
  | ({ kind: "brake" } & BrakeTold) // half of a limit is used up, or it was reached and something wasn't signed; said once per hour or day
  | { kind: "noise"; from: bigint; to: bigint } // somebody fills the chain with empty transfers that name your wallets
  | { kind: "version"; was: string; now: string } // another version of your service runs now. If nobody put one there, somebody else did
  | { kind: "blind"; what: Sight; since: number; error: string } // again every day until it sees
  | { kind: "sees-again"; what: Sight }
  | { kind: "silent"; since: number } // createOutside() only: your service hasn't said for that long what it signs
  | { kind: "speaks-again" }
  /** `which` of them, without anything of yours in it. */
  | { kind: "setup"; which: "wallets()" | "decoys()" | "old()" | "own" | "none" | "unlisted" | "start" | "rounds"; what: string } // something about how it is set up leaves you unprotected: a wallet nobody watches, a list without wallets, no start()
  | { kind: "older"; since: number }; // createOutside() only: the service remembers a word this memory doesn't have, so an older copy of it was put back
/** `missed`: so many like it came before this one and weren't told one by one, because somebody else can bring them about as often as they like. */
export type Said = Told & { missed?: number };

export type EngineOptions = {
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
  /** These wallets are signed over to contracts on purpose (EIP-7702). Otherwise that is a theft: nobody can do it without the key. */
  contracts?: boolean;
  /** These wallets' keys sign transactions elsewhere too, without this package's signer: their number isn't compared with the list. A
      transfer among those still counts as a theft. */
  sends?: boolean;
  /** Look not only at what left the wallets but also at how they stand: signed over to a contract, more transactions signed than are in the
      list, a balance that fell by more than what left. On unless you say false (a node has to answer eth_call for blocks a minute old). */
  books?: boolean;
  /** Wallets with a little money in them that stand among the real ones, in your database too, and that your service never uses. Whoever does
      has your keys; a request to sign with one is enough. */
  decoys?: () => readonly Wallet[] | Promise<readonly Wallet[]>;
  /** Wallets you have given up because somebody else may have their keys: what leaves them is told and stops nothing. Without this a thief who
      still has an old key could shut you down again and again. */
  old?: () => readonly Wallet[] | Promise<readonly Wallet[]>;
  /** An older copy of the database was put back at this time (unix seconds): what was signed since that copy isn't in it, so what happened
      until a while after is told only. Leave it there or take it out later, it counts once. */
  restored?: number;
  /** A fire drill: from this wallet you sign a tiny transfer without this package's signer, at least once every `every` seconds, by a clock of
      your own. Selflatch has to find it like a theft (it stops nothing); when it doesn't, it is "blind". Only that proves that a real one
      would be found today. */
  canary?: { wallet: string; every: number };
  /** Where the list of signatures and the watch's memory are kept: openStore() of selflatch/sqlite, storeOver() of selflatch/store, or your own. */
  ledger: Ledger;
  state: State;
  /** wss:// address of a node that announces at once. Without it a theft is noticed by the search, within about two minutes. */
  live?: string | undefined;
  /** Gets the money out of reach and takes back what can be taken back. Runs after everything has stopped; called again every two minutes
      until it doesn't throw, also after a restart, and every ten minutes for as long as it stays shut, because money can still come in. So
      it has to be able to go on where it was, and do nothing when there is nothing to do. */
  recover?: () => Promise<void>;
  tell: (t: Said) => unknown;
  limits?: Partial<WatchLimits>;
  /** Your service's own version, e.g. the commit it was built from: "version" is told when another one runs. */
  version?: string;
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

/** Whoever writes plain JavaScript can give anything. */
const isWallet = (w: unknown): w is Wallet => typeof (w as Wallet | undefined)?.address === "string" && isAddress((w as Wallet).address, { strict: false });
export const first = (e: unknown) => String((e as Error)?.message ?? e).split("\n")[0]!.slice(0, 160);

export type Engine = ReturnType<typeof createEngine>;

export function createEngine(o: EngineOptions & { latch: Latch; /** false: it learns its wallets only later, so none at the start is nothing to tell. */ empty?: false; settled?: WatchOptions["settled"] }) {
  const { state, ledger, client, latch } = o, now = o.now ?? (() => Math.floor(Date.now() / 1000)), log = o.log ?? ((l) => console.error(`selflatch: ${l}`));
  const limits = { ...EXAMPLE_LIMITS, ...o.limits }, blockSeconds = o.blockSeconds ?? (client.chain?.blockTime ?? 0) / 1000;
  const token = { symbol: o.token.symbol ?? "USDC", decimals: o.token.decimals ?? 6 };
  for (const [name, v] of Object.entries({ ...limits, blockSeconds, ...(o.canary ? { "canary.every": o.canary.every } : {}) })) if (!Number.isFinite(v) || v <= 0) throw new Error(`selflatch: ${name} must be a number above 0${name === "blockSeconds" && o.blockSeconds === undefined ? " (viem doesn't know how long a block of this chain takes: say so yourself)" : ""}`);
  for (const name of Object.keys(o.limits ?? {})) if (!Object.hasOwn(EXAMPLE_LIMITS, name)) throw new Error(`selflatch: there is no limits.${name}`);
  if (typeof o.tell !== "function") throw new Error("selflatch: tell is missing: nobody would hear of a theft");
  if (limits.full >= limits.requests) throw new Error("selflatch: limits.full must be less than limits.requests");
  const send = (t: Said) => void (async () => o.tell(t))().catch((e) => log(`!!! URGENT this couldn't be told (${first(e)}): ${t.kind}`));
  /** What others can bring about as often as they like, a few times an hour. */
  const often = (t: Told): string | undefined => (t.kind === "doubt" ? `doubt ${t.why} ${t.finding.group ?? ""}` : // what is done with a key given up long ago mustn't hide what happens to those in use
     t.kind === "brake" ? `brake ${t.brake} ${t.level}` : t.kind === "version" || t.kind === "moved" || t.kind === "older" ? t.kind : t.kind === "setup" ? `setup ${t.which}` : undefined);
  const tell = (t: Told) => {
    const kind = often(t);
    if (!kind) return send(t);
    const say = () => (t.kind === "moved" || t.kind === "doubt" || t.kind === "setup") && log(inWords(t).text); // in full: a phone gets no addresses, and it is told once
    let now_: { missed: number } | undefined = { missed: 0 };
    try {
      now_ = hush(state, now(), kind);
    } catch {} // a full disk: better too often than not at all
    if (now_) (say(), send(now_.missed ? { ...t, missed: now_.missed } : t));
    else log(`not told, because there were so many: ${t.kind}${t.kind === "doubt" ? `: ${t.finding.what}` : t.kind === "brake" || t.kind === "setup" ? `: ${t.what}` : ""}`);
  };

  // ── The latch ─────────────────────────────────────────────────────────
  let unwritten: Stop | undefined; // a stop that couldn't be written
  const stopped = () => latch.stopped() ?? unwritten;
  const shut = (stop: Stop) => {
    try {
      latch.shut(stop);
      unwritten = undefined;
    } catch (e) {
      unwritten = stop;
      log(`!!! URGENT the latch couldn't be written to ${latch.name} (${first(e)}): this process signs nothing, but others on this machine go on. Stop them by hand`);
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
    let slow: ReturnType<typeof setTimeout> | undefined;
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
  /** The longest that one of your signatures was good for, if that is longer than limits.quiet. */
  const longest = () => Math.max(limits.quiet, Number(state.get("guard", "longest") ?? 0));
  beat(state, now(), limits, true, longest());
  if (o.restored && state.get("guard", "restored") !== String(o.restored)) {
    state.set("guard", "quiet-until", String(Math.max(quietUntil(state), now() + longest())));
    state.set("guard", "restored", String(o.restored));
  }
  /** One memory is for one token on one chain: two in the same one would each throw away how far the other got. */
  const same = async () => {
    const id = `${client.chain?.id ?? (await client.getChainId())}:${o.token.address.toLowerCase()}`, was = state.get("guard", "chain");
    if (was === undefined) state.set("guard", "chain", id);
    else if (was !== id) throw new Error(`this database belongs to the watch of ${was} (chain:token) and this is ${id}: give each its own`);
  };
  let right = 0, wrong: string | undefined; // when the nodes and the token were last found to be the ones meant
  const place = async () => {
    if (right && now() - right < REMIND) return;
    const { second, open } = await rightPlace({ client, second: o.second, chainId: client.chain?.id, token: o.token.address });
    wrong = second;
    if (!second && !open) right = now();
  };
  const canary = o.canary?.wallet, its = canary?.toLowerCase();
  let both = false;
  const wrongs = new Map<string, number>();
  /** Once a day for as long as it is so, also if this is created anew all the time. Without `what` it isn't so any more. */
  const setup = (which: (Told & { kind: "setup" })["which"], what?: string) => {
    let at = wrongs.get(which);
    try {
      at ??= Number(state.get("guard", `setup ${which}`) ?? 0);
      if (what === undefined ? at : now() - at >= REMIND) what === undefined ? state.delete("guard", `setup ${which}`) : state.set("guard", `setup ${which}`, String(now()));
    } catch {}
    if (what === undefined) return void wrongs.set(which, 0);
    if (now() - (at ?? 0) < REMIND) return void wrongs.set(which, at ?? 0);
    wrongs.set(which, now());
    tell({ kind: "setup", which, what });
  };
  /** One entry that is no wallet mustn't keep the others from being watched. What it is isn't said: it may be a key. */
  const valid = (all: readonly Wallet[], from: "wallets()" | "decoys()" | "old()", which: typeof from | "own" = from): Wallet[] => {
    const good = all.filter(isWallet), bad = all.length - good.length;
    setup(which, bad ? `${from} gives ${bad} of ${all.length} that are no wallets, the first in place ${all.findIndex((w) => !isWallet(w)) + 1}. Each has to be { address: "0x…" }; these aren't watched, the others are` : undefined);
    return good;
  };
  const named = async () => {
    const all = valid(await within(o.wallets, "wallets()"), "wallets()"), rest = its ? all.filter((w) => w.address.toLowerCase() !== its) : all;
    if (rest.length < all.length && !both) ((both = true), log(`⚠ wallets() gives the canary ${canary} too: its drill stops nothing, and neither would a theft from it`));
    return rest;
  };
  // An empty list would pass over whatever happens meanwhile, for good
  const wallets = async () => {
    const all = await named();
    if (all.length) { if (!state.get("guard", "wallets")) state.set("guard", "wallets", "1"); }
    else if (state.get("guard", "wallets")) throw new Error("wallets() gave none although there were some before");
    else if (o.empty !== false) setup("none", "wallets() gives no wallet: nothing is watched until it does");
    return all;
  };
  const decoys = async () => (o.decoys ? valid(await within(o.decoys, "decoys()"), "decoys()") : []);
  const live: LiveWatch | undefined = o.live ? new LiveWatch({
    url: o.live, chainId: () => client.chain?.id ?? client.getChainId(), token: o.token.address, log, now,
    wallets: async () => [...(await wallets()), ...(await decoys())].map((w) => w.address).concat(canary ? [canary] : []),
  }) : undefined;
  const at = (n: Node | undefined) => (n as { transport?: { url?: string } } | undefined)?.transport?.url;
  if (!o.second || (at(client) && at(client) === at(o.second))) log(`⚠ there is ${o.second ? "the same node twice" : "no second node"}: what the first one says is believed alone, and if it leaves something out of a payment of yours, everything stops`);
  const logs = viemMoneyLogs(client, o.token.address, o.second), trail = new Trail({
    logs, state, now, chunk: o.chunk ?? 2_000n,
    mine: async () => [...(await named()), ...(await decoys())].flatMap((w) => [w.address, ...(w.to ?? [])]),
  });

  let latched = false; // a theft was told, and that couldn't be written down: a full disk
  /** A theft, whoever found it. What it gives back gets the money out. */
  const theft = (finding: Finding): (() => Promise<void>) | undefined => {
    const again = !!stopped() && (latched || !!state.get("guard", "latched")); // the thief goes on; it was told and is being dealt with
    shut({ at: now(), by: BY, why: finding.what.slice(0, 500) });
    try {
      const w = finding.wallet?.address.toLowerCase();
      if (w && state.get("guard-robbed", w) === undefined) {
        state.set("guard-robbed", w, String(now()));
        if (again) {
          log(`!!! URGENT one more: ${finding.what}`);
          if (state.keys("guard-robbed").length <= 5) tell({ kind: "robbed", finding });
        }
      }
      if (finding.odd?.to) trail.from(finding.odd);
    } catch {}
    if (again) return undefined;
    latched = true;
    try {
      state.set("guard", "latched", String(now()));
      latched = false;
      state.delete("guard", "shut-told");
    } catch {}
    if (o.recover) keepTries("0");
    log(`!!! URGENT ${finding.what}`);
    tell({ kind: "latched", finding });
    return o.recover ? recoverInTime : undefined;
  };
  const watch = new WalletWatch({
    logs: { ...logs, ...(o.second ? {} : { confirm: logs.of }) }, ledger, state, limits, blockSeconds, chunk: o.chunk ?? 2_000n, log, now, token,
    groups: [
      // First: wallets() may give the decoys too, and there what happened just after a start would only be told
      ...(o.decoys ? [{ key: "decoy", wallets: decoys, always: true, say: (_: unknown, w: Wallet) => `the decoy ${w.address}${w.name ? ` (${w.name})` : ""} was used, which your service never does: whoever did it has your keys` }] : []),
      { key: "block", wallets, approvals: !!o.approvals, contracts: !!o.contracts, sends: !!o.sends },
      ...(o.old ? [{ key: "old", wallets: async () => valid(await within(o.old!, "old()"), "old()"), notice: true, sends: true, contracts: true }] : []),
      ...(canary ? [{ key: "canary", wallets: () => [{ address: canary }], always: true, sends: true, contracts: true }] : []),
    ],
    ...(o.books === false ? {} : { books: {
      pages: viemWallets(client, o.token.address),
      ...(o.second ? { second: { pages: viemWallets(o.second, o.token.address), logs: viemMoneyLogs(o.second, o.token.address) } } : {}),
    } }),
    ...(live ? { live } : {}), ...(o.settled ? { settled: o.settled } : {}),
    onProof(finding) {
      if (finding.group === "canary") return void state.set("guard", "canary-heard", String(now()));
      return theft(finding);
    },
    onDoubt: (finding, why) => finding.group !== "canary" && tell({ kind: "doubt", finding, why }),
    onNoise: (from, to) => tell({ kind: "noise", from, to }),
  });

  // ── What it sees ──────────────────────────────────────────────────────
  if (canary && !state.get("guard", "canary-heard")) state.set("guard", "canary-heard", String(now()));
  const seenAt = Number(state.get("guard", "ok") ?? now()); // a watcher that is created anew all the time has to notice too that it never sees anything
  const sight = Object.fromEntries((["chain", "line", "canary", "test", "outside"] as const).map((w) => [w, { ok: now(), told: 0, error: undefined as string | undefined }])) as Record<Sight, { ok: number; told: number; error: string | undefined }>;
  Object.assign(sight.chain, { ok: Math.min(now(), seenAt), told: Number(state.get("guard", "blind-told") ?? 0) });
  const toldBlind = (at: number) => {
    try {
      if (at) state.set("guard", "blind-told", String(at));
      else state.delete("guard", "blind-told");
    } catch {}
  };
  let worked_ = false;
  const worked = () => {
    try {
      return (worked_ ||= state.get("guard", "ok") !== undefined);
    } catch {
      return true; // the memory can't be read: that is an outage, and this must not keep it from being told
    }
  };
  /** `since`: since when it has been so, if it isn't since the last time it worked here. */
  const see = async (what: Sight, look: () => unknown, patience_ = Math.max(limits.late, 3 * EVERY)) => {
    const s = sight[what], patience = what === "chain" && !worked() ? EVERY : patience_; // it has never worked: then it is how it was set up, and no outage
    try {
      await look();
      ((s.ok = now()), (s.error = undefined));
      if (s.told) ((s.told = 0), what === "chain" && toldBlind(0), tell({ kind: "sees-again", what }));
    } catch (e) {
      if (what === "outside" && !s.error) log(`the watcher outside can't be reached (${first(e)})`);
      s.error = first(e);
      if (what === "chain") log(`couldn't look at the chain (${s.error})`);
      if (now() - s.ok >= patience && now() - s.told >= REMIND) ((s.told = now()), what === "chain" && toldBlind(s.told), tell({ kind: "blind", what, since: s.ok, error: s.error }));
    }
  };
  const version = (v: string) => {
    const was = state.get("guard", "version");
    if (was === v) return;
    state.set("guard", "version", v);
    if (was !== undefined) tell({ kind: "version", was, now: v });
  };
  if (o.version) version(o.version);
  /** That it is shut is easily forgotten once the first alarm is over: an hour later, then every day. */
  const remind = () => {
    const stop = stopped();
    if (!stop) return;
    const told = Number(state.get("guard", "shut-told") ?? 0);
    if (told >= stop.at ? now() - told < REMIND : now() - stop.at < 3_600) return;
    state.set("guard", "shut-told", String(now()));
    tell({ kind: "still-shut", stop });
  };

  let round: Promise<void> | undefined, began = 0, timer: ReturnType<typeof setInterval> | undefined;
  /** Nothing of this may keep the search from being done: on a full disk least of all. */
  const atLeast = async (what: string, job: () => unknown) => {
    try {
      await job();
    } catch (e) {
      log(`couldn't ${what} (${first(e)})`);
    }
  };
  const look = () => {
    if (round && now() - began > HUNG) {
      round = undefined;
      void see("chain", () => Promise.reject(new Error(`the last look hasn't come to an end in ${HUNG / 60} minutes`)));
    }
    if (round) return round;
    began = now();
    const mine: Promise<void> = go().finally(() => void (round === mine && (round = undefined)));
    return (round = mine);
  };
  const go = () => (async () => {
    await see("chain", async () => {
      await atLeast("write that the watch is there", () => beat(state, now(), limits, false, longest()));
      if (unwritten) shut(unwritten);
      if (latched && stopped()) await atLeast("write down the theft", () => (state.set("guard", "latched", String(now())), (latched = false)));
      await atLeast("look whether the latch is as it was left", held);
      await same();
      await place();
      if (o.recover && stopped() && (tries() !== undefined || state.get("guard", "latched")) && pending()) await atLeast("get the money out", recoverInTime);
      try {
        await watch.round();
      } finally {
        if (stopped()) {
          const moved = await trail.follow().catch((e) => void log(`couldn't follow the stolen money (${first(e)})`));
          if (moved) {
            tell({ kind: "moved", moved, ...(state.get("guard", "moved") ? { again: true as const } : {}) });
            await atLeast("write that it was told", () => state.set("guard", "moved", "1"));
          }
        }
      }
      if (wrong) throw new Error(wrong);
      notQuietForEver(state, now(), longest());
      state.set("guard", "ok", String(now()));
    });
    if (live) await see("line", () => live.check());
    if (o.canary) await see("canary", () => {
      const quiet = now() - Number(state.get("guard", "canary-heard"));
      if (quiet > o.canary!.every) throw new Error(`the canary's transfer hasn't been found for ${Math.floor(quiet / 60)} minutes: either none was sent, or a theft wouldn't be found either`);
    }, 0);
    if (!sight.chain.error) await see("test", async () => {
      if (now() - Number(state.get("guard", "tested") ?? 0) >= REMIND && (await watch.drill("block"))) state.set("guard", "tested", String(now()));
    }, 3_600);
    try {
      remind();
    } catch (e) {
      log(`couldn't say that it is still shut (${first(e)})`);
    }
  })().catch((e) => log(`!!! URGENT a round failed (${first(e)})`));

  /** Only open() opens: a latch that was removed or changed by hand is written again. */
  const held = () => {
    const since = state.get("guard", "latched");
    if (stopped()) return;
    latched = false;
    if (!since) return void (here !== undefined && keepTries(undefined)); // opened by another process
    shut({ at: Number(since), by: BY, why: "a theft was found and nobody has opened it with open() since" });
    log("!!! URGENT the latch was open without open(): it is shut again");
  };
  held();

  return {
    stopped, tell, theft, watch, see, valid, setup, log, now, limits, token, first, version, decoys, wallets: named, longest, recoverInTime, round: look,
    unit: (v: bigint) => `${formatUnits(v, token.decimals)} ${token.symbol}`,
    /** Seconds since everything was last looked at without an error, also over a restart. */
    blindFor: () => now() - Number(state.get("guard", "ok") ?? sight.chain.ok),
    assertOpen() {
      const stop = stopped();
      if (stop) throw new Latched(stop);
    },
    stop(by: string, why: string) {
      shut({ at: now(), by, why });
      tell({ kind: "stopped", by, note: why });
    },
    async open(by: string, note = "", { sameKeys = false } = {}) {
      const has = sameKeys ? [] : await named(), robbed = state.keys("guard-robbed"); // these last: one may be found while the wallets are looked up
      if (robbed.length && !sameKeys) {
        const still = has.filter((w) => robbed.includes(w.address.toLowerCase()));
        if (still.length) throw new Error(`selflatch: still shut: somebody has the key of ${still.slice(0, 5).map((w) => w.address).join(", ")}${still.length > 5 ? ` and ${still.length - 5} more` : ""}, and wallets() still gives ${still.length > 1 ? "them" : "it"}. Replace the keys first and give the old wallets as old() (at the watcher outside with the order "retire"), or say { sameKeys: true } if you are sure it was no theft`);
      }
      state.delete("guard", "latched"); // first: another process that watches would shut it again
      keepTries(undefined); // nothing is moved behind this person's back
      latch.open();
      unwritten = undefined;
      latched = false;
      for (const w of robbed) state.delete("guard-robbed", w);
      state.delete("guard", "shut-told");
      state.delete("guard", "moved");
      trail.end();
      tell({ kind: "opened", by, note });
    },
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
    status: () => ({
      stopped: stopped(), quietUntil: quietUntil(state), chain: { ok: Number(state.get("guard", "ok") ?? 0), ...(sight.chain.error ? { error: sight.chain.error } : {}) },
      ...(live ? { line: sight.line.error ? { error: sight.line.error } : {} } : {}), ...(o.canary ? { canary: { ok: Number(state.get("guard", "canary-heard")) } } : {}),
    }),
  };
}
