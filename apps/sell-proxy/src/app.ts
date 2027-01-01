// The sell proxy's request handling: https://<seller>.<our domain>/<endpoint> → payment → the seller's own API → settlement.
//
//   name → seller → one of up to five fixed endpoints (exact path, GET or POST as the seller chose, declared inputs only)
//   no payment            402 with the price
//   payment               /verify → the seller's API is called with the seller's key → its JSON is held back → /settle → delivered
//   anything goes wrong   the check isn't cashed, the answer says so, and what the seller's API sent stays here
//
// Money rule: /settle is only ever asked for after the seller's API has answered with usable JSON that isn't empty or only an error. The order itself is the
// payment middleware's (packages/server, "authorization" flow); this file decides what counts as usable and who may ask.
// Once a /settle may have sent something, "nothing was charged" is never said again: a success is delivered with its receipt
// whatever happened on the way, and an outcome that stays unknown is called that, with the transaction hash when there is one.
// That holds over a restart too: what is being settled is written down first (store.ts, `owed`), and the same payment sent again for
// the same request gets the answer it has paid for, without a second payment. A buyer who hangs up before the money is asked for pays nothing;
// one whose connection breaks while the answer is on its way can ask for it once more with the same payment.
//
// The request that arrives is never passed on. A new, clean one is built from what was recognized, so nothing in a buyer's
// headers, path or body can reach the middleware or the seller. Answers are rebuilt the same way in the other direction.

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { Hono } from "hono";
import { parseUnits } from "viem";
import { RateLimiter } from "@allotrxyz/facilitator-app/limits";
import { FacilitatorHttpError, paymentMiddleware, type FacilitatorClient, type SettleRetry } from "@allotrxyz/server";
import { ERR, HEADERS, NETWORK, USDC, capMap, decodeHeader, encodeHeader, limitKey, normalizeHost, type PaymentPayload, type SettleResponse } from "@allotrxyz/shared";
import type { FeedApi, SellConfig } from "./config.ts";
import { MAX_ANSWER_BYTES, MAX_PARAM_VALUE, routeConfig, type SellRoute } from "./listing.ts";
import { MAX_BODY_BYTES, inputsOf, methodOf, readBody, valueOf } from "./inputs.ts";
import { CALLER_HEADER, NOT_CHARGED_HEADER } from "./caller.ts";
import type { SellPlan } from "./plan.ts";
import { containsSecret } from "./leak.ts";
import type { AnswerRule } from "./rules.ts";
import { wordIn } from "./scan.ts";
import type { Owed, ProxyStore } from "./store.ts";
import { LOOP_HEADER, callUpstream, type UpstreamFetch } from "./upstream.ts";

const MAX_QUERY = 4_096; // characters of the whole query string
// A payment has to stay valid while the seller's API works (up to 12 s) and the settlement is sent. A check that expires
// sooner would let a buyer have the work done and never be charged.
const MIN_VALIDITY_SECONDS = 30;
const LAST_WORDS_MS = 3_000; // of a stop: for the calls that couldn't be finished
// The facilitator turned /settle away for being asked too often: the work is done, so it is worth one more try. A longer wait is
// longer than buyers wait for an answer, and one who has left would pay for nothing.
const LONGEST_WAIT_SECONDS = 30;
const LEFT_TO_SETTLE_SECONDS = 10; // of the check's validity, after that wait
const ASKS_WORTH_A_LINE = 600; // requests a minute for one seller without a payment
const WALLET_BUSY = "too many requests from this wallet at once; nothing was charged";
const IN_USE = "this payment is already being used by another request";

// A payment can take long to settle: such calls keep nobody else's place. One seller never gets all of anything, so that a busy shop
// doesn't close the others.
const SHARE = 2 / 3;
const LEAST_EXPECTED_BYTES = 50_000;
const UNPROVEN_OPEN = 5;
// "Nothing found" isn't charged and can still be worth knowing (is this name on a list?). Whoever buys gets plenty of them, because many
// honest searches find nothing; whoever never buys gets `freePerDay` a day.
const FREE_PER_SALE = 10;
const SETTLING_ALWAYS = 20;
// An input that keeps the seller's API busy and is never charged takes a place from those who buy. As many of them as a wallet bought
// today are its own business; of the rest it gets `slowPerHour`, which is enough to ask again while an API has a bad hour.
const SLOW_MS = 5_000;
// Answers nobody pays for cost the seller something too, and a new wallet is free to make. So all wallets that never bought at a shop share what it
// gives away: `freeToNew` at once and as many an hour. Our own accounts' agents have a share of their own, which nobody outside can use up. Whoever has bought there isn't touched, and a new wallet that buys makes room again.
const LATE_TRIES = 1; // how often a buyer whose connection broke gets a paid answer once more: the seller's API works for it again
const LONGEST_VALIDITY = 7 * 86_400 + 3600; // of a payment: Circle Gateway's are good for a week

export type SellLimits = {
  openPerPayer?: number; // requests of one paying wallet at the same time (2)
  unpaidPerPayer?: number; // answers a minute that a wallet didn't pay for in the end (10)
  freePerDay?: number; // answers a day that the seller's API worked for and a wallet didn't pay for (empty, an error, unusable, or the money wasn't there), on top of FREE_PER_SALE for each one it paid for (50)
  freePerBuyer?: number; // the same for all wallets of one IP, or account of ours, that never bought there: nobody uses up `freeToNew` alone (30)
  freeToNew?: number; // unpaid answers an API gives, at once and then an hour, to all wallets together that never bought there; our own accounts' and everyone else's are counted apart (100)
  slowPerHour?: number; // answers an hour that a wallet waited long for at one API and didn't pay for, on top of one for each it paid for today (10)
  openPerSeller?: number; // until the seller's API has answered (20)
  open?: number; // the same over all sellers (100)
  settling?: number; // calls whose answer is here and that wait for their payment only, over all sellers (600); one seller gets at most SHARE of what the others leave
  heldBytes?: number; // answers held in memory, over all sellers, until the buyer has them; an open call counts what its endpoint usually answers (1 MB before its first answer) until its answer is here (32 MB)
  // Per buyer: an IP (an IPv6 network counts as one), or an account when our own panel service asks. There is no such limit per
  // seller: it would let anyone close a shop by asking for its prices.
  asksPerIp?: number; // requests without a payment, a minute, per buyer (120)
  badPerIp?: number; // payments that don't verify, a minute, per buyer (30)
};

export type LiveApi = Extract<FeedApi, { state: "live" }>;
export type SellAppDeps = {
  base: string; // "https://sell.example": sellers are one label in front of the host
  config: SellConfig;
  open: { secret(api: LiveApi, route: SellRoute & { secret: string }): string; facilitatorKey(api: LiveApi): string }; // unsealing
  facilitatorFor: (key: string) => FacilitatorClient;
  upstream: UpstreamFetch;
  store: Pick<ProxyStore, "sold" | "unpaid" | "month" | "owe" | "owed" | "owedSold" | "owedReported" | "settledUp">;
  plan: SellPlan;
  log: (m: string) => void;
  now?: () => number; // seconds
  limits?: SellLimits;
  gateway?: boolean; // prices below 0.01 USDC can also be paid through Circle Gateway (the facilitator must take it)
  settleRetry?: SettleRetry;
  caller?: (header: string | null, host: string) => string | undefined; // the account our own panel service asks for (caller.ts)
  problem?: (api: LiveApi, why: string) => void; // the seller sees the last one in the panel
  flagged?: (api: LiveApi, path: string, word: string) => void; // a sold answer mentions something that can't be sold here (scan.ts)
  rules?: (api: LiveApi, route: SellRoute) => readonly AnswerRule[]; // what counts today of the seller's rules for its answers (trial.ts); without it all of them
  sold?: (api: LiveApi, route: SellRoute, query: [string, string][], answer: Uint8Array) => void; // after a paid answer
  stopped?: () => boolean; // the stop switch (shared/guard.ts): no new sale; what is being paid for is delivered
  reportTo?: string; // where a buyer can report a seller: an email address
};

type Call = {
  buyer: string;
  route: SellRoute & { secret: string };
  query: [string, string][];
  own?: string; // for POST: what the buyer chose (inputs.ts)
  body?: string; // for POST: what the seller's API gets (inputs.ts); `query` is then only what rules compare the answer with
  verified: boolean;
  busy?: { wait: number; error: string }; // turned away for a moment: too much of this wallet, or the facilitator has too much to do. Nothing was sent
  refused: boolean; // the facilitator failed or refused the seller before anything was sent
  answer?: Uint8Array; // the usable answer, kept here until the payment is settled
  sent: boolean; // a /settle may have sent the transaction
  unknown: boolean; // …and nobody has said yet how it ended
  lost: boolean; // an answer of /settle never arrived
  hash?: string; // the transaction, when the facilitator named it
  receipt?: SettleResponse; // settled
  held: number; // bytes counted for this call
  seller: string;
  settling: boolean; // only waits for its payment
  worked: boolean; // the seller's API was asked
  gone: boolean; // the buyer hung up
  left: boolean; // …before the money was asked for, so it never was
  payer?: string;
  check?: string;
  owed?: Owed; // an earlier process asked for the settlement of this very payment, and the buyer never got the answer
  holdsPayer: boolean;
  slow: boolean; // the seller's API took long
};
class KeyShown extends Error {}
type Shop = { app: Hono; routes: Map<string, SellRoute & { secret: string }> };

const BROKEN: Record<AnswerRule["kind"], string> = { has: "a value is missing", range: "an impossible value", fresh: "too old", echo: "about something else" };

// What /settle answers when it has turned the request away at the door: this attempt sent nothing
const TURNED_AWAY = /→ HTTP (?:400|401|402|403|404|413|429)\b/;

const SAFE_HEADERS: Record<string, string> = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'; sandbox",
  "referrer-policy": "no-referrer",
};

/** SELL_HOLD_MB when nobody set it. "1 GB" machines report a little less than 1024 MB, 512 MB ones far less. */
export const defaultHoldMb = (machineMb: number) => (machineMb < 900 ? 8 : 32);

/**
 * A request the panel service passed on from its own port (same machine only, SELL_TRUST_PROXY=internal): the seller's name is in
 * x-allotr-host, because the connection itself was made to 127.0.0.1.
 */
export function forwarded(req: Request): Request {
  const host = req.headers.get("x-allotr-host");
  if (!host || !/^[a-z0-9.-]{1,253}$/.test(host)) return req;
  const url = new URL(req.url);
  return new Request(`http://${host}${url.pathname}${url.search}`, { method: req.method, headers: req.headers, ...(req.body ? { body: req.body, duplex: "half" } : {}) } as RequestInit);
}

/** The body, or nothing when it is larger than `max`: what is declared doesn't count, and nothing more is read. */
async function readLimited(req: Request, max: number): Promise<Uint8Array | undefined> {
  if (!req.body) return new Uint8Array(0);
  const pieces: Uint8Array[] = [];
  let size = 0;
  const reader = req.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(pieces);
    if ((size += value.byteLength) > max) return void reader.cancel().catch(() => {});
    pieces.push(value);
  }
}

export function createSellApp(d: SellAppDeps) {
  const now = d.now ?? (() => Math.floor(Date.now() / 1000));
  const rulesOf = d.rules ?? ((_: LiveApi, route: SellRoute) => route.rules ?? []);
  const ms = () => now() * 1000;
  const base = new URL(d.base);
  const suffix = `.${normalizeHost(base.hostname)}`;
  const secure = base.protocol === "https:";
  const max = { openPerPayer: 2, unpaidPerPayer: 10, freePerDay: 50, freePerBuyer: 30, freeToNew: 100, slowPerHour: 10, openPerSeller: 20, open: 100, settling: 600, heldBytes: 32_000_000, asksPerIp: 120, badPerIp: 30, ...d.limits };
  const asks = new RateLimiter(max.asksPerIp, 60_000, ms);
  const sellerAsks = new RateLimiter(ASKS_WORTH_A_LINE, 60_000, ms); // only for the log
  const said = new RateLimiter(1, 3600_000, ms);
  // Counted after the fact, so `blocked` has to say yes as soon as the last allowed one has happened
  const bad = new RateLimiter(max.badPerIp - 1, 60_000, ms);
  const unpaid = new RateLimiter(max.unpaidPerPayer - 1, 60_000, ms);
  const slowOnes = new RateLimiter(max.slowPerHour - 1, 3600_000, ms);
  const answersOf = new Map<string, { day: number; free: number; slow: number; paid: number }>(); // by API and wallet, today (UTC)
  const today = (api: LiveApi, payer: string) => {
    const id = `${api.id} ${payer}`, day = Math.floor(now() / 86_400);
    const known = answersOf.get(id);
    const a = known?.day === day ? known : { day, free: 0, slow: 0, paid: 0 };
    answersOf.delete(id); // the latest last: the map drops its oldest entries
    answersOf.set(id, a);
    capMap(answersOf, 50_000);
    return a;
  };
  const boughtAt = new Map<string, true>(); // API and wallet, since this process started
  const given = new Map<string, { level: number; at: number }>(); // what an API has given to wallets that never bought there; it runs off over the hour
  const giftsOf = (api: LiveApi, call: Call) => {
    const id = `${api.id} ${call.buyer.startsWith("account:") ? "ours" : "others"}`;
    const g = given.get(id) ?? { level: 0, at: now() };
    g.level = Math.max(0, g.level - ((now() - g.at) * max.freeToNew) / 3600);
    g.at = now();
    given.delete(id);
    given.set(id, g);
    capMap(given, 10_000);
    return g;
  };
  const lateFor = new Map<string, number>(); // paid answers that broke off on their way, by payment
  const openBy = new Map<string, number>(); // "payer:0x…" and "seller:<id>"
  const checks = new Set<string>(); // payments being worked on, over all sellers and list versions
  const calls = new AsyncLocalStorage<Call>();
  const shops = new WeakMap<LiveApi, Shop | null>();
  let open = 0;
  let sending = 0; // finished calls whose answer is still on its way to the buyer
  let held = 0;
  let settling = 0;
  const heldBy = new Map<string, number>(); // by seller
  let draining = false;
  // The stop has no more time: every open call ends now, with what is known about its payment
  let timeUp = false;
  let endAll: () => void = () => {};
  const ending = new Promise<never>((_, no) => (endAll = () => ((timeUp = true), no(new Error("the service is stopping")))));
  ending.catch(() => {});
  const retry: SettleRetry = {
    ...d.settleRetry,
    get maxMs() {
      return timeUp ? 0 : (d.settleRetry?.maxMs ?? 45_000);
    },
    clock: () => (timeUp ? Number.MAX_SAFE_INTEGER / 2 : (d.settleRetry?.clock ?? Date.now)()),
  };

  const reply = (status: number, body: unknown, extra: Record<string, string> = {}) =>
    new Response(typeof body === "string" || body instanceof Uint8Array ? (body as BodyInit) : JSON.stringify(body), { status, headers: { ...SAFE_HEADERS, ...(secure ? { "strict-transport-security": "max-age=31536000" } : {}), ...extra } });
  const refuse = (status: number, error: string, extra?: Record<string, string>) => reply(status, { error }, extra);
  const take = (key: string, limit: number): boolean => {
    const n = openBy.get(key) ?? 0;
    if (n >= limit) return false;
    openBy.set(key, n + 1);
    return true;
  };
  const release = (key: string) => {
    const n = (openBy.get(key) ?? 1) - 1;
    if (n > 0) openBy.set(key, n);
    else openBy.delete(key);
  };
  const count = (seller: string, bytes: number) => {
    held += bytes;
    const n = (heldBy.get(seller) ?? 0) + bytes;
    if (n > 0) heldBy.set(seller, n);
    else heldBy.delete(seller);
  };
  const hold = (call: Call, bytes: number) => {
    count(call.seller, bytes - call.held);
    call.held = bytes;
  };
  const roomToHold = (seller: string, bytes: number) => {
    const mine = heldBy.get(seller) ?? 0;
    return held + bytes <= max.heldBytes && mine + bytes <= Math.max(2 * MAX_ANSWER_BYTES, (max.heldBytes - (held - mine)) * SHARE);
  };
  // What to set aside for an answer that isn't here yet. The largest possible one for each call would let a few slow APIs with
  // small answers take all the memory there is, on paper, and nobody else could sell; so what the endpoint answered before counts.
  // Kept by address, not by list entry: the whole list is new whenever any seller changes something.
  const sizes = new Map<string, number>();
  const endpoint = (api: LiveApi, route: SellRoute) => `${api.id} ${api.host}${route.upstreamPath}`;
  const expected = (api: LiveApi, route: SellRoute) => Math.min(MAX_ANSWER_BYTES, Math.max(LEAST_EXPECTED_BYTES, 2 * (sizes.get(endpoint(api, route)) ?? MAX_ANSWER_BYTES)));
  const learn = (api: LiveApi, route: SellRoute, bytes: number) => {
    const id = endpoint(api, route), usual = Math.max(bytes, 0.95 * (sizes.get(id) ?? 0));
    sizes.delete(id);
    sizes.set(id, usual);
    capMap(sizes, 10_000);
  };
  // Answers can still turn out larger than expected: with the largest ones everywhere this is the most there can be in memory for a moment.
  const mostOpen = Math.min(max.open, Math.floor((max.heldBytes / MAX_ANSWER_BYTES) * 4));
  /** One seller's part of the calls that wait for an API: never all that the others leave, and few for an endpoint that hasn't answered yet. */
  const openFor = (api: LiveApi, route: SellRoute) => Math.min(max.openPerSeller, sizes.has(endpoint(api, route)) ? Infinity : UNPROVEN_OPEN, Math.max(2, (mostOpen - (open - (openBy.get(`seller:${api.id}`) ?? 0))) * SHARE));
  /** The seller's API has answered: from here on the call takes a place among those that wait for their payment. */
  const settles = (call: Call): boolean => {
    const mine = openBy.get(`settling:${call.seller}`) ?? 0;
    if (settling >= max.settling || !take(`settling:${call.seller}`, Math.max(SETTLING_ALWAYS, (max.settling - (settling - mine)) * SHARE))) return false;
    settling++;
    open--;
    release(`seller:${call.seller}`);
    return (call.settling = true);
  };
  const sleep = d.settleRetry?.sleep ?? ((t: number) => new Promise<void>((r) => setTimeout(r, t)));
  /** The seconds to wait when the facilitator said "too many requests", otherwise 0. */
  const busyFor = (e: unknown) => (e instanceof FacilitatorHttpError && e.status === 429 ? Math.max(1, e.retryAfter ?? 5) : 0);
  const addressOf = (api: LiveApi) => `${base.protocol}//${api.slug}.${base.host}`;

  function shopOf(api: LiveApi): Shop | null {
    const known = shops.get(api);
    if (known !== undefined) return known;
    let shop: Shop | null = null;
    try {
      shop = openShop(api);
    } catch (e) {
      d.log(`!!! ${api.slug}: can't be sold (${(e as Error).message.slice(0, 160)})`);
      d.problem?.(api, e instanceof KeyShown ? "key_in_listing" : "setup");
    }
    shops.set(api, shop);
    return shop;
  }

  /** What this call asks for, as it is written down with its payment. */
  const askedFor = (call: Call) => createHash("sha256").update(JSON.stringify([call.seller, call.route.path, call.query, ...(call.own !== undefined ? [call.own] : [])])).digest("hex");
  /** Has this payment been sent to be settled by an earlier request, or is one working on it? Then "nothing was charged" isn't ours to say. */
  const mayBeOut = (payment: string): boolean => {
    try {
      const auth = (decodeHeader<PaymentPayload>(payment).payload as { authorization: { from: string; nonce: string } }).authorization;
      const check = `${auth.from}:${auth.nonce}`.toLowerCase();
      return checks.has(check) || !!d.store.owed(check);
    } catch {
      return false; // not a payment at all
    }
  };
  /** The list of owed answers must never stand in the way of a sale. */
  const note = (api: LiveApi, write: () => void) => {
    try {
      write();
    } catch (e) {
      d.log(`!!! ${api.slug}: the list of owed answers couldn't be written (${(e as Error).message.slice(0, 120)})`);
    }
  };

  /** The facilitator with this file's own bookkeeping around it. */
  function watched(api: LiveApi, inner: FacilitatorClient): FacilitatorClient {
    return {
      async verify(req) {
        const call = calls.getStore()!;
        const auth = (req.paymentPayload.payload as { authorization: { from: string; nonce: string; validBefore: string } }).authorization;
        const check = `${auth.from}:${auth.nonce}`.toLowerCase();
        const before = d.store.owed(check);
        if (before?.asked === askedFor(call)) call.owed = before;
        if (!call.owed && Number(auth.validBefore) < now() + MIN_VALIDITY_SECONDS) return { isValid: false, invalidReason: ERR.validBefore };
        const from = auth.from.toLowerCase();
        const turnAway = (wait: number, error: string) => ((call.busy = { wait, error }), { isValid: false, invalidReason: "busy" });
        // Whoever has had their free tries doesn't get to use up the seller's allowance at the facilitator with more of them.
        // Before the signature is checked a wallet is only a name somebody wrote down: it can be turned away, never counted.
        const stopped = unpaid.blocked(from);
        if (stopped) return turnAway(stopped, WALLET_BUSY);
        const asking = `asking:${call.buyer}:${from}`;
        if (!take(asking, max.openPerPayer)) return turnAway(5, WALLET_BUSY);
        try {
          if (checks.has(check)) return { isValid: false, invalidReason: IN_USE };
          checks.add(check);
          call.check = check;
          let answer = await Promise.race([inner.verify(req), ending]);
          // Used up, or the money is gone from the wallet: for a payment that is on the list, that is what having paid looks like. The
          // facilitator says either only after it has checked the signature, and /settle has the last word about it.
          if (!answer.isValid && call.owed && (answer.invalidReason === ERR.nonceUsed || answer.invalidReason === ERR.insufficientFunds)) answer = { isValid: true, payer: auth.from };
          if (answer.isValid) {
            call.payer = from;
            call.verified = true;
            if (call.owed) call.sent = call.lost = true;
          }
          return answer;
        } catch (e) {
          const wait = busyFor(e);
          if (wait) return turnAway(wait, "this API is busy, try again in a moment; nothing was charged");
          call.refused = true;
          throw e;
        } finally {
          release(asking);
        }
      },
      async settle(req) {
        const call = calls.getStore()!;
        if (!call.verified || !call.answer) throw new Error("settlement asked for without a result to deliver"); // can't happen
        const unknown = (hash?: string): SettleResponse => {
          call.sent = call.unknown = true;
          if (hash) call.hash = hash;
          return { success: false, errorReason: call.hash ? ERR.settlementPending : ERR.settlementInProgress, transaction: call.hash ?? "", network: NETWORK, ...(call.payer ? { payer: call.payer } : {}) };
        };
        if (timeUp && !call.sent) {
          call.refused = true;
          throw new Error("the service is stopping");
        }
        const hungUp = () => {
          if (!call.gone || call.sent) return;
          call.left = true;
          throw new Error("the buyer has hung up");
        };
        hungUp();
        if (!call.sent) note(api, () => d.store.owe({ payment: call.check!, api: `${api.slug}${call.route.path}`, asked: askedFor(call), at: now(), until: Math.min(now() + LONGEST_VALIDITY, Number((req.paymentPayload.payload as { authorization: { validBefore: string } }).authorization.validBefore)) }));
        let answer: SettleResponse;
        let waiting = false; // turned away once and not asked again yet: nothing is out
        try {
          answer = await Promise.race([inner.settle(req).catch((e: unknown) => {
            const wait = busyFor(e);
            const left = Number((req.paymentPayload.payload as { authorization: { validBefore: string } }).authorization.validBefore) - now();
            if (!wait || wait > LONGEST_WAIT_SECONDS || left < wait + LEFT_TO_SETTLE_SECONDS || call.sent) throw e;
            waiting = true;
            return sleep(wait * 1000).then(() => {
              if (timeUp) throw e;
              hungUp();
              waiting = false;
              return inner.settle(req);
            });
          }), ending]);
        } catch (e) {
          const why = (e as Error).message;
          if (call.left) throw e; // nothing was sent
          if (waiting || TURNED_AWAY.test(why)) {
            // The seller's own key was turned away (stopped a moment ago, no fee credit). The first time that means nothing was
            // sent. Later it says nothing about what an earlier attempt sent.
            if (!call.sent) {
              const wait = busyFor(e);
              if (wait) call.busy = { wait, error: "this API is busy, try again in a moment; nothing was charged" };
              else call.refused = true;
              throw e;
            }
          } else call.lost = true; // no answer, or a broken one: the transaction may be out
          if (!timeUp) d.log(`${api.slug}: /settle gave no answer for a payment that may have been sent (${why.slice(0, 120)}); asking again`);
          return unknown();
        }
        // Only one request ever gets the "success" of a payment. When that answer was the one that got lost, "already settled" is ours.
        if (!answer.success && answer.errorReason === ERR.duplicateSettlement && call.lost && answer.transaction)
          answer = { success: true, transaction: answer.transaction, network: answer.network, ...(answer.payer ? { payer: answer.payer } : {}) };
        if (answer.success && !call.receipt) {
          call.receipt = answer;
          call.unknown = false;
          if (call.payer) {
            const id = `${api.id} ${call.payer}`;
            today(api, call.payer).paid++;
            today(api, call.buyer).paid++;
            if (!boughtAt.has(id)) giftsOf(api, call).level -= FREE_PER_SALE;
            boughtAt.delete(id);
            boughtAt.set(id, true);
            capMap(boughtAt, 50_000);
          }
          try {
            if (!call.owed?.sold) d.store.sold(api.account, api.id, now(), parseUnits(call.route.price, USDC.decimals));
            d.store.owedSold(call.check!, answer.transaction);
          } catch (e) {
            d.log(`!!! ${api.slug}: a sale wasn't counted (${(e as Error).message.slice(0, 120)}), tx ${answer.transaction}`);
          }
        } else if (answer.errorReason === ERR.settlementPending || answer.errorReason === ERR.settlementInProgress) return unknown(answer.transaction);
        else call.unknown = false; // it failed, and the facilitator knows it
        return answer;
      },
    };
  }

  function openShop(api: LiveApi): Shop {
    const facilitator = watched(api, d.facilitatorFor(d.open.facilitatorKey(api)));
    const secrets = new Map(api.routes.map((r) => [r.path, d.open.secret(api, r)]));
    // The panel checks this when the key is typed in; a listing changed later with the stored key can only be checked here
    const shown = new TextEncoder().encode(JSON.stringify([api.name, api.description, api.routes.map((r) => [r.path, r.upstreamPath, r.description, r.params])]));
    if ([...secrets.values()].some((s) => containsSecret(shown, s))) throw new KeyShown("the seller's key is in the listing's texts");
    const app = new Hono();
    app.use(paymentMiddleware(facilitator, Object.fromEntries(api.routes.map((r) => [`${methodOf(r)} ${r.path}`, routeConfig(api, r, d.gateway)])), {
      log: (m) => (calls.getStore()?.verified || !m.startsWith("402 ") ? d.log(`${api.slug}: ${m}`) : undefined),
      publicUrl: addressOf(api), now, settleRetry: retry,
    }));
    app.on(["GET", "POST"], "*", async (c) => {
      const call = calls.getStore();
      if (!call?.verified || !call.payer) return c.json({ error: "payment required" }, 500); // can't happen; if it did, no work is done
      if (unpaid.blocked(call.payer) || !take(`payer:${call.payer}`, max.openPerPayer)) {
        unpaid.hit(call.payer); // it cost the facilitator a look, so it is one of the free tries
        call.busy = { wait: 10, error: WALLET_BUSY };
        return c.json({}, 429);
      }
      call.holdsPayer = true; // given back when the whole request is over, settlement included
      const had = today(api, call.payer);
      const all = today(api, call.buyer), isNew = !boughtAt.has(`${api.id} ${call.payer}`);
      if (!call.owed && (had.free >= max.freePerDay + had.paid * FREE_PER_SALE || (isNew && all.free >= max.freePerBuyer + all.paid * FREE_PER_SALE))) {
        bad.hit(call.buyer); // going on like this it is turned away at the door: each look at a payment is taken from what the seller may ask the facilitator
        call.busy = { wait: 86_400 - (now() % 86_400), error: "this buyer had too many unpaid answers from this API today; nothing was charged" };
        return c.json({}, 429);
      }
      if (!call.owed && isNew && giftsOf(api, call).level > max.freeToNew - 1) {
        bad.hit(call.buyer);
        if (!said.hit(`new ${api.id}`)) {
          d.log(`${api.slug}: wallets that never bought here had more than ${max.freeToNew} unpaid answers within the hour; others like them wait`);
          d.problem?.(api, "unpaid_calls");
        }
        call.busy = { wait: Math.ceil(3600 / max.freeToNew), error: "this API gave many answers that nobody paid for and takes new buyers slowly for now; try again in a moment; nothing was charged" };
        return c.json({}, 429);
      }
      const tooSlow = slowOnes.blocked(`${api.id} ${call.payer}`);
      if (tooSlow) {
        call.busy = { wait: tooSlow, error: "this API took long for this wallet too often in the last hour without a payment; nothing was charged" };
        return c.json({}, 429);
      }
      if (call.gone && !call.owed) return (call.left = true), c.json({}, 503);
      call.worked = true;
      const asked = Date.now();
      const work = callUpstream(d.upstream, { host: api.host, path: call.route.upstreamPath, query: call.query, ...(call.body !== undefined ? { body: call.body } : {}), place: api.place, secret: secrets.get(call.route.path)!, rules: rulesOf(api, call.route), now: now() });
      const r = await Promise.race([work, ending]).catch(() => null); // only a stop that is out of time ends the wait early
      if (!r) {
        call.refused = true;
        return c.json({}, 503);
      }
      call.slow = Date.now() - asked >= SLOW_MS || (r.kind === "failed" && r.why === "timeout");
      if (r.kind === "ok") {
        // Kept out of the middleware: what isn't paid for never gets near an answer, and it is held once instead of three times
        learn(api, call.route, r.body.length);
        if ((r.body.length > call.held && !roomToHold(call.seller, r.body.length - call.held)) || !settles(call)) {
          call.busy = { wait: 10, error: "this API is busy, try again in a moment; nothing was charged" };
          return c.json({}, 429);
        }
        call.answer = r.body;
        hold(call, r.body.length);
        return c.json({}, 200);
      }
      if (r.kind === "client_error") {
        d.log(`${api.slug}${call.route.path}: the seller's API answered ${r.status}, not charged`);
        return r.body ? c.body(r.body, r.status as 400, { "content-type": "application/json" }) : c.json({ error: "the API didn't accept this request; nothing was charged" }, r.status as 400);
      }
      d.log(`${api.slug}${call.route.path}: the seller's API failed (${r.why}${r.upstreamStatus ? ` ${r.upstreamStatus}` : ""}), not charged`);
      d.problem?.(api, r.upstreamStatus ? `${r.why}:${r.upstreamStatus}` : r.rule ? `${r.why}:${r.rule.at}` : r.why);
      // Not a server error: asking again brings the same nothing
      if (r.why === "empty") return c.json({ error: "the API has nothing for this request; nothing was charged" }, 404);
      if (r.why === "error_only")
        return c.json({ error: "the API answered with nothing but an error message; nothing was charged", ...(r.body ? { api_answer: JSON.parse(r.body) as unknown } : {}) }, 502);
      if (r.rule) return c.json({ error: `the API's answer wasn't what its seller says it is (${BROKEN[r.rule.kind]}: ${r.rule.at}); nothing was charged` }, 502);
      return r.status === 504
        ? c.json({ error: "the API took too long to answer; nothing was charged" }, 504)
        : c.json({ error: "the API didn't give a usable answer; nothing was charged" }, 502);
    });
    app.onError((e, c) => (d.log(`!!! ${api.slug}: ${e.name}`), c.json({ error: "something went wrong on our side" }, 500)));
    return { app, routes: new Map(api.routes.map((r) => [r.path, r])) };
  }

  /** The buyer's inputs in the order the seller declared them, or what's wrong with them. */
  function readQuery(url: URL, route: SellRoute, complete: boolean): [string, string][] | string {
    if (url.search.length > MAX_QUERY) return "the query is too long";
    const given = new Map<string, string>();
    for (const [name, value] of url.searchParams) {
      if (!route.params.some((p) => p.name === name)) return `unknown input; ${inputsOf(route)}`;
      if (given.has(name)) return `"${name}" was given twice`;
      if (value.length > MAX_PARAM_VALUE || /[\p{Cc}\u2028\u2029\ufffd]/u.test(value)) return `"${name}" isn't a usable value (at most ${MAX_PARAM_VALUE} characters, no control characters)`;
      given.set(name, value);
    }
    // Catalogs ask for the price without any inputs
    const missing = complete ? route.params.find((p) => p.required && !given.get(p.name)) : undefined;
    if (missing) return `"${missing.name}" is required; ${inputsOf(route)}`;
    return route.params.flatMap((p) => (given.has(p.name) ? [[p.name, given.get(p.name)!] as [string, string]] : []));
  }

  const catalog = (api: LiveApi) => ({
    name: api.name, description: api.description, payment: "x402", network: NETWORK, currency: "USDC",
    endpoints: api.routes.map((r) => ({
      method: methodOf(r), url: `${addressOf(api)}${r.path}`, price: r.price, description: r.description,
      ...(r.method === "POST" ? { send: "the inputs as one JSON object in the body, content-type: application/json" } : {}),
      inputs: r.params.filter((p) => !p.fixed).map((p) => ({ name: p.name, ...(r.method === "POST" ? { type: p.type ?? "text" } : {}), required: p.required, ...(p.description ? { description: p.description } : {}), ...(p.example ? { example: valueOf(p) } : {}) })),
      ...((rules) => (rules.length ? { answer_rules: { note: "Allotr checks these before you are charged; an answer that breaks one isn't charged. It doesn't mean the values are true.", rules } } : {}))(rulesOf(api, r)),
    })),
    note: "Sold by its own seller. Allotr passes the calls and payments on and hasn't checked the seller's data.",
    ...(d.reportTo ? { report: `Something wrong, harmful or illegal here? Write to ${d.reportTo} and name this address: ${addressOf(api)}` } : {}),
  });

  /** After the answer is on its way: does it mention what can't be sold here? */
  const look = (api: LiveApi, path: string, body: Uint8Array) =>
    void setImmediate(() => {
      try {
        const word = wordIn(body);
        if (word) d.flagged!(api, path, word);
      } catch (e) {
        d.log(`!!! ${api.slug}: an answer couldn't be looked through (${(e as Error).name})`);
      }
    });

  const learned = (api: LiveApi, route: SellRoute, query: [string, string][], body: Uint8Array) =>
    void setImmediate(() => {
      try {
        d.sold!(api, route, query, body);
      } catch (e) {
        d.log(`!!! ${api.slug}: an answer couldn't be held against its rules (${(e as Error).name})`);
      }
    });

  /** `done`: when the buyer has the answer, or is gone (`false`: without all of it); until then its bytes are in memory. */
  async function handle(req: Request, ip: string, done?: Promise<unknown>): Promise<Response> {
    const url = new URL(req.url);
    const host = normalizeHost(url.hostname);
    const slug = host.endsWith(suffix) ? host.slice(0, -suffix.length) : "";
    if (!slug) {
      if (url.pathname !== "/health") return refuse(404, "not found");
      if (host === normalizeHost(base.hostname)) return reply(200, { ok: !draining && d.config.fresh() }); // asked from outside: only whether it works
      const age = d.config.age();
      return reply(200, { ok: !draining && d.config.fresh(), sellers: d.config.count(), open: open + settling, heldBytes: held, listAgeSeconds: Number.isFinite(age) ? age : null });
    }
    if (req.headers.has(LOOP_HEADER)) return refuse(508, "this request comes from the sell proxy itself");
    const api = d.config.find(slug);
    if (!api) return refuse(404, "there is no API at this address");
    const off = (extra: Record<string, string> = {}) => refuse(503, "this API isn't being sold at the moment; nothing was charged", { "retry-after": "60", ...extra });
    if (draining || d.stopped?.() || !d.config.fresh() || api.state !== "live") return off();
    const length = req.headers.get("content-length");
    if (length !== null && Number(length) > MAX_BODY_BYTES) return refuse(413, "the request is too large");
    const shop = shopOf(api);
    if (!shop) return off();

    const payment = req.headers.get(HEADERS.paymentSignature);
    const account = d.caller?.(req.headers.get(CALLER_HEADER), host);
    const buyer = account ? `account:${account}` : limitKey(ip);
    const wait = payment === null ? asks.hit(buyer) : bad.blocked(buyer);
    if (payment === null && !wait && sellerAsks.hit(api.id) && !said.hit(api.id)) d.log(`${slug}: more than ${ASKS_WORTH_A_LINE} asks a minute without a payment`);
    if (wait) return refuse(429, "too many requests; try again shortly", { "retry-after": String(wait) });
    // Refused here, this request brings its payment nowhere: the buyer's side needn't count it as one without an answer
    const early = (status: number, error: string, extra: Record<string, string> = {}) =>
      payment === null ? refuse(status, `${error}; nothing was charged`, extra)
        : mayBeOut(payment) ? refuse(status, `${error}; this payment was already used with another request: send that one again, unchanged, for its answer`, extra)
          : refuse(status, `${error}; nothing was charged`, { ...extra, [NOT_CHARGED_HEADER]: "1" });
    const route = shop.routes.get(url.pathname);
    if (!route && url.pathname !== "/") return early(404, "this API has no such endpoint; see /");
    const method = route ? methodOf(route) : "GET";
    if (req.method !== method) return early(405, `only ${method} is supported here`, { allow: method });
    const hasBody = (length !== null && length !== "0") || req.headers.has("transfer-encoding");
    if (hasBody && method === "GET") return early(400, "a request here has no body; use the declared inputs");
    if (!route) return reply(200, catalog(api));
    // A payment needs all its inputs. So does an agent of ours that asks for the price: it would sign next, for a call that can't be answered
    const complete = payment !== null || account !== undefined;
    let asked: { query: [string, string][]; own?: string; body?: string } | string;
    if (method === "GET") {
      const query = readQuery(url, route, complete);
      asked = typeof query === "string" ? query : { query };
    } else {
      if (url.search) return early(400, "the inputs of this endpoint go into the body, not into the address");
      if (hasBody && !/^application\/json\s*(?:;|$)/i.test(req.headers.get("content-type") ?? "")) return early(415, "send the inputs as JSON, with content-type: application/json");
      const bytes = await readLimited(req, MAX_BODY_BYTES).catch(() => undefined); // the buyer hung up: nobody reads the answer
      if (bytes && (draining || d.stopped?.() || !d.config.fresh())) return off(); // the buyer took their time
      asked = bytes ? readBody(bytes, route, complete) : "the body is too large, or didn't arrive whole";
      if (typeof asked === "string" && payment !== null) bad.hit(buyer); // each one was read, with a payment or without
      if (!bytes) return early(413, asked as string);
    }
    if (typeof asked === "string") return early(400, asked);

    const call: Call = { buyer, route, ...asked, verified: false, refused: false, sent: false, unknown: false, lost: false, held: 0, seller: api.id, settling: false, holdsPayer: false, slow: false, worked: false, gone: false, left: false };
    void done?.then((whole) => (call.gone = whole === false), () => {});
    const run = () => calls.run(call, async () => {
      // No query in this address: it ends up in the 402 and in the buyer's payment, which travel to the facilitator
      const res = await shop.app.request(`${addressOf(api)}${route.path}`, { method, ...(payment !== null ? { headers: { [HEADERS.paymentSignature]: payment } } : {}) });
      const headers: Record<string, string> = {};
      for (const h of [HEADERS.paymentRequired, HEADERS.paymentResponse, "access-control-expose-headers", "retry-after"]) {
        const v = res.headers.get(h);
        if (v !== null) headers[h] = v;
      }
      return reply(res.status, await res.text(), headers);
    });
    if (payment === null) return run();

    const may = d.plan.maySell({ account: api.account, api: api.id, usage: () => d.store.month(api.account, now()), now: now() });
    if (!may.ok) return d.log(`${slug}: not selling (${may.reason.slice(0, 80)})`), off();
    const seller = `seller:${api.id}`;
    const room = expected(api, route);
    if (open >= mostOpen || !roomToHold(api.id, room) || !take(seller, openFor(api, route))) return refuse(429, "too many requests at the moment; nothing was charged", { "retry-after": "5" });
    open++;
    hold(call, room);
    try {
      const answer = await run();
      if (call.receipt) {
        if (d.flagged) look(api, route.path, call.answer!);
        if (d.sold && route.rules) learned(api, route, call.query, call.answer!);
        const payment = call.check!;
        const delivered = (whole: unknown = true) => {
          // The connection broke first: the same payment still gets the answer, a few times
          const tries = (lateFor.get(payment) ?? 0) + 1;
          if (whole === false && tries <= LATE_TRIES) {
            lateFor.set(payment, tries);
            capMap(lateFor, 10_000);
            note(api, () => d.store.owedReported(payment));
            d.log(`${slug}${route.path}: paid, but the connection broke before the whole answer was out; the same payment brings it again`);
          } else {
            lateFor.delete(payment);
            note(api, () => d.store.settledUp(payment));
          }
          checks.delete(payment);
        };
        call.check = undefined; // taken until the answer is with the buyer: sending it again meanwhile brings no second one
        const headers = { [HEADERS.paymentResponse]: encodeHeader(call.receipt), "access-control-expose-headers": `${HEADERS.paymentRequired}, ${HEADERS.paymentResponse}` };
        if (!done) return delivered(), reply(200, call.answer, headers);
        // The bytes are counted (and a stop waits) until they are with the buyer
        const bytes = call.held;
        call.held = 0;
        sending++;
        void done.catch(() => {}).then((whole) => (count(call.seller, -bytes), sending--, delivered(whole)));
        return reply(200, call.answer, headers);
      }
      if (call.unknown) {
        const hash = call.hash;
        note(api, () => d.store.owedReported(call.check!));
        d.log(`!!! ${slug}${route.path}: paid call not delivered, the settlement's outcome is unknown${hash ? ` (tx ${hash})` : ""}`);
        const state: SettleResponse = { success: false, errorReason: hash ? ERR.settlementPending : ERR.settlementInProgress, transaction: hash ?? "", network: NETWORK, ...(call.payer ? { payer: call.payer } : {}) };
        return reply(502, {
          error: `the payment ${hash ? "was sent" : "may have been sent"}, but whether it went through isn't known yet, so the answer wasn't delivered. Look the payment up on-chain before paying again.`,
          ...(hash ? { transaction: hash } : {}),
        }, { [HEADERS.paymentResponse]: encodeHeader(state), "access-control-expose-headers": HEADERS.paymentResponse });
      }
      if (call.owed && (call.owed.sold || !call.answer) && (call.verified || call.busy || call.refused)) {
        // Settled before a restart, or perhaps: what the texts below say about charging isn't true for this one
        d.log(`${slug}${route.path}: an answer that is ${call.owed.sold ? "" : "perhaps "}already paid for couldn't be delivered yet`);
        return refuse(503, `this payment ${call.owed.sold ? "went through earlier and its answer is still owed to you" : "may have gone through earlier"}, but the answer can't be had right now. Ask again with the same payment; don't pay again.`, { "retry-after": String(call.busy?.wait ?? 5) });
      }
      // Asked for, and nothing was charged: the facilitator said so, or nothing was sent
      if (call.check && call.answer) note(api, () => d.store.settledUp(call.check!));
      // Known only here: the payment was looked at and never sent. Whoever counts unanswered payments can leave this one out.
      const kept: Record<string, string> = call.verified && !call.sent ? { [NOT_CHARGED_HEADER]: "1" } : {};
      if (call.left) return d.log(`${slug}${route.path}: the buyer hung up before the payment was asked for, nothing was charged`), refuse(503, "the connection was closed; nothing was charged", kept);
      if (call.busy) return refuse(429, call.busy.error, { "retry-after": String(call.busy.wait), ...kept });
      if (call.refused) {
        // No fee credit, a blocked country, a revoked key, the facilitator down before the work: the seller's side, nobody was charged
        d.problem?.(api, "facilitator");
        return off(kept);
      }
      if (!call.verified) bad.hit(buyer);
      for (const [k, v] of Object.entries(kept)) answer.headers.set(k, v);
      return answer;
    } finally {
      if (call.settling) {
        settling--;
        release(`settling:${call.seller}`);
      } else {
        open--;
        release(seller);
      }
      hold(call, 0);
      if (call.check) checks.delete(call.check);
      if (call.holdsPayer) {
        release(`payer:${call.payer}`);
        if (call.worked && !call.receipt && !call.unknown && !call.refused) {
          const isNew = !boughtAt.has(`${api.id} ${call.payer}`);
          if (!call.busy) today(api, call.payer!).free++;
          if (!call.busy && isNew) today(api, call.buyer).free++;
          if (isNew) giftsOf(api, call).level++; // also when the facilitator was too busy: the work was done
        }
        if (call.slow && !call.receipt && !call.unknown) {
          const had = today(api, call.payer!);
          if (had.slow++ >= had.paid) slowOnes.hit(`${api.id} ${call.payer}`);
        }
        if (!call.receipt && !call.sent) {
          if (!call.busy) unpaid.hit(call.payer!); // the facilitator's rush isn't the wallet's doing
          try {
            d.store.unpaid(api.account, api.id, now());
          } catch { /* a statistic only */ }
        }
      }
    }
  }

  return {
    fetch: async (req: Request, ip: string, done?: Promise<unknown>): Promise<Response> => {
      try {
        return await handle(req, ip, done);
      } catch (e) {
        d.log(`!!! unexpected ${(e as Error).name}`);
        return refuse(500, "something went wrong on our side");
      }
    },
    open: () => open + settling,
    /**
     * Takes no new calls and waits for the running ones: a buyer who is being charged gets the answer. Shortly before the time is
     * over the ones still open are ended, so that they can at least say what is known about the payment.
     */
    async drain(maxMs: number): Promise<number> {
      draining = true;
      const until = Date.now() + maxMs;
      const last = until - Math.min(LAST_WORDS_MS, maxMs / 2);
      while (open + settling + sending > 0 && Date.now() < until) {
        if (!timeUp && Date.now() >= last) endAll();
        await new Promise((r) => setTimeout(r, 50));
      }
      return open + settling + sending;
    },
  };
}
