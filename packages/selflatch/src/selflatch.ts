// Everything put together for the usual case: one token on one chain, wallets whose keys are in your hands, one machine.

import type { LocalAccount } from "viem";
import { brakes, sentSpending, typedSpending, type Brakes } from "./brakes.ts";
import { createEngine, first, Latched, type EngineOptions, type Latch } from "./engine.ts";
import { AREAS, changeLatch, latchReader, tryLatch, type Stop } from "./latch.ts";
import { noted, unwritable } from "./ledger.ts";
import { Link, type Outside } from "./link.ts";
import type { Finding } from "./watch.ts";
import type { Note } from "./wire.ts";

export type SelflatchOptions = EngineOptions & {
  /** The latch: a small file the other services on this machine can look at too (selflatch/latch). */
  file: string;
  /** How much the signer lets out at most. Without them a request that gets through your service can empty every wallet. */
  brakes?: Brakes;
  /** A second watcher on another machine (selflatch/outside). It hears of every signature before it goes out, and goes on when this one can't. */
  outside?: Outside;
  /** Sign nothing while the chain hasn't been seen for so many seconds: whoever cuts you off from your nodes first isn't noticed while they
      steal. Off unless you say so, because an outage of your nodes then stops your payments too. */
  maxBlind?: number;
  /** No authorization may be good for longer, in seconds; a day. Whoever gets hold of one can use it until then, also after everything was stopped. */
  maxValid?: number;
};

/** The chain hasn't been seen for longer than `maxBlind`. */
export class Blind extends Error {
  constructor(seconds: number) {
    super(`selflatch: the chain hasn't been seen for ${Math.floor(seconds / 60)} minutes; nothing was signed`);
    this.name = "Blind";
  }
}

export type Selflatch = {
  /** The signer to use everywhere from now on: it writes down what it signs, and signs nothing while the latch is shut or over your `brakes`
      (it throws Latched, OverLimit or Blind). `whileShut`: without these; for recover() only, and for giving users their own money back. */
  signer(account: LocalAccount, o?: { whileShut?: boolean }): LocalAccount;
  stopped(): Stop | undefined;
  /** Throws Latched or Blind. Ask it before anything that moves money or takes some in. */
  assertOpen(): void;
  /** By hand. */
  stop(by: string, why: string): void;
  /** Only a person should call this, after the keys have been replaced: it says no while wallets() still gives a wallet whose key was stolen,
      unless you say `sameKeys` because it was no theft. Where there is a watcher outside, open that one first. A script can call this beside
      the service: createSelflatch() with the same options, and no start(). */
  open(by: string, note?: string, o?: { sameKeys?: boolean }): Promise<void>;
  /** A theft you have found yourself, by something else only your keys can do. `seen`: counts once. */
  proof(f: { seen: string; what: string }): Promise<void>;
  start(): void;
  close(): void;
  /** One round now; start() does this every two minutes. Never throws. */
  round(): Promise<void>;
  /** A word to the watcher outside now, with everything it has missed; start() does this every half minute. Never throws. */
  beat(): Promise<void>;
  /** chain.ok: unix seconds, when the chain was last seen without an error, by whichever process looks; 0 if never. */
  status(): {
    stopped: Stop | undefined; quietUntil: number; chain: { ok: number; error?: string }; line?: { error?: string }; canary?: { ok: number };
    /** ok: unix seconds, when it last answered. */
    outside?: { ok: number; error?: string };
  };
};

const BEAT = 30_000; // ms between two words to the watcher outside
const UNSEEN = 1_800; // seconds without a look at the chain after which a signature is strange

const fileLatch = (path: string, log: (l: string) => void): Latch => {
  const reader = latchReader(path, AREAS, { log });
  const change = (to: Parameters<typeof changeLatch<"all">>[2]) => (changeLatch(path, AREAS, to, 0o644), reader.force(undefined));
  try {
    tryLatch(path); // one that can't be written must not be found out at the theft
  } catch (e) {
    throw new Error(`selflatch: the latch can't be written to ${path} (${first(e)})`);
  }
  return { name: path, stopped: () => reader.stopped("all"), shut: (stop) => change(({ stops }) => ({ stops: { all: stop, ...stops } })), open: () => change(() => ({ stops: {} })) };
};

export function createSelflatch(o: SelflatchOptions): Selflatch {
  const { ledger, state, maxValid = 86_400 } = o, token = o.token.address;
  if (o.outside && o.outside.whenUnreachable !== "sign" && o.outside.whenUnreachable !== "refuse") throw new Error('selflatch: outside.whenUnreachable must be "sign" or "refuse"');
  if (!(maxValid > 0)) throw new Error("selflatch: maxValid must be a number above 0");
  if (o.maxBlind !== undefined && !(o.maxBlind > 0)) throw new Error("selflatch: maxBlind must be a number above 0");
  const e = createEngine({ ...o, latch: fileLatch(o.file, o.log ?? ((l) => console.error(`selflatch: ${l}`))) });
  const brake = o.brakes && brakes({ rules: o.brakes, state, now: e.now, say: e.unit, tell: (t) => e.tell({ kind: "brake", ...t }) });
  const contracts = [token, ...(o.brakes?.also ?? [])];

  const looked = new Set<string>(); // wallets that were signed for
  const others = new Set<string>(); // tokens this one doesn't watch, and that were signed for
  const born = e.now();
  let unseen = -Infinity, looks = false; // when it was last said that nobody looks; whether this process does

  // ── The watcher outside ───────────────────────────────────────────────
  const said = { ok: e.now(), error: undefined as string | undefined };
  const link = o.outside && new Link({
    outside: o.outside, state, log: e.log, wallets: e.wallets, ...(o.now ? { ms: () => o.now!() * 1000 } : {}),
    says: () => ({ ...(o.version ? { version: o.version } : {}), ...(e.stopped() ? { stop: e.stopped()!, ...(state.get("guard", "outside-stop") === String(e.stopped()!.at) ? { yours: true } : {}) } : {}) }),
    heard({ stop }) {
      if (!stop || e.stopped()) return;
      const act = stop.by === "selflatch" ? e.theft({ seen: `outside:${stop.at}`, what: `the watcher outside has shut everything: ${stop.why}` }) : void e.stop(`${stop.by}, outside`, stop.why);
      try {
        state.set("guard", "outside-stop", String(e.stopped()!.at)); // so that it doesn't hear its own stop from here once it was opened
      } catch {}
      void act?.();
    },
  });
  const beat = async () => {
    const a = await link!.beat();
    ((said.ok = e.now()), (said.error = undefined));
    if (a.blind) throw new Error("it answers, but hasn't seen the chain itself for a while");
  };
  const word = () => beat().catch((x) => ((said.error = first(x)), Promise.reject(x)));
  const speak = () => e.see("outside", word, 300);
  let timer: ReturnType<typeof setInterval> | undefined, speaking = false;

  const isToken = (td: unknown) => {
    const { domain, primaryType } = td as { domain?: { verifyingContract?: string }; primaryType?: string };
    return domain?.verifyingContract?.toLowerCase() === token.toLowerCase() && primaryType !== "CancelAuthorization";
  };
  const assertOpen = () => {
    e.assertOpen();
    const blind = o.maxBlind === undefined ? 0 : e.blindFor();
    if (blind > (o.maxBlind ?? 0)) throw new Blind(blind);
  };
  return {
    stopped: e.stopped, assertOpen, stop: e.stop, round: () => ((looks = true), e.round()), beat: async () => void (link && (await speak())),
    signer(account, { whileShut = false } = {}) {
      const s = noted(account, token, ledger, o.client.chain?.id), address = account.address.toLowerCase();
      /** Once: a wallet that isn't watched can be emptied without a word. */
      const watched = () => {
        if (looked.has(address)) return;
        looked.add(address);
        void Promise.all([e.wallets(), (async () => o.old?.() ?? [])()]).then((all) => {
          if (!all.flat().some((w) => w?.address?.toLowerCase() === address)) e.tell({ kind: "setup", which: "unlisted", what: `this service signs for ${account.address}, but wallets() doesn't give it: what somebody else takes out of it isn't noticed` });
        }).catch(() => looked.delete(address));
      };
      type F = (...a: unknown[]) => Promise<unknown>;
      const refuse = async (what: string) => Promise.reject(new Error(`selflatch: ${what} can't be written down, and would count as a theft later`)), never = (what: string) => (() => refuse(what)) as never;
      const ask = async () => {
        if (o.decoys && (await e.decoys()).some((w) => w.address.toLowerCase() === account.address.toLowerCase())) {
          const act = e.theft({ seen: `decoy:${account.address}:${e.now()}`, what: `somebody asked this service to sign for the decoy ${account.address}, which it never does` } satisfies Finding);
          void act?.();
          throw new Latched(e.stopped()!);
        }
        watched();
        const blind = e.blindFor(), up = e.now() - born, never = !looks && !e.status().chain.ok && up > 150;
        if ((never || (blind > UNSEEN && up > (looks ? UNSEEN : 150))) && e.now() - unseen > 3_600) ((unseen = e.now()), e.tell({ kind: "setup", which: "start", what: `this service signs, and nobody has looked at the chain ${never ? "yet" : `for ${Math.floor(blind / 60)} minutes`}: was start() called, here or in the process that watches?` }));
        if (!whileShut) assertOpen(); // last: it may have been shut while that was looked up
      };
      /** What the brakes have counted is taken back when nothing was signed after all. */
      const unless = async <T>(back: (() => void) | undefined, job: () => Promise<T>): Promise<T> => {
        try {
          return await job();
        } catch (x) {
          back?.();
          throw x;
        }
      };
      /** The watcher has it, and may have said meanwhile that everything is stopped. */
      const outside = async (n: Note) => (await link?.note({ ...n, ...(whileShut ? { shut: true as const } : {}) }, whileShut && !!e.stopped()), whileShut || e.assertOpen());
      const signTypedData: F = async (td, ...a) => {
        await ask();
        const why = unwritable(td, token);
        if (why) return refuse(why);
        const until = Number((td as { message?: { validBefore?: unknown } }).message?.validBefore ?? 0), good = until - e.now();
        if (isToken(td) && good > maxValid && whileShut) e.log(`this authorization is good for ${Math.ceil(good / 3_600)} hours`); // the money has to get out
        else if (isToken(td) && good > maxValid) return Promise.reject(new Error(`selflatch: this authorization would be good for ${Math.ceil(good / 3_600)} hours, and ${+(maxValid / 3_600).toFixed(1)} are the most: whoever gets hold of it could use it long after everything was stopped. Sign it for less, or set maxValid`));
        if (isToken(td) && good > e.longest()) state.set("guard", "longest", String(Math.min(good, maxValid))); // an older copy of this database may forget it: see `restored`
        const { domain, primaryType, message: m } = td as { domain?: { verifyingContract?: string }; primaryType: string; message: Record<string, unknown> };
        const other = domain?.verifyingContract?.toLowerCase();
        if (/^(?:Transfer|Receive)WithAuthorization$/.test(primaryType) && other && !isToken(td) && !others.has(other) && others.size < 100) (others.add(other), e.log(`⚠ this service signs transfers of the token ${domain!.verifyingContract}, and this watch is for ${token}: theirs are only noticed by a watch of their own`));
        const back = whileShut ? undefined : brake?.take(account.address, typedSpending(td, contracts));
        if (link) await unless(back, () => outside({
          k: "typed", wallet: account.address, contract: String(domain?.verifyingContract ?? "").slice(0, 80), type: String(primaryType).slice(0, 80),
          ...(typeof m?.nonce === "string" ? { nonce: m.nonce.slice(0, 80) } : {}), ...(typeof m?.to === "string" ? { to: m.to.slice(0, 80) } : {}), ...(m?.value === undefined ? {} : { value: String(m.value).slice(0, 80) }), ...(m?.validBefore === undefined ? {} : { until: Number(m.validBefore) }),
        }));
        return unless(back, () => (s.signTypedData as F)(td, ...a));
      };
      const signTransaction: F = async (tx, ...a) => {
        await ask();
        const spending = sentSpending(tx, token, account.address);
        if (spending === "token" && link) return refuse("something asked of the token that can't be read"); // the watcher doesn't take it either
        const back = whileShut ? undefined : brake?.take(account.address, spending);
        return unless(back, async () => {
          const raw = (await (s.signTransaction as F)(tx, ...a)) as `0x${string}`;
          if (link) await outside({ k: "tx", wallet: account.address, raw });
          return raw;
        });
      };
      const signMessage: F = async (...a) => (await ask(), (s.signMessage as F)(...a));
      return {
        ...s, signTypedData: signTypedData as never, signMessage: signMessage as never,
        signTransaction: ledger.sent ? (signTransaction as never) : never("a transaction (this ledger has no `sent`)"),
        sign: never("a signature for a bare hash"), signAuthorization: never("giving the wallet to a contract (EIP-7702)"),
      };
    },
    async open(by, note, how) {
      const a = await link?.beat().catch(() => undefined);
      if (a?.stop) throw new Error("selflatch: still shut: the watcher outside is, so open that one first (order() of selflatch/outside)");
      await e.open(by, note, how);
    },
    proof: (f) => e.watch.prove({ seen: `own:${f.seen}`, what: f.what }),
    start() {
      looks = true;
      e.start();
      if (!link || timer) return;
      const say = () => void (speaking || ((speaking = true), speak().finally(() => (speaking = false))));
      say();
      timer = setInterval(say, BEAT);
    },
    close: () => (clearInterval(timer), (timer = undefined), e.close()),
    status: () => ({ ...e.status(), ...(link ? { outside: { ok: said.ok, ...(said.error ? { error: said.error } : {}) } } : {}) }),
  };
}
