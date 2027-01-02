// The watcher outside: a second Selflatch on another machine, best with another provider and under another account, that has no keys. Your
// service writes down there too what it is about to sign. So it goes on when the service's machine is taken over, wiped or switched off: it
// has its own list, which the service can only add to, its own nodes, its own brakes and its own latch.
//
// What it can't do is take back a key. So give its `recover` something that gets the money out without one: signatures made beforehand that
// take your users' permissions back, or a call to whoever can.
//
// It is one function from Request to Response and one round every minute: see README.md for Node and for Cloudflare.

import { keccak256, parseTransaction, recoverAddress, recoverTransactionAddress, toHex, type Hex, type TransactionSerialized } from "viem";
import { hashAuthorization } from "viem/utils";
import { brakes, OverLimit, sentSpending, typedSpending, written, type Brakes, type Spending } from "./brakes.ts";
import { createEngine, first, type EngineOptions, type Latch } from "./engine.ts";
import type { Stop } from "./latch.ts";
import { numberOn, USED } from "./ledger.ts";
import type { State } from "./state.ts";
import type { Wallet } from "./watch.ts";
import { within } from "./within.ts";
import { AS, AT, checkKey, CLOCK, MAC, MAX_BODY, sameKey, seal, sealed, type Answer, type Note, type Order, type Refused, type Said } from "./wire.ts";

export type OutsideOptions = Omit<EngineOptions, "wallets" | "ledger" | "canary" | "old"> & {
  /** At least 32 random bytes in hex; the service has the same. */
  key: string;
  /** Another one, which the service must not have: whoever has it can stop and open this watcher from anywhere (order() of selflatch/outside). */
  ownerKey?: string;
  ledger: Required<EngineOptions["ledger"]>;
  /** The service tells its wallets by itself, and can't take one back. Name here those that must be watched whatever it says, and where the
      money of each may go (`to`): that is never taken from the service. */
  wallets?: EngineOptions["wallets"];
  brakes?: Brakes;
  /** Where the service may send money while everything is stopped, beyond the brakes (the addresses come with their checksum): your cold wallet, or your users' own. The `to` of the
      wallets named here and the brakes' `free` count already. Whoever has taken the service over says "I'm getting the money out" too, so
      without this its `recover` is held by these brakes like anything else. */
  rescueTo?: (to: string, from: string) => boolean | Promise<boolean>;
  /** The service's `whenUnreachable`. It has to be the same there, or nothing it says is taken: with "refuse" whatever isn't in this list is a
      theft at once, with "sign" the service is heard first. */
  whenUnreachable: "sign" | "refuse";
  /** Seconds without a word from the service until "silent" is told; 300. */
  silence?: number;
  /** With "sign" you have to choose: the service has been silent for `silence` seconds, and money leaves a wallet that it hasn't spoken of. "stop"
      takes that for a theft, which it is when somebody has shut the service down to steal; but if only the line is broken and your service
      goes on paying, everything stops too. "tell" rings and stops nothing, and the thief goes on until you are there. */
  whenSilent?: "stop" | "tell";
};
export type OutsideWatcher = {
  fetch(r: Request): Promise<Response>;
  /** To be called every minute, never twice at a time. Never throws. */
  round(): Promise<void>;
  stopped(): Stop | undefined;
  stop(by: string, why: string): void;
  open(by: string, note?: string, o?: { sameKeys?: boolean }): Promise<void>;
  /** For a machine that is always on: a round every minute by itself, and the instant announcing, if there is a `live`. */
  start(): void;
  close(): void;
  status(): { stop?: Stop; heard: number; blind?: number; wallets: number; waiting: number };
};

const WALLETS = "guard-outside-wallets", OLD = "guard-outside-old", SAID = "guard-outside-said", MAIN = "guard-outside", SLACK = 10; // seconds: what is on its way while something is signed
const MOST_WALLETS = 100_000, REMIND = 86_400, BLIND = 300;

/** At most so much, however much comes. */
const read = async (r: Request): Promise<string | undefined> => {
  const parts: Uint8Array[] = [], reader = r.body?.getReader();
  for (let size = 0; reader; ) {
    const { done, value } = await reader.read();
    if (done) break;
    if ((size += value.length) > MAX_BODY) return void reader.cancel().catch(() => {});
    parts.push(value);
  }
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  parts.reduce((n, p) => (all.set(p, n), n + p.length), 0);
  return new TextDecoder().decode(all);
};

/** The latch in the memory itself, for where there is no file that others look at. */
export const stateLatch = (state: State): Latch => ({
  name: "its memory",
  stopped: () => JSON.parse(state.get(MAIN, "stop") ?? "null") ?? undefined,
  shut: (stop) => void (state.get(MAIN, "stop") ?? state.set(MAIN, "stop", JSON.stringify(stop))),
  open: () => state.delete(MAIN, "stop"),
});

export function createOutside(o: OutsideOptions): OutsideWatcher {
  const { state, ledger } = o, strict = o.whenUnreachable === "refuse", silence = o.silence ?? 300, ms = () => (o.now ? o.now() * 1000 : Date.now()), num = (k: string) => Number(state.get(MAIN, k) ?? 0);
  checkKey(o.key);
  if (!strict && o.whenUnreachable !== "sign") throw new Error('selflatch: whenUnreachable must be "sign" or "refuse", the same as at the service');
  if (!strict && o.whenSilent !== "stop" && o.whenSilent !== "tell") throw new Error('selflatch: with whenUnreachable: "sign" say what happens when money leaves while the service is silent: whenSilent: "stop" or "tell"');
  if (o.ownerKey !== undefined) checkKey(o.ownerKey);
  if (o.ownerKey !== undefined && sameKey(o.ownerKey) === sameKey(o.key)) throw new Error("selflatch: ownerKey must be another one than key: the service has that one");
  const own = async () => (o.wallets ? e.valid(await within(o.wallets, "wallets()"), "wallets()", "own") : []);
  const wallets = async (): Promise<Wallet[]> => {
    const named = await own(), has = new Set(named.map((w) => w.address.toLowerCase()));
    return [...named, ...state.keys(WALLETS).filter((a) => !has.has(a)).map((address) => ({ address, ...(state.get(WALLETS, address) ? { name: state.get(WALLETS, address)! } : {}) }))];
  };
  const old = () => state.keys(OLD).map((address) => ({ address, name: "given up" }));
  const e = createEngine({
    ...o, latch: stateLatch(state), wallets, old, empty: false,
    // Nothing is signed without this list, so it has no gaps even while this watcher is away: only a new one has to get to know things first
    limits: { gap: 14 * 86_400, ...o.limits },
    // Heard after it happened, and told that everything from before then is in the list
    settled: (when) => strict || when <= num("upTo") - SLACK || (o.whenSilent === "stop" && num("upTo") > 0 && e.now() - Math.max(Math.min(num("heard"), num("upTo")), num("awake")) > silence), // one that speaks but never says up to where is as good as silent
  });
  if (!state.get(MAIN, "heard")) state.set(MAIN, "heard", String(e.now()));
  const brake = o.brakes && brakes({ rules: o.brakes, state, now: e.now, say: e.unit, tell: (t) => e.tell({ kind: "brake", ...t }) });
  if (!brake) e.log("⚠ this watcher has no brakes: whoever has taken the service over can write into the list here whatever they like, and nothing is a theft then");
  const contracts = [o.token.address, ...(o.brakes?.also ?? [])], token = o.token.address.toLowerCase();
  const isAddress = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-f]{40}$/i.test(a);

  /** `said`: everything from before then was in the list already. */
  async function take(n: Note, said: number): Promise<Refused | null> {
    if (!isAddress(n?.wallet)) return { what: "a wallet's address is missing" };
    const wallet = n.wallet.toLowerCase();
    /** Getting the money out, and everything is stopped here too. But only to where it belongs: the service's word alone is the thief's as well. */
    const free = async (s: Spending) => !!n.shut && !!e.stopped() && s !== "token" && "to" in s && (!s.value || !!o.brakes?.free?.(written(s.to), written(wallet)) || (await home(s.to, wallet)));
    // Signed while this watcher couldn't be reached: it counts for the hour it was signed in, but never for one that was accounted for
    const at_ = !strict && Number.isFinite(n.at) ? Math.min(e.now(), Math.max(Math.floor(n.at! / 1000), said)) : e.now();
    const count = (s: Spending) => brake?.take(wallet, s, at_ < e.now() - 60 ? at_ : undefined);
    /** What the brakes have counted is taken back if it can't be written down: it comes once more then. */
    const write = (back: (() => void) | undefined, job: () => void) => {
      try {
        job();
      } catch (x) {
        try { back?.(); } catch {}
        throw x;
      }
    };
    try {
      if (state.get(WALLETS, wallet) === undefined && state.get(OLD, wallet) === undefined && known() >= MOST_WALLETS) return { what: "too many wallets" };
      if ((await e.decoys()).some((w) => w.address.toLowerCase() === wallet)) {
        void e.theft({ seen: `decoy:${wallet}:${e.now()}`, what: `the service was asked to sign for the decoy ${wallet}, which it never does` })?.();
        return { what: "this wallet is never used" };
      }
      if (n.k === "tx") {
        const raw = n.raw as TransactionSerialized, read = await (async () => ({ tx: parseTransaction(raw), by: await recoverTransactionAddress({ serializedTransaction: raw as never }) }))().catch(first);
        if (typeof read === "string") return { what: `this transaction can't be read (${read})` };
        const { tx } = read;
        if (read.by.toLowerCase() !== wallet) return { what: `a transaction said to be of ${wallet} isn't signed by it` };
        // A sponsor may carry other people's. Of one of these wallets nobody gives one but who has its key (EIP-7702)
        const given = (tx as { authorizationList?: readonly { address: Hex; chainId: number; nonce: number; r: Hex; s: Hex; yParity?: number }[] }).authorizationList ?? [];
        if (given.length > 20) return { what: "too many wallets are given to contracts at once" };
        for (const g of given) {
          const whose = (await recoverAddress({ hash: hashAuthorization({ contractAddress: g.address, chainId: g.chainId, nonce: g.nonce }), signature: { r: g.r, s: g.s, yParity: g.yParity ?? 0 } }).catch(() => "")).toLowerCase(); // one that is no signature gives nothing
          if (whose === wallet || state.get(WALLETS, whose) !== undefined) return { what: `the wallet ${whose} is given to a contract` };
        }
        const hash = keccak256(raw as Hex);
        const s = sentSpending(tx, token, wallet), pass = await free(s);
        if (s === "token") return { what: "the token is asked for something that can't be read", brake: "calls" };
        if (!ledger.knowsTx(wallet, hash)) write(pass ? undefined : count(s), () => ledger.sent(wallet, hash, numberOn(o.client.chain?.id, tx)));
      } else if (n.k === "typed") {
        const at = n.contract?.toLowerCase(), auth = at === token && /^(?:Transfer|Receive)WithAuthorization$/.test(n.type);
        if (at === token && !auth && n.type !== "CancelAuthorization") return { what: "the token is asked for something that can't be read" };
        if (auth && (!isAddress(n.to) || !/^\d{1,78}$/.test(String(n.value)) || !/^0x[0-9a-f]{64}$/i.test(n.nonce ?? ""))) return { what: "an authorization without an address, an amount or a number" };
        const s = typedSpending({ domain: { verifyingContract: n.contract }, primaryType: n.type, message: { to: n.to, value: n.value } }, contracts), pass = await free(s);
        const known = auth && ledger.knows(wallet, n.nonce!); // nothing may be waited for from here to where it is written down
        if (known && typeof known === "object" && known.to.toLowerCase() === n.to!.toLowerCase() && (known.value === BigInt(n.value!) || known.or?.includes(BigInt(n.value!)))) return null; // said again: the answer was lost
        const again = auth ? undefined : keccak256(toHex(JSON.stringify([n.id, wallet, at, n.type, n.to, n.value]))); // the same for what this list doesn't hold
        if (again && state.get(SAID, again)) return null;
        if (known && typeof known === "object" && known.to.toLowerCase() !== n.to!.toLowerCase()) return { what: USED };
        write(pass ? undefined : count(s), () => {
          if (again && n.id) state.set(SAID, again, String(e.now()));
          if (auth) ledger.signed(wallet, n.nonce!, { to: n.to!, value: BigInt(n.value!), ...(Number.isFinite(n.until) ? { until: n.until! } : {}) });
        });
      } else return { what: "this can't be read" };
      if (state.get(WALLETS, wallet) === undefined) know(wallet);
      return null;
    } catch (x) {
      return x instanceof OverLimit ? { what: x.message.replace(/^selflatch: |; nothing was signed$/g, ""), brake: x.brake, ...(x.again ? { again: x.again } : {}) } : (e.log(`couldn't write down what the service said (${first(x)})`), { what: first(x), later: true });
    }
  }
  const home = async (to: string, from: string) => {
    const same = (a: string) => a.toLowerCase() === to.toLowerCase();
    return (await own()).some((w) => w.address.toLowerCase() === from && w.to?.some(same)) || !!(o.rescueTo && (await within(() => o.rescueTo!(written(to), written(from)), "rescueTo()")));
  };
  let count: number | undefined;
  const known = () => (count ??= state.keys(WALLETS).length + state.keys(OLD).length);
  const know = (address: string, name = "") => {
    if (state.get(OLD, address) !== undefined) return; // only its owner can take that back
    if (state.get(WALLETS, address) === undefined) {
      if (known() >= MOST_WALLETS) throw new Error("too many wallets");
      count = known() + 1;
    }
    state.set(WALLETS, address, name.slice(0, 80));
  };

  async function hear(said: Said, sealedAt: number): Promise<Answer> {
    if (said.at !== sealedAt || !Number.isFinite(said.upTo)) throw new Error("its times make no sense");
    if (said.strict !== strict) throw new Error(`whenUnreachable is "${said.strict ? "refuse" : "sign"}" at the service and "${o.whenUnreachable}" at the watcher`);
    const now = e.now(), latest = said.at > num("at"), before = num("upTo"), ahead = Math.max(0, said.at - ms()); // ms its clock is ahead, at least
    if (latest && num("at") && Number(said.prev) > num("at")) e.tell({ kind: "older", since: Math.floor(Number(said.prev) / 1000) });
    for (const w of said.wallets ?? []) if (isAddress(w.address)) know(w.address.toLowerCase(), String(w.name ?? ""));
    // A stop there is one here too, and then has to be opened here as well
    if (latest && said.stop && !said.yours && String(said.stop.at) !== state.get(MAIN, "mirrored")) {
      state.set(MAIN, "mirrored", String(said.stop.at));
      if (!e.stopped() || (said.stop.by === "selflatch" && !state.get("guard", "latched"))) await mirror({ at: Number(said.stop.at) || now, by: String(said.stop.by).slice(0, 80), why: String(said.stop.why).slice(0, 500) });
    }
    const refused: (Refused | null)[] = [];
    for (const n of said.notes ?? []) refused.push(await take(n, before));
    if (latest) {
      // What couldn't be written down comes once more: until then the list has a gap there
      const upTo = (said.notes ?? []).reduce((a, n, i) => (refused[i]?.later && Number.isFinite(n.at) ? Math.min(a, n.at!) : a), said.upTo);
      state.set(MAIN, "at", String(said.at));
      state.set(MAIN, "upTo", String(Math.max(num("upTo"), Math.min(Math.floor((upTo - ahead) / 1000), now))));
      state.set(MAIN, "behind", String(Math.max(0, Math.floor((said.at - upTo) / 1000)))); // by its own clock alone
    }
    if (latest) { // not by an old message sent once more
      state.set(MAIN, "heard", String(now));
      if (state.get(MAIN, "silent") && num("behind") <= silence) (state.delete(MAIN, "silent"), e.tell({ kind: "speaks-again" }));
    }
    if (latest && said.version) e.version(String(said.version).slice(0, 200));
    const stop = e.stopped(), blind = e.blindFor();
    return { refused, known: known(), ...(stop ? { stop } : {}), ...(blind > BLIND ? { blind: now - blind } : {}) };
  }
  /** What the service found itself. Only somebody with its key could say it, and it gets nothing but a stop. */
  const mirror = async (stop: Stop) => {
    if (stop.by !== "selflatch") return e.stop(`${stop.by}, at the service`, stop.why);
    void e.theft({ seen: `service:${stop.at}`, what: `the service itself has found a theft: ${stop.why}` })?.();
  };

  const answer = async (status: number, mac: string, body: unknown, key = o.key) => {
    const text = JSON.stringify(body);
    return new Response(text, { status, headers: { "content-type": "application/json", [MAC]: await seal(key, "answer", mac, text) } });
  };
  const status = () => ({ heard: num("heard"), wallets: state.keys(WALLETS).length, waiting: state.keys("guard-waiting").length, ...(e.stopped() ? { stop: e.stopped()! } : {}), ...(e.blindFor() > BLIND ? { blind: e.now() - e.blindFor() } : {}) });
  async function obey(x: Order) {
    const by = `${String((x as { by?: string }).by ?? "").slice(0, 80) || "the owner"}`;
    if (x.do === "stop") e.stop(by, String(x.why ?? "").slice(0, 500));
    else if (x.do === "open") await open(by, String(x.note ?? "").slice(0, 500), { sameKeys: x.sameKeys === true });
    else if (x.do === "retire") {
      for (const a of (x.wallets === "robbed" ? state.keys("guard-robbed") : x.wallets).map((w) => String(w).toLowerCase())) {
        if (!isAddress(a)) throw new Error(`${(a as string).slice(0, 50)} is no wallet's address`);
        if (state.get(WALLETS, a) === undefined && state.get(OLD, a) === undefined) count = known() + 1;
        state.set(OLD, a, String(e.now()));
        state.delete(WALLETS, a);
      }
    } else if (x.do !== "status") throw new Error("do what?");
    return status();
  }
  const open = async (by: string, note?: string, how?: { sameKeys?: boolean }) => e.open(by, note, how);

  let timer: ReturnType<typeof setInterval> | undefined;
  /** This watcher is up. It was away itself until now: then whether the service is silent is only seen from here on. Its next word comes within
      half a minute. Nothing of this may keep the search from being done. */
  const here = () => {
    try {
      const now = e.now(), was = num("round"), away = now - was > Math.max(180, silence), set = (k: string, v: number) => state.set(MAIN, k, String(v));
      for (const k of ["heard", "upTo"]) if (num(k) > now + 60) set(k, now); // written while the clock here was wrong
      if (away || was > now + 60) set("awake", now);
      set("round", now);
      const often = away && was ? num("late") + 1 : 0;
      if (often || num("late")) set("late", often);
      if (often >= 3 && o.whenSilent === "stop") e.setup("rounds", `round() is called only every ${Math.round((now - was) / 60)} minutes, and it takes one every minute: this watcher can't tell whether your service is silent or it was away itself, so whenSilent: "stop" never stops anything`);
      else if (!often) e.setup("rounds");
    } catch (x) {
      e.log(`couldn't write that this watcher is up (${first(x)})`);
    }
  };
  const round = async () => {
    here();
    try {
      await e.round();
      for (const k of state.keys(SAID)) if (e.now() - Number(state.get(SAID, k)) > 86_400) state.delete(SAID, k);
      // One that speaks but never says what it signed since is silent too: later it could date whatever it likes back to then
      const since = num("heard") - num("behind");
      if (e.now() - since > silence && e.now() - num("silent") >= REMIND) (state.set(MAIN, "silent", String(e.now())), e.tell({ kind: "silent", since }));
    } catch (x) {
      e.log(`a round failed (${first(x)})`);
    }
    try {
      state.set(MAIN, "round", String(e.now())); // one may take long: that isn't being away
    } catch {}
  };
  return {
    async fetch(r) {
      if (r.method !== "POST") return new Response("", { status: 405 });
      const at = r.headers.get(AT) ?? "", mac = r.headers.get(MAC) ?? "", who = r.headers.get(AS), key = who === "service" ? o.key : who === "owner" ? o.ownerKey : undefined;
      if (!key || !/^\d{13}$/.test(at) || Math.abs(ms() - Number(at)) > CLOCK || Number(r.headers.get("content-length") ?? 0) > MAX_BODY) return new Response("", { status: 401 });
      const text = await read(r);
      if (text === undefined || !(await sealed(key, who!, at, text, mac))) return new Response("", { status: 401 });
      try {
        const body = JSON.parse(text);
        if (who === "service") return await answer(200, mac, await hear(body as Said, Number(at)));
        if (Number(at) <= num("ordered")) throw new Error("an order is good only once"); // one that was overheard can't be given again
        state.set(MAIN, "ordered", at);
        return await answer(200, mac, await obey(body as Order), key);
      } catch (x) {
        e.log(`couldn't take what the ${who} said (${first(x)})`);
        return answer(500, mac, { error: String((x as Error)?.message ?? x).slice(0, 600) }, key);
      }
    },
    round, open, status, stopped: e.stopped, stop: e.stop,
    start() {
      if (timer) return;
      here(); // before the first look
      e.start();
      timer = setInterval(() => void round(), 60_000);
    },
    close: () => (clearInterval(timer), (timer = undefined), e.close()),
  };
}
export { order, type Order, type Note, type Answer } from "./wire.ts";
