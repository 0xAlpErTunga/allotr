// Hono middleware: makes the configured endpoints paid.
//
//   app.use(paymentMiddleware(facilitator, {
//     "GET /api/joke": { price: "0.001", payTo: SATICI },
//     "GET /api/report": { price: "0.05", payTo: SATICI, flow: "upfront" },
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

import { createMiddleware } from "hono/factory";
import type { Context } from "hono";
import { HEADERS, encodeHeader, type PaymentRequired, type SettleResponse } from "@allotr/shared";
import { buildPaymentRequired, parsePaymentHeader, type RouteConfig } from "./core.ts";
import type { FacilitatorClient } from "./facilitator-client.ts";

export type Routes = Record<string, RouteConfig>; // key: "METHOD /path"

// So that the client can read these headers on requests from a browser (CORS).
const EXPOSE = `${HEADERS.paymentRequired}, ${HEADERS.paymentResponse}`;

// publicUrl: the address clients see when the server runs behind a proxy (e.g. https://demo.allotr.xyz); the 402's `resource.url`
// is built from it instead of the internal request URL (which would leak e.g. http://127.0.0.1:4021).
export function paymentMiddleware(facilitator: FacilitatorClient, routes: Routes, opts: { log?: (msg: string) => void; publicUrl?: string } = {}) {
  const log = opts.log ?? (() => {});

  return createMiddleware(async (c, next) => {
    const route = routes[`${c.req.method} ${c.req.path}`];
    if (!route) return next(); // free endpoint (OPTIONS included)

    const url = opts.publicUrl ? `${opts.publicUrl.replace(/\/+$/, "")}${c.req.path}${new URL(c.req.url).search}` : c.req.url;
    const header = c.req.header(HEADERS.paymentSignature);

    // ── 2. No payment → announce the price ───────────────────────────────
    if (!header) return paymentRequired(c, buildPaymentRequired(route, url, `${HEADERS.paymentSignature} header required`));

    // ── 3. Decode the header, compare with the terms ──────────────────────
    const parsed = parsePaymentHeader(header, route);
    if (!parsed.ok) {
      if (parsed.status === 400) return c.json({ error: parsed.error }, 400);
      return paymentRequired(c, buildPaymentRequired(route, url, parsed.error));
    }

    // ── 4. Have the facilitator verify ────────────────────────────────────
    const verified = await facilitator.verify(parsed.request);
    if (!verified.isValid) {
      log(`402 ${c.req.path}: ${verified.invalidReason}`);
      return paymentRequired(c, buildPaymentRequired(route, url, verified.invalidReason));
    }

    // ── 5b. upfront: settle first ──────────────────────────────────────────
    if (route.flow === "upfront") {
      const settled = await facilitator.settle(parsed.request);
      if (!settled.success) return settlementFailed(c, route, url, settled, log);
      await next();
      return attachReceipt(c, settled, log);
    }

    // ── 5a. authorization: do the work first ───────────────────────────────
    await next();
    if (c.res.status >= 400) {
      log(`${c.res.status} ${c.req.path}: handler failed, NOT settled`);
      return;
    }
    const settled = await facilitator.settle(parsed.request);
    if (!settled.success) return settlementFailed(c, route, url, settled, log);
    return attachReceipt(c, settled, log);
  });
}

function paymentRequired(c: Context, body: PaymentRequired) {
  // The real information is in the header (spec). We put it in the body too so a person looking from a browser understands what happened.
  return c.json(body, 402, {
    [HEADERS.paymentRequired]: encodeHeader(body),
    "Access-Control-Expose-Headers": EXPOSE,
  });
}

function settlementFailed(c: Context, route: RouteConfig, url: string, settled: SettleResponse, log: (m: string) => void) {
  log(`402 ${c.req.path}: settlement failed (${settled.errorReason})`);
  const body = buildPaymentRequired(route, url, settled.errorReason ?? "settlement failed");
  // We replace c.res: the data the handler produced (if any) does NOT go to the agent.
  c.res = new Response(JSON.stringify(body), {
    status: 402,
    headers: {
      "content-type": "application/json",
      [HEADERS.paymentRequired]: encodeHeader(body),
      [HEADERS.paymentResponse]: encodeHeader(settled),
      "Access-Control-Expose-Headers": EXPOSE,
    },
  });
  return c.res;
}

function attachReceipt(c: Context, settled: SettleResponse, log: (m: string) => void) {
  log(`200 ${c.req.path}: paid, tx ${settled.transaction}`);
  // Some Response objects have immutable headers; we copy them and add to the copy.
  const res = new Response(c.res.body, c.res);
  res.headers.set(HEADERS.paymentResponse, encodeHeader(settled));
  res.headers.set("Access-Control-Expose-Headers", EXPOSE);
  c.res = res;
  return c.res;
}
