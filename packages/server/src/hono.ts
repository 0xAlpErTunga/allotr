// Hono middleware: makes the configured endpoints paid.
//
//   app.use(paymentMiddleware(facilitator, {
//     "GET /api/joke": { price: "0.001", payTo: SELLER },
//     "GET /api/weather": { price: "0.01", payTo: SELLER, discovery: {          // optional: x402 "bazaar" discovery
//       query: { city: { required: true, example: "istanbul", description: "City name" } },
//       output: { example: { city: "istanbul", tempC: 14 } },
//     } },
//     "GET /api/report": { price: "0.05", payTo: SELLER, flow: "upfront" },
//     "GET /api/tick": { price: "0.0001", payTo: SELLER, gateway: true },     // also payable from a Circle Gateway balance
//   }));
//
// When a request arrives:
//   1. Endpoint isn't paid → pass through untouched.
//   2. No PAYMENT-SIGNATURE → 402 + PAYMENT-REQUIRED (price, network, token, payTo).
//   3. Malformed header → 400.  Terms don't match → 402 (with the current terms).
//   4. Facilitator /verify → 402 if invalid.
//   5a. "authorization" flow: run the handler → if 2xx/3xx then /settle → send the response if it succeeded.
//       If the handler fails (4xx/5xx) the check isn't cashed and the agent's money stays where it is.
//   5b. "upfront" flow: /settle first → run the handler if it succeeded.
//   6. If settlement fails → the handler's response is DISCARDED and a 402 + PAYMENT-RESPONSE (success:false) is returned.
//      If it succeeds, PAYMENT-RESPONSE (the transaction hash) is added to the response.
//      "Outcome not known yet" (settlement_pending / settlement_in_progress) is asked again for a while before giving up. If it
//      stays unknown, the 402 carries no PAYMENT-REQUIRED: the first payment may still go through, so nothing invites a second.

import { createMiddleware } from "hono/factory";
import type { Context } from "hono";
import { getPath } from "hono/utils/url";
import { ERR, HEADERS, encodeHeader, type FacilitatorRequest, type PaymentRequired, type SettleResponse } from "@allotrxyz/shared";
import { buildAccepts, buildPaymentRequired, parsePaymentHeader, type RouteConfig } from "./core.ts";
import { FacilitatorHttpError, type FacilitatorClient } from "./facilitator-client.ts";
import { BAZAAR_KEY, assertServiceMetadata, bazaarExtension } from "./discovery.ts";

export type Routes = Record<string, RouteConfig>; // key: "METHOD /path"

// So that the client can read these headers on requests from a browser (CORS).
const EXPOSE = `${HEADERS.paymentRequired}, ${HEADERS.paymentResponse}`;

// publicUrl: the address clients see when the server runs behind a proxy (e.g. https://demo.allotr.xyz); the 402's `resource.url`
// is built from it instead of the internal request URL (which would leak e.g. http://127.0.0.1:4021).
// settleRetry: how long an unfinished settlement is asked about again (see settleUntilKnown); `sleep` / `clock` (ms) for tests.
export type SettleRetry = { intervalMs?: number; maxMs?: number; sleep?: (ms: number) => Promise<void>; clock?: () => number };

export function paymentMiddleware(
  facilitator: FacilitatorClient,
  routes: Routes,
  opts: { log?: (msg: string) => void; publicUrl?: string; now?: () => number; settleRetry?: SettleRetry } = {},
) {
  const log = opts.log ?? (() => {});
  const settle = (req: FacilitatorRequest) => settleUntilKnown(facilitator, req, opts.settleRetry, log);
  // Facilitator errors are the seller's problem to fix (bad key, no fee credit, facilitator down): never swallowed silently.
  const warn = opts.log ?? ((m: string) => console.warn(`[x402] ${m}`));

  // Signed checks being worked on right now (payer + nonce). The same check sent in parallel would run the handler once per
  // request although it can be cashed only once: the extra copies are refused before any work.
  const inFlight = new Set<string>();

  // Discovery declarations are built (and checked) once, here: a bad one fails at startup, not on a buyer's request.
  const extensionsOf = new Map<string, Record<string, unknown>>();
  const keyOf = new Map<string, string>();
  for (const [key, r] of Object.entries(routes)) {
    assertRouteKey(key);
    keyOf.set(unescaped(key), key);
    buildAccepts(r); // throws here if the network has no Circle Gateway but a route asks for it
    if (r.service) assertServiceMetadata(r.service);
    if (!r.discovery) continue;
    const method = key.split(" ")[0] ?? "";
    try {
      extensionsOf.set(key, { [BAZAAR_KEY]: bazaarExtension(method, r.discovery) });
    } catch (e) {
      throw new Error(`route "${key}": ${(e as Error).message}`);
    }
  }

  return createMiddleware(async (c, next) => {
    // HEAD is served by the GET handler (Hono runs it and drops the body), so it must cost the same as GET; otherwise the
    // handler's work (and any side effects) would be free with HEAD.
    const method = c.req.method === "HEAD" ? "GET" : c.req.method;
    const asked = `${method} ${withoutSlash(c.req.path)}`;
    const key = Object.hasOwn(routes, asked) ? asked : keyOf.get(unescaped(asked));
    if (key === undefined) return next(); // free endpoint (OPTIONS included)
    const route: RouteConfig = routes[key]!;

    const url = opts.publicUrl ? `${opts.publicUrl.replace(/\/+$/, "")}${c.req.path}${new URL(c.req.url).search}` : c.req.url;
    const extensions = extensionsOf.get(key);
    const required = (error?: string) => buildPaymentRequired(route, url, error, extensions);
    const header = c.req.header(HEADERS.paymentSignature);

    // ── 2. No payment → announce the price ───────────────────────────────
    if (!header) return paymentRequired(c, required(`${HEADERS.paymentSignature} header required`));

    // ── 3. Decode the header, compare with the terms ──────────────────────
    const parsed = parsePaymentHeader(header, route, opts.now?.());
    if (!parsed.ok) {
      if (parsed.status === 400) return c.json({ error: parsed.error }, 400);
      return paymentRequired(c, required(parsed.error));
    }

    const request = parsed.request;
    const auth = (request.paymentPayload.payload as { authorization?: { from?: unknown; nonce?: unknown } }).authorization;
    const checkKey = `${String(auth?.from).toLowerCase()}:${String(auth?.nonce).toLowerCase()}`;
    if (inFlight.has(checkKey)) {
      log(`409 ${c.req.path}: the same payment is already being processed`);
      return c.json({ error: "this payment is already being used by another request; wait for it to finish" }, 409);
    }
    inFlight.add(checkKey);
    try {
      return await handlePaid();
    } finally {
      inFlight.delete(checkKey);
    }

    async function handlePaid() {
      const kept = new Headers(c.res.headers); // what the app has set so far (CORS, …): stays on every answer
      // ── 4. Have the facilitator verify ────────────────────────────────────
      // A facilitator error (unreachable, 401 bad key, 402 no fee credit, 403 payTo not allowed, 429…) isn't the agent's fault and
      // must not surface as a bare 500: 502 with the reason in the log, and the work isn't done / its result isn't sent.
      let verified: Awaited<ReturnType<FacilitatorClient["verify"]>>;
      try {
        verified = await facilitator.verify(request);
      } catch (e) {
        return facilitatorDown(c, kept, "verify", e, warn);
      }
      // The facilitator couldn't find out: nothing is wrong with the payment, so nothing asks for a new one.
      if (!verified.isValid && verified.invalidReason === ERR.unexpectedVerify) return facilitatorDown(c, kept, "verify", new Error(verified.invalidMessage ?? ERR.unexpectedVerify), warn);
      if (!verified.isValid) {
        log(`402 ${c.req.path}: ${verified.invalidReason}`);
        return paymentRequired(c, required(verified.invalidReason));
      }

      // ── 5b. upfront: settle first ──────────────────────────────────────────
      if (route.flow === "upfront") {
        let settled: SettleResponse;
        try {
          settled = await settle(request);
        } catch (e) {
          return facilitatorDown(c, kept, "settle", e, warn);
        }
        if (!settled.success) return settlementFailed(c, kept, required(settled.errorReason ?? "settlement failed"), settled, log);
        await next();
        return attachReceipt(c, settled, log);
      }

      // ── 5a. authorization: do the work first ───────────────────────────────
      await next();
      if (c.res.status >= 400) {
        log(`${c.res.status} ${c.req.path}: handler failed, NOT settled`);
        return;
      }
      let settled: SettleResponse;
      try {
        settled = await settle(request);
      } catch (e) {
        return facilitatorDown(c, kept, "settle", e, warn); // the handler's response is discarded; the payment's outcome is unknown
      }
      if (!settled.success) return settlementFailed(c, kept, required(settled.errorReason ?? "settlement failed"), settled, log);
      return attachReceipt(c, settled, log);
    }
  });
}

const SETTLE_RETRY_INTERVAL_MS = 4_000;
const SETTLE_RETRY_MAX_MS = 45_000;

const outcomeUnknown = (s: SettleResponse) => !s.success && (s.errorReason === ERR.settlementPending || s.errorReason === ERR.settlementInProgress);

// Settles, and while the facilitator says the outcome isn't known yet, asks again with the same check.
// settlement_pending (the transaction was sent but not seen mined) and settlement_in_progress (another request is working on this
// check, or it isn't known whether the transaction was sent) aren't failures: the money may well move. The facilitator settles such a record only when
// it's asked about the same check again, so giving up at once would leave a cashed check without its delivery. A later success
// is an ordinary success. When the time runs out the last answer stands (the caller treats it as before: no delivery, the
// answer in PAYMENT-RESPONSE). An error on a repeat doesn't replace an answer already received; only the first call's error
// is thrown.
async function settleUntilKnown(facilitator: FacilitatorClient, req: FacilitatorRequest, retry: SettleRetry = {}, log: (m: string) => void): Promise<SettleResponse> {
  const interval = retry.intervalMs ?? SETTLE_RETRY_INTERVAL_MS;
  const sleep = retry.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const clock = retry.clock ?? Date.now;
  let settled = await facilitator.settle(req);
  const deadline = clock() + (retry.maxMs ?? SETTLE_RETRY_MAX_MS);
  while (outcomeUnknown(settled) && clock() + interval <= deadline) {
    await sleep(interval);
    try {
      settled = await facilitator.settle(req);
    } catch (e) {
      log(`settle retry failed (${(e as Error).message.slice(0, 200)}); asking again`);
    }
  }
  return settled;
}

// Puts our answer in the place of the handler's. Assigning to c.res alone replaces the body but copies the old headers onto the new
// response, over the ones it has: a cookie or a link the handler made would still go out unpaid, and its Cache-Control would win.
function answerInstead(c: Context, res: Response, kept?: Headers): Response {
  kept?.forEach((v, k) => {
    if (!res.headers.has(k) && k !== "set-cookie") res.headers.set(k, v);
  });
  for (const cookie of kept?.getSetCookie() ?? []) res.headers.append("set-cookie", cookie);
  c.res = undefined;
  c.res = res;
  return c.res;
}

function facilitatorDown(c: Context, kept: Headers, step: "verify" | "settle", e: unknown, log: (m: string) => void) {
  log(`502 ${c.req.path}: facilitator ${step} failed: ${(e as Error).message.slice(0, 300)}`);
  // A verify failure happens before anything is sent: nothing was charged. A settle failure can happen AFTER the facilitator
  // sent the transaction (timeout, dropped connection), so the outcome is unknown and the client must not assume either way.
  // 401 bad key, 402 no fee credit, 403 payTo not registered: only the seller can fix that, and which it is stays in the log.
  const sellersSide = e instanceof FacilitatorHttpError && [401, 402, 403].includes(e.status);
  const error = step === "verify"
    ? sellersSide
      ? "this seller can't take payments right now: its facilitator refused to serve it, which only the seller can fix (its settings or the balance for its fees). There is nothing wrong with your payment and nothing was charged; don't retry until the seller has fixed it"
      : "payment could not be verified (the seller's facilitator is unavailable); nothing was charged"
    : "payment settlement failed at the seller's facilitator; the payment may or may not have gone through. Check the payment on-chain before retrying; don't retry blindly";
  return answerInstead(c, new Response(JSON.stringify({ error }), {
    status: 502,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  }), kept);
}

function paymentRequired(c: Context, body: PaymentRequired) {
  // The real information is in the header (spec). We put it in the body too so a person looking from a browser understands what happened.
  return c.json(body, 402, {
    "Cache-Control": "no-store",
    [HEADERS.paymentRequired]: encodeHeader(body),
    "Access-Control-Expose-Headers": EXPOSE,
  });
}

function settlementFailed(c: Context, kept: Headers, body: PaymentRequired, settled: SettleResponse, log: (m: string) => void) {
  const unknown = outcomeUnknown(settled);
  log(`402 ${c.req.path}: ${unknown ? "settlement outcome unknown" : "settlement failed"} (${settled.errorReason})`);
  // A new offer would invite the client to sign a second payment while the first may still go through: only the state of the
  // first one is sent (PAYMENT-RESPONSE, with the transaction hash when there is one).
  const answer = unknown
    ? {
        error: "the payment may have gone through, but its outcome isn't known yet, so the response wasn't delivered. Check the payment on-chain before paying again",
        ...(settled.transaction ? { transaction: settled.transaction } : {}),
      }
    : body;
  // What the handler produced (if anything) does NOT go to the agent.
  return answerInstead(c, new Response(JSON.stringify(answer), {
    status: 402,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...(unknown ? {} : { [HEADERS.paymentRequired]: encodeHeader(body) }),
      [HEADERS.paymentResponse]: encodeHeader(settled),
      "Access-Control-Expose-Headers": EXPOSE,
    },
  }), kept);
}

function attachReceipt(c: Context, settled: SettleResponse, log: (m: string) => void) {
  log(`200 ${c.req.path}: paid, tx ${settled.transaction}`);
  // Some Response objects have immutable headers; we copy them and add to the copy.
  const res = new Response(c.res.body, c.res);
  res.headers.set(HEADERS.paymentResponse, encodeHeader(settled));
  // A cache in front of the server (a CDN, a proxy) knows only the URL: what one buyer paid for would go out free to the next ones.
  // A handler may still let the buyer's own cache keep it, with "private".
  if (!/(?:^|[\s,])(?:private|no-store)(?=\s*(?:,|$))/i.test(res.headers.get("Cache-Control") ?? "")) res.headers.set("Cache-Control", "no-store");
  // Added to what the app already exposes, not replacing it
  const exposed = res.headers.get("Access-Control-Expose-Headers");
  res.headers.set("Access-Control-Expose-Headers", exposed ? `${exposed}, ${EXPOSE}` : EXPOSE);
  return answerInstead(c, res);
}

// A key is compared with the method and the exact path of each request. A key that can never be equal would leave the endpoint
// free, so it fails at startup.
function assertRouteKey(key: string): void {
  const fail = (why: string): never => {
    throw new Error(`route "${key}": ${why}; it would be served without payment`);
  };
  const [, method, path] = /^([A-Z]+) (\/.*)$/.exec(key) ?? fail('a route is written as "GET /path"');
  if (method === "HEAD") fail("HEAD is charged as GET, use a GET route");
  if (/\*|\/:/.test(path!)) fail("parameters and wildcards are not supported");
  // What a request for this path looks like here. A query, a "/" at the end or "%20" for a space is never part of it.
  const seen = withoutSlash(getPath(new Request(new URL(`http://localhost${path}`))));
  if (seen !== path) fail(`requests for it arrive as "${seen}", write that`);
  if (/%(?!25)[0-9a-f]{2}/i.test(unescaped(path!))) fail('write "%" as "%25"');
}

// "/api/joke/" is the same endpoint as "/api/joke": an app with `strict: false` would serve it, so it must cost the same.
function withoutSlash(path: string): string {
  return path.replace(/\/+$/, "") || "/";
}

// One spelling for paths that a handler with a parameter can't tell apart. Hono leaves these characters escaped in the path but
// not in the parameter: for "/at/:time", "/at/12%3A30" is "/at/12:30". It also takes a "%" that starts no escape as it is.
function unescaped(key: string): string {
  return key.replace(/%(?:2[346BCF]|3[ABDF]|40)/gi, decodeURIComponent).replace(/%(?![0-9a-f]{2})/gi, "%25");
}
