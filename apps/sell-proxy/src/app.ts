// The sell proxy's request handling: https://<seller>.<our domain>/<endpoint> → payment → the seller's own API → settlement.
//
//   name → seller → one of up to five fixed endpoints (exact path, GET, declared inputs only)
//   no payment            402 with the price
//   payment               /verify → the seller's API is called with the seller's key → its JSON is held back → /settle → delivered
//   anything goes wrong   the check isn't cashed, the answer says so, and what the seller's API sent stays here
//
// Money rule: /settle is only ever asked for after the seller's API has answered with usable JSON. The order itself is the
// payment middleware's (packages/server, "authorization" flow); this file decides what counts as usable and who may ask.
// Once a /settle may have sent something, "nothing was charged" is never said again: a success is delivered with its receipt
// whatever happened on the way, and an outcome that stays unknown is called that, with the transaction hash when there is one.
//
// The request that arrives is never passed on. A new, clean one is built from what was recognized, so nothing in a buyer's
// headers, path or body can reach the middleware or the seller. Answers are rebuilt the same way in the other direction.

import { AsyncLocalStorage } from "node:async_hooks";
import { Hono } from "hono";
import { parseUnits } from "viem";
import { RateLimiter } from "@allotrxyz/facilitator-app/limits";
import { paymentMiddleware, type FacilitatorClient, type SettleRetry } from "@allotrxyz/server";
import { ERR, HEADERS, NETWORK, USDC, encodeHeader, normalizeHost, type SettleResponse } from "@allotrxyz/shared";
import type { FeedApi, SellConfig } from "./config.ts";
import { MAX_ANSWER_BYTES, MAX_PARAM_VALUE, routeConfig, type SellRoute } from "./listing.ts";
import { CALLER_HEADER } from "./caller.ts";
import type { SellPlan } from "./plan.ts";
import type { ProxyStore } from "./store.ts";
import { LOOP_HEADER, callUpstream, type UpstreamFetch } from "./upstream.ts";

export const MAX_BODY_BYTES = 16_384;
const MAX_QUERY = 4_096; // characters of the whole query string
// A payment has to stay valid while the seller's API works (up to 12 s) and the settlement is sent. A check that expires
// sooner would let a buyer have the work done and never be charged.
const MIN_VALIDITY_SECONDS = 30;
const LAST_WORDS_MS = 3_000; // of a stop: for the calls that couldn't be finished
const IN_USE = "this payment is already being used by another request";

export type SellLimits = {
  openPerPayer?: number; // requests of one paying wallet at the same time (2)
  unpaidPerPayer?: number; // answers a minute that a wallet didn't pay for in the end (10)
  openPerSeller?: number; // (20)
  open?: number; // over all sellers (100)
  heldBytes?: number; // answers held in memory, over all sellers, until the buyer has them; an open call counts 1 MB until its answer is here, so this is also the number of paid calls at once (32 MB)
  asksPerIp?: number; // requests without a payment, a minute, per buyer: an IP, or an account when our own panel service asks (120)
  asksPerSeller?: number; // the same per seller, from outside and from our own agents each (600)
  badPerIp?: number; // payments that don't verify, a minute, per buyer (30)
};

export type LiveApi = Extract<FeedApi, { state: "live" }>;
export type SellAppDeps = {
  base: string; // "https://sell.example": sellers are one label in front of the host
  config: SellConfig;
  open: { secret(api: LiveApi, route: SellRoute & { secret: string }): string; facilitatorKey(api: LiveApi): string }; // unsealing
  facilitatorFor: (key: string) => FacilitatorClient;
  upstream: UpstreamFetch;
  store: Pick<ProxyStore, "sold" | "unpaid" | "month">;
  plan: SellPlan;
  log: (m: string) => void;
  now?: () => number; // seconds
  limits?: SellLimits;
  settleRetry?: SettleRetry;
  caller?: (header: string | null, host: string) => string | undefined; // the account our own panel service asks for (caller.ts)
  problem?: (api: LiveApi, why: string) => void; // the seller sees the last one in the panel
};

type Call = {
  route: SellRoute & { secret: string };
  query: [string, string][];
  verified: boolean;
  refused: boolean; // the facilitator failed or refused the seller before anything was sent
  answer?: Uint8Array; // the usable answer, kept here until the payment is settled
  sent: boolean; // a /settle may have sent the transaction
  unknown: boolean; // …and nobody has said yet how it ended
  lost: boolean; // an answer of /settle never arrived
  hash?: string; // the transaction, when the facilitator named it
  receipt?: SettleResponse; // settled
  held: number; // bytes counted for this call
  payer?: string;
  check?: string;
  holdsPayer: boolean;
};
type Shop = { app: Hono; routes: Map<string, SellRoute & { secret: string }> };

// What /settle answers when it has turned the request away at the door: this attempt sent nothing
const TURNED_AWAY = /→ HTTP (?:400|401|402|403|404|413|429)\b/;

const SAFE_HEADERS: Record<string, string> = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'; sandbox",
  "referrer-policy": "no-referrer",
};

/**
 * A request the panel service passed on from its own port (same machine only, SELL_TRUST_PROXY=internal): the seller's name is in
 * x-allotr-host, because the connection itself was made to 127.0.0.1.
 */
export function forwarded(req: Request): Request {
  const host = req.headers.get("x-allotr-host");
  if (!host || !/^[a-z0-9.-]{1,253}$/.test(host)) return req;
  const url = new URL(req.url);
  return new Request(`http://${host}${url.pathname}${url.search}`, { method: req.method, headers: req.headers });
}

export function createSellApp(d: SellAppDeps) {
  const now = d.now ?? (() => Math.floor(Date.now() / 1000));
  const ms = () => now() * 1000;
  const base = new URL(d.base);
  const suffix = `.${normalizeHost(base.hostname)}`;
  const secure = base.protocol === "https:";
  const max = { openPerPayer: 2, unpaidPerPayer: 10, openPerSeller: 20, open: 100, heldBytes: 32_000_000, asksPerIp: 120, asksPerSeller: 600, badPerIp: 30, ...d.limits };
  const asks = new RateLimiter(max.asksPerIp, 60_000, ms);
  const sellerAsks = new RateLimiter(max.asksPerSeller, 60_000, ms);
  // Counted after the fact, so `blocked` has to say yes as soon as the last allowed one has happened
  const bad = new RateLimiter(max.badPerIp - 1, 60_000, ms);
  const unpaid = new RateLimiter(max.unpaidPerPayer - 1, 60_000, ms);
  const openBy = new Map<string, number>(); // "payer:0x…" and "seller:<id>"
  const checks = new Set<string>(); // payments being worked on, over all sellers and list versions
  const calls = new AsyncLocalStorage<Call>();
  const shops = new WeakMap<LiveApi, Shop | null>();
  let open = 0;
  let sending = 0; // finished calls whose answer is still on its way to the buyer
  let held = 0;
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
  const hold = (call: Call, bytes: number) => {
    held += bytes - call.held;
    call.held = bytes;
  };
  const addressOf = (api: LiveApi) => `${base.protocol}//${api.slug}.${base.host}`;

  function shopOf(api: LiveApi): Shop | null {
    const known = shops.get(api);
    if (known !== undefined) return known;
    let shop: Shop | null = null;
    try {
      shop = openShop(api);
    } catch (e) {
      d.log(`!!! ${api.slug}: can't be sold (${(e as Error).message.slice(0, 160)})`);
      d.problem?.(api, "setup");
    }
    shops.set(api, shop);
    return shop;
  }

  /** The facilitator with this file's own bookkeeping around it. */
  function watched(api: LiveApi, inner: FacilitatorClient): FacilitatorClient {
    return {
      async verify(req) {
        const call = calls.getStore()!;
        const auth = (req.paymentPayload.payload as { authorization: { from: string; nonce: string; validBefore: string } }).authorization;
        if (Number(auth.validBefore) < now() + MIN_VALIDITY_SECONDS) return { isValid: false, invalidReason: ERR.validBefore };
        const check = `${auth.from}:${auth.nonce}`.toLowerCase();
        if (checks.has(check)) return { isValid: false, invalidReason: IN_USE };
        checks.add(check);
        call.check = check;
        try {
          const answer = await Promise.race([inner.verify(req), ending]);
          if (answer.isValid) {
            call.payer = auth.from.toLowerCase();
            call.verified = true;
          }
          return answer;
        } catch (e) {
          call.refused = true;
          throw e;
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
        let answer: SettleResponse;
        try {
          answer = await Promise.race([inner.settle(req), ending]);
        } catch (e) {
          const why = (e as Error).message;
          if (TURNED_AWAY.test(why)) {
            // The seller's own key was turned away (stopped a moment ago, no fee credit). The first time that means nothing was
            // sent. Later it says nothing about what an earlier attempt sent.
            if (!call.sent) {
              call.refused = true;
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
          try {
            d.store.sold(api.account, api.id, now(), parseUnits(call.route.price, USDC.decimals));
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
    const app = new Hono();
    app.use(paymentMiddleware(facilitator, Object.fromEntries(api.routes.map((r) => [`GET ${r.path}`, routeConfig(api, r)])), {
      log: (m) => (calls.getStore()?.verified || !m.startsWith("402 ") ? d.log(`${api.slug}: ${m}`) : undefined),
      publicUrl: addressOf(api), now, settleRetry: retry,
    }));
    app.get("*", async (c) => {
      const call = calls.getStore();
      if (!call?.verified || !call.payer) return c.json({ error: "payment required" }, 500); // can't happen; if it did, no work is done
      if (unpaid.blocked(call.payer) || !take(`payer:${call.payer}`, max.openPerPayer))
        return c.json({ error: "too many requests from this wallet at once; nothing was charged" }, 429, { "retry-after": "10" });
      call.holdsPayer = true; // given back when the whole request is over, settlement included
      const work = callUpstream(d.upstream, { host: api.host, path: call.route.upstreamPath, query: call.query, place: api.place, secret: secrets.get(call.route.path)! });
      const r = await Promise.race([work, ending]).catch(() => null); // only a stop that is out of time ends the wait early
      if (!r) {
        call.refused = true;
        return c.json({}, 503);
      }
      if (r.kind === "ok") {
        // Kept out of the middleware: what isn't paid for never gets near an answer, and it is held once instead of three times
        call.answer = r.body;
        hold(call, r.body.length);
        return c.json({}, 200);
      }
      if (r.kind === "client_error") {
        d.log(`${api.slug}${call.route.path}: the seller's API answered ${r.status}, not charged`);
        return r.body ? c.body(r.body, r.status as 400, { "content-type": "application/json" }) : c.json({ error: "the API didn't accept this request; nothing was charged" }, r.status as 400);
      }
      d.log(`${api.slug}${call.route.path}: the seller's API failed (${r.why}${r.upstreamStatus ? ` ${r.upstreamStatus}` : ""}), not charged`);
      d.problem?.(api, r.upstreamStatus ? `${r.why}:${r.upstreamStatus}` : r.why);
      return r.status === 504
        ? c.json({ error: "the API took too long to answer; nothing was charged" }, 504)
        : c.json({ error: "the API didn't give a usable answer; nothing was charged" }, 502);
    });
    app.onError((e, c) => (d.log(`!!! ${api.slug}: ${e.name}`), c.json({ error: "something went wrong on our side" }, 500)));
    return { app, routes: new Map(api.routes.map((r) => [r.path, r])) };
  }

  /** The buyer's inputs in the order the seller declared them, or what's wrong with them. */
  function readQuery(url: URL, route: SellRoute, paid: boolean): [string, string][] | string {
    if (url.search.length > MAX_QUERY) return "the query is too long";
    const given = new Map<string, string>();
    for (const [name, value] of url.searchParams) {
      if (!route.params.some((p) => p.name === name)) return "unknown input; see the list of inputs at /";
      if (given.has(name)) return `"${name}" was given twice`;
      if (value.length > MAX_PARAM_VALUE || /[\p{Cc}\u2028\u2029\ufffd]/u.test(value)) return `"${name}" isn't a usable value (at most ${MAX_PARAM_VALUE} characters, no control characters)`;
      given.set(name, value);
    }
    // Only a paid call needs its inputs: catalogs ask for the price without any
    const missing = paid ? route.params.find((p) => p.required && !given.get(p.name)) : undefined;
    if (missing) return `"${missing.name}" is required`;
    return route.params.flatMap((p) => (given.has(p.name) ? [[p.name, given.get(p.name)!] as [string, string]] : []));
  }

  const catalog = (api: LiveApi) => ({
    name: api.name, description: api.description, payment: "x402", network: NETWORK, currency: "USDC",
    endpoints: api.routes.map((r) => ({
      method: "GET", url: `${addressOf(api)}${r.path}`, price: r.price, description: r.description,
      inputs: r.params.map((p) => ({ name: p.name, required: p.required, ...(p.description ? { description: p.description } : {}), ...(p.example ? { example: p.example } : {}) })),
    })),
    note: "Sold by its own seller. Allotr passes the calls and payments on and hasn't checked the seller's data.",
  });

  /** `done`: when the buyer has the answer (or is gone); until then its bytes are in memory. */
  async function handle(req: Request, ip: string, done?: Promise<unknown>): Promise<Response> {
    const url = new URL(req.url);
    const host = normalizeHost(url.hostname);
    const slug = host.endsWith(suffix) ? host.slice(0, -suffix.length) : "";
    if (!slug) {
      if (url.pathname !== "/health") return refuse(404, "not found");
      const age = d.config.age();
      return reply(200, { ok: !draining && d.config.fresh(), sellers: d.config.count(), open, heldBytes: held, listAgeSeconds: Number.isFinite(age) ? age : null });
    }
    if (req.headers.has(LOOP_HEADER)) return refuse(508, "this request comes from the sell proxy itself");
    const api = d.config.find(slug);
    if (!api) return refuse(404, "there is no API at this address");
    const off = () => refuse(503, "this API isn't being sold at the moment; nothing was charged", { "retry-after": "60" });
    if (draining || !d.config.fresh() || api.state !== "live") return off();
    if (req.method !== "GET") return refuse(405, "only GET is supported", { allow: "GET" });
    const length = req.headers.get("content-length");
    if (length !== null && Number(length) > MAX_BODY_BYTES) return refuse(413, "the request is too large");
    if ((length !== null && length !== "0") || req.headers.has("transfer-encoding")) return refuse(400, "a request here has no body; use the declared inputs");
    const shop = shopOf(api);
    if (!shop) return off();

    const payment = req.headers.get(HEADERS.paymentSignature);
    const account = d.caller?.(req.headers.get(CALLER_HEADER), host);
    const buyer = account ? `account:${account}` : ip;
    const wait = payment === null ? asks.hit(buyer) || sellerAsks.hit(`${account ? "agents" : "web"}:${api.id}`) : bad.blocked(buyer);
    if (wait) return refuse(429, "too many requests; try again shortly", { "retry-after": String(wait) });
    if (url.pathname === "/") return reply(200, catalog(api));
    const route = shop.routes.get(url.pathname);
    if (!route) return refuse(404, "this API has no such endpoint; see /");
    const query = readQuery(url, route, payment !== null);
    if (typeof query === "string") return refuse(400, `${query}; nothing was charged`);

    const call: Call = { route, query, verified: false, refused: false, sent: false, unknown: false, lost: false, held: 0, holdsPayer: false };
    const run = () => calls.run(call, async () => {
      // No query in this address: it ends up in the 402 and in the buyer's payment, which travel to the facilitator
      const res = await shop.app.request(`${addressOf(api)}${route.path}`, payment !== null ? { headers: { [HEADERS.paymentSignature]: payment } } : {});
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
    if (open >= max.open || held + MAX_ANSWER_BYTES > max.heldBytes || !take(seller, max.openPerSeller)) return refuse(429, "too many requests at the moment; nothing was charged", { "retry-after": "5" });
    open++;
    hold(call, MAX_ANSWER_BYTES);
    try {
      const answer = await run();
      if (call.receipt) {
        const headers = { [HEADERS.paymentResponse]: encodeHeader(call.receipt), "access-control-expose-headers": `${HEADERS.paymentRequired}, ${HEADERS.paymentResponse}` };
        if (!done) return reply(200, call.answer, headers);
        // The bytes are counted (and a stop waits) until they are with the buyer
        const bytes = call.held;
        call.held = 0;
        sending++;
        void done.catch(() => {}).then(() => ((held -= bytes), sending--));
        return reply(200, call.answer, headers);
      }
      if (call.unknown) {
        const hash = call.hash;
        d.log(`!!! ${slug}${route.path}: paid call not delivered, the settlement's outcome is unknown${hash ? ` (tx ${hash})` : ""}`);
        const state: SettleResponse = { success: false, errorReason: hash ? ERR.settlementPending : ERR.settlementInProgress, transaction: hash ?? "", network: NETWORK, ...(call.payer ? { payer: call.payer } : {}) };
        return reply(502, {
          error: `the payment ${hash ? "was sent" : "may have been sent"}, but whether it went through isn't known yet, so the answer wasn't delivered. Look the payment up on-chain before paying again.`,
          ...(hash ? { transaction: hash } : {}),
        }, { [HEADERS.paymentResponse]: encodeHeader(state), "access-control-expose-headers": HEADERS.paymentResponse });
      }
      if (call.refused) {
        // No fee credit, a blocked country, a revoked key, the facilitator down before the work: the seller's side, nobody was charged
        d.problem?.(api, "facilitator");
        return off();
      }
      if (!call.verified) bad.hit(buyer);
      return answer;
    } finally {
      open--;
      hold(call, 0);
      release(seller);
      if (call.check) checks.delete(call.check);
      if (call.holdsPayer) {
        release(`payer:${call.payer}`);
        if (!call.receipt && !call.sent) {
          unpaid.hit(call.payer!);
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
    open: () => open,
    /**
     * Takes no new calls and waits for the running ones: a buyer who is being charged gets the answer. Shortly before the time is
     * over the ones still open are ended, so that they can at least say what is known about the payment.
     */
    async drain(maxMs: number): Promise<number> {
      draining = true;
      const until = Date.now() + maxMs;
      const last = until - Math.min(LAST_WORDS_MS, maxMs / 2);
      while (open + sending > 0 && Date.now() < until) {
        if (!timeUp && Date.now() >= last) endAll();
        await new Promise((r) => setTimeout(r, 50));
      }
      return open + sending;
    },
  };
}
