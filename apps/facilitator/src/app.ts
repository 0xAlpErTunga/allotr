// The facilitator's HTTP face. All the logic is in @allotrxyz/facilitator; this file only
// translates HTTP requests to the core.
//
// Status codes follow the same logic as the reference facilitator:
//   200 → a response was produced (even if the check is INVALID; the result is in the body's isValid / success field)
//   400 → malformed request (body isn't JSON or required fields are missing)
//   500 → unexpected error
//
// With the fee layer (`billing`), hosted mode:
//   401 → no or invalid API key on /settle (a problem with the request, not the check: an HTTP error, not an x402 body)
//   403 → payTo isn't on the account's allowlist (so a leaked key can't settle to someone else and run up fees)
//   402 → fee credit insufficient (no/insufficient fee grant or at the debt cap); the settlement isn't sent.
//         A keyed /verify of a valid payment answers the same.
//   413 → body larger than 16 KB · 429 → rate limited (Retry-After)
// /verify and /supported stay open without a key. A /verify WITH a valid key is rate-limited per key (like /settle) and its
// payTo and fee credit are checked (403 / 402 early, so the seller's server stops before doing work it couldn't be paid for).
// Without billing (local development) everything is open as before.
//
// With the discovery index (`discovery`, needs billing): GET /discovery/resources and /discovery/search are public (their own
// per-IP limit), and a settlement that carried the bazaar extension answers with an EXTENSION-RESPONSES header (base64 JSON,
// for the seller's server only) saying whether the route was taken into the index.

import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { ERR, capMap, isGatewayRequirement, isGatewayTransferId, limitKey, type FacilitatorRequest, type SanctionsCheck } from "@allotrxyz/shared";
import { isAddress } from "viem";
import type { Facilitator } from "@allotrxyz/facilitator";
import { ownerOf, type Billing, type Caller } from "./billing/index.ts";
import type { BazaarStatus, Discovery } from "./discovery/index.ts";
import { KeyLimit, RateLimiter, Regulars, SharedLimiter, type FacilitatorLimits } from "./limits.ts";

const NOT_FAILED = new Set<string>([ERR.settlementPending, ERR.settlementInProgress, ERR.duplicateSettlement]);
const SETTLES_ON_SECONDS = 120;
const MAX_BODY = 16 * 1024; // a check request is ~2 KB; don't let large bodies burn memory/CPU

// `health`: optional extra status (e.g. gas balance); added to /health, doesn't change the `ok` field.
export function createApp(facilitator: Facilitator, opts: { health?: () => object; billing?: Billing; discovery?: Discovery; limits?: FacilitatorLimits; sanctioned?: SanctionsCheck; stopped?: () => { at: number } | undefined } = {}) {
  const app = new Hono();
  const billing = opts.billing;
  const discovery = billing ? opts.discovery : undefined;
  const L = opts.limits;
  const now = L?.now ?? Date.now;
  const perIp = new RateLimiter(L?.perIpPerMinute ?? 120, 60_000, now);
  const badAuth = new RateLimiter(L?.badAuthPerIpPerMinute ?? 30, 60_000, now);
  const perKey = () => new KeyLimit(L?.settlePerKeyPerSecond ?? 10, L?.settlePerKeyPerMinute ?? 300, L?.settleMaxWaitMs ?? 0, now);
  // Separate buckets for keyed /verify (same limits): every paid request does verify + settle, one mustn't starve the other.
  const settleLimit = perKey(), verifyLimit = perKey();
  const regulars = new Regulars((shop, payer, most) => billing?.paidBy(shop, payer, most) ?? 0);
  const turnAt = (limit: KeyLimit, caller: Caller, payer: string) => limit.turn(caller.keyId, payer, regulars.take(caller.account, payer.toLowerCase()));
  // A payment that can't go through (a wrong signature, a wallet without the money) gets its answer without counting against the shop's limit.
  const looks = new RateLimiter(L?.settlePerKeyPerSecond ?? 10, 1_000, now), moreLooks = new SharedLimiter(L?.worthlessPerSecond ?? 50, now, 60);
  const emptyLately = new Map<string, number>(); // keys that were sent wallets without the money, and when last
  // /verify without a key: all such callers share a limit of their own, so that their chain reads never hold up the sellers' payments.
  const keyless = new SharedLimiter(L?.keylessVerifyPerSecond ?? 10, now);
  // The catalog has its own bucket: someone paging through it must not use up a seller server's /supported calls.
  const catalogIp = new RateLimiter(L?.discoveryPerIpPerMinute ?? 120, 60_000, now);
  // All callers together, too: a search is work for the process that settles payments.
  const catalogAll = new SharedLimiter(L?.discoveryPerSecond ?? 10, now);
  const emptySeen = (key: string) => void (emptyLately.delete(key), emptyLately.set(key, now()), capMap(emptyLately, 10_000));
  const payerOf = (body: FacilitatorRequest | null | undefined) => String((body?.paymentPayload?.payload as { authorization?: { from?: unknown } } | undefined)?.authorization?.from ?? "").slice(0, 64);
  const ipOf = (c: Context) => limitKey(L!.clientIp(c.req.raw)); // only what the limits count by
  const tooMany = (c: Context, wait: number) =>
    c.json({ error: "rate_limited", message: `rate limited: try again in ${wait} s` }, 429, { "Retry-After": String(wait) });

  // Sanctions list (`sanctioned`, on networks that have one): neither side of a payment may be on it. undefined = clean (or
  // malformed: verification says why), null = the list couldn't be read, so the payment must wait.
  const UNCHECKED = { error: "sanctions_unavailable", message: "the sanctions list can't be read right now: try again in a minute" };
  const sanctionedParty = async (body: FacilitatorRequest): Promise<{ payer: string } | undefined | null> => {
    if (!opts.sanctioned) return undefined;
    const payer = String((body.paymentPayload as { payload?: { authorization?: { from?: unknown } } }).payload?.authorization?.from ?? "");
    const both = [payer, String(body.paymentRequirements.payTo ?? "")].filter((a) => isAddress(a, { strict: false }));
    try {
      return (await Promise.all(both.map(opts.sanctioned))).some(Boolean) ? { payer } : undefined;
    } catch {
      return null;
    }
  };

  // The stop switch (shared/guard.ts). /verify refuses at once. A payment verified just before is still settled for a moment: its seller has
  // done the work, and what it costs us was known when we said yes.
  const PAUSED = { error: "paused", message: "settlements are paused for a moment while we check something: try again later" };
  const paused = (settling: boolean) => {
    const s = opts.stopped?.();
    return !!s && (!settling || now() / 1000 - s.at > SETTLES_ON_SECONDS);
  };

  // The site a payment is for, as the buyer's program passes it on from the seller's offer. It can be left out or be wrong: this only helps,
  // what holds is the payment address and the account.
  const siteOfPayment = (body: FacilitatorRequest): string | undefined => {
    try {
      return new URL(String(body.paymentPayload.resource?.url)).hostname;
    } catch {
      return undefined;
    }
  };

  // Not enough fee credit: the same answer from /verify and /settle, and a line in the seller's panel.
  const noCredit = (c: Context, caller: Caller, body: FacilitatorRequest, reason: string) => {
    billing!.settlementRejected(caller, { payTo: String(body.paymentRequirements.payTo), amount: String(body.paymentRequirements.amount), reason });
    return c.json({ error: "fee_credit_insufficient", message: `the settlement fee can't be covered: ${reason}` }, 402);
  };

  app.use("*", bodyLimit({ maxSize: MAX_BODY, onError: (c) => c.json({ error: "body too large (at most 16 KB)" }, 413) }));
  if (L) {
    // Public endpoints per IP; /settle and keyed /verify per key (below) — our own processes (internal key) count too.
    for (const path of ["/supported", "/pricing"]) {
      app.use(path, async (c, next) => {
        const wait = perIp.hit(ipOf(c));
        if (wait) return tooMany(c, wait);
        await next();
      });
    }
  }

  app.get("/", (c) =>
    c.json({
      name: "Allotr facilitator",
      endpoints: ["GET /supported", "POST /verify", "POST /settle", ...(billing ? ["GET /pricing"] : []), ...(discovery ? ["GET /discovery/resources", "GET /discovery/search"] : [])],
    }),
  );
  if (billing) app.get("/pricing", async (c) => c.json(await billing.pricing()));
  if (discovery) {
    const limited = (c: Context) => (L ? catalogIp.hit(ipOf(c)) || catalogAll.hit(ipOf(c)) : 0);
    // Listings change slowly (a probe a day): a minute of caching takes repeated searches off the database.
    // Readable from any web page too (a public read with no credentials).
    const cache = { "Cache-Control": "public, max-age=60", "Access-Control-Allow-Origin": "*" };
    app.get("/discovery/resources", (c) => {
      const wait = limited(c);
      return wait ? tooMany(c, wait) : c.json(discovery.list(c.req.query()), 200, cache);
    });
    app.get("/discovery/search", (c) => {
      const wait = limited(c);
      if (wait) return tooMany(c, wait);
      if (!c.req.query("query")?.trim()) return c.json({ error: "bad_request", message: "query is required" }, 400);
      return c.json(discovery.search(c.req.query()), 200, cache);
    });
  }
  app.get("/health", (c) => c.json({ ok: true, ...opts.health?.() }));
  // With the index on, the facilitator announces the extension it processes (spec: SupportedResponse.extensions).
  app.get("/supported", (c) => {
    const s = facilitator.supported();
    return c.json(discovery ? { ...s, extensions: [...new Set([...s.extensions, "bazaar"])] } : s);
  });

  app.post("/verify", async (c) => {
    if (paused(false)) return c.json(PAUSED, 503, { "Retry-After": "600" });
    // A valid key → per-key limits; no key or an invalid one → the public per-IP limit (verify stays open).
    const caller = c.req.header("authorization") ? billing?.authenticate(c.req.header("authorization")) : undefined;
    // No look left for this key: it goes by the key's limit alone, so that a burst waits for its turn there instead of being refused.
    const look = !!L && !!caller && !(looks.hit(caller.keyId) && moreLooks.hit(caller.keyId));
    if (L && !caller) {
      const wait = perIp.hit(ipOf(c)) || keyless.hit(ipOf(c));
      if (wait) return tooMany(c, wait);
    }
    if (billing && caller && billing.regionBlocked(caller))
      return c.json({ error: "region_blocked", message: "Allotr isn't available in the country this account is used from; see the panel" }, 403);
    const body = await readBody(c.req.raw);
    if (!body) return c.json({ error: "body must be { x402Version, paymentPayload, paymentRequirements }" }, 400);
    if (billing && caller && !billing.payToAllowed(caller, String(body.paymentRequirements.payTo ?? ""))) {
      billing.payToRejected(caller, { payTo: String(body.paymentRequirements.payTo ?? ""), amount: String(body.paymentRequirements.amount ?? "") });
      return c.json({ error: "pay_to_not_allowed", message: "this payTo address isn't among the account's allowed addresses (added in the panel)" }, 403);
    }
    if (L && caller) {
      const key = caller.keyId, last = emptyLately.get(key);
      const nothing = look ? await facilitator.worthless(body, last !== undefined && now() - last < 60_000) : null;
      if (nothing?.invalidReason === ERR.insufficientFunds) emptySeen(key);
      if (nothing) return c.json(nothing);
      const wait = await (look ? turnAt(verifyLimit, caller, payerOf(body)) : verifyLimit.turn(key, undefined)); // the signature isn't checked yet, so neither is the payer
      if (wait) return tooMany(c, wait);
    }
    if (billing?.sellerBlocked(String(body.paymentRequirements.payTo ?? ""), caller, siteOfPayment(body))) return c.json({ isValid: false, invalidReason: ERR.sellerClosed, payer: payerOf(body) });
    const listed = await sanctionedParty(body);
    if (listed === null) return c.json(UNCHECKED, 503);
    if (listed) return c.json({ isValid: false, invalidReason: ERR.addressNotAllowed, payer: listed.payer });
    // A valid payment that couldn't be settled for lack of fee credit is refused here already, not after the seller did the work.
    const [res, credit] = await Promise.all([facilitator.verify(body, caller ? { owner: ownerOf(caller) } : {}), billing && caller ? billing.hasCredit(caller, gatewayAmountOf(body), String(body.paymentRequirements.amount ?? "")) : undefined]);
    if (L && caller && res.invalidReason === ERR.insufficientFunds) emptySeen(caller.keyId);
    if (res.isValid && credit && !credit.ok) return noCredit(c, caller!, body, credit.reason);
    return c.json(res);
  });

  app.post("/settle", async (c) => {
    if (paused(true)) return c.json(PAUSED, 503, { "Retry-After": "600" });
    // Key before body: a request without a key doesn't even get to body parsing.
    // The key is looked up first (one indexed read of its hash): sellers behind a shared address (a serverless platform, a
    // NAT) must not lose their valid key's settlements because a neighbour on the same address is guessing keys.
    const caller = billing?.authenticate(c.req.header("authorization"));
    if (L && billing && !caller) {
      // Key guessing attempts are slowed down: an address already over the limit is turned away without being counted again.
      const ip = ipOf(c);
      const wait = badAuth.blocked(ip) || badAuth.hit(ip);
      if (wait) return tooMany(c, wait);
    }
    if (billing && !caller)
      return c.json(
        { error: "api_key_required", message: "settlement requires a valid API key: Authorization: Bearer alk_…" },
        401,
        { "WWW-Authenticate": 'Bearer realm="allotr-facilitator"' },
      );
    if (billing && caller && billing.regionBlocked(caller))
      return c.json({ error: "region_blocked", message: "Allotr isn't available in the country this account is used from; see the panel" }, 403);
    const body = await readBody(c.req.raw);
    if (L && caller) {
      const wait = await turnAt(settleLimit, caller, payerOf(body));
      if (wait) return tooMany(c, wait);
    }
    if (!body) return c.json({ error: "body must be { x402Version, paymentPayload, paymentRequirements }" }, 400);
    if (billing && caller && !billing.payToAllowed(caller, String(body.paymentRequirements.payTo ?? ""))) {
      billing.payToRejected(caller, { payTo: String(body.paymentRequirements.payTo ?? ""), amount: String(body.paymentRequirements.amount ?? "") });
      return c.json({ error: "pay_to_not_allowed", message: "this payTo address isn't among the account's allowed addresses (added in the panel)" }, 403);
    }

    const closed = billing?.sellerBlocked(String(body.paymentRequirements.payTo ?? ""), caller, siteOfPayment(body));
    const listed = closed ? { payer: payerOf(body) } : await sanctionedParty(body);
    if (listed === null) return c.json(UNCHECKED, 503);
    if (listed) {
      const payTo = String(body.paymentRequirements.payTo ?? "");
      if (billing && caller) billing.settlementFailed(caller, { payer: listed.payer, payTo, amount: String(body.paymentRequirements.amount ?? ""), reason: closed ? ERR.sellerClosed : ERR.addressNotAllowed });
      return c.json({ success: false, errorReason: closed ? ERR.sellerClosed : ERR.addressNotAllowed, transaction: "", network: body.paymentRequirements.network, payer: listed.payer });
    }

    // Credit: if the fee grant and debt cap aren't enough, the settlement isn't sent (no settlement whose gas it can't pay for).
    const amount = String(body.paymentRequirements.amount ?? "");
    const credit = billing && caller ? await billing.reserve(caller, gatewayAmountOf(body), amount) : undefined;
    if (credit && !credit.ok) return noCredit(c, caller!, body, credit.reason);

    try {
      // The result goes to the account that handed the payment in, whichever of its keys asks. What the sell proxy hands in for
      // that account is its own: the proxy delivers on that answer, and those sales have their own fee.
      const owner = !caller ? "keyless" : ownerOf(caller);
      const res = await facilitator.settle(body, { owner });
      // Discovery: only a payment that really settled through a seller's own key can put a route forward (never the internal key).
      let bazaar: BazaarStatus | undefined;
      if (discovery && caller && !caller.internal && res.success && res.transaction) bazaar = discovery.observe(caller.account, body, res.payer ?? "");
      if (billing && caller && res.success && isGatewayTransferId(res.transaction))
        billing.recordGateway(caller, { transferId: res.transaction, payer: res.payer ?? "", payTo: String(body.paymentRequirements.payTo), amount: res.amount ?? amount });
      else if (billing && caller && res.success && res.transaction) {
        const recorded = billing.recordSettlement(caller, {
          txHash: res.transaction as `0x${string}`,
          payer: res.payer ?? "",
          payTo: String(body.paymentRequirements.payTo),
          amount: res.amount ?? body.paymentRequirements.amount,
        });
        // Undefined: a payment that was written down before, asked for again
        if (recorded) regulars.paid(caller.account, String(res.payer ?? "").toLowerCase());
        recorded?.catch((e) => console.error("[facilitator] fee record:", e));
      } else if (billing && caller && res.errorReason === ERR.settlementPending && res.transaction)
        void billing.watchPending(caller, {
          txHash: res.transaction as `0x${string}`,
          payer: res.payer ?? "",
          payTo: String(body.paymentRequirements.payTo),
          amount: res.amount ?? body.paymentRequirements.amount,
        });
      // Not failures: settlement_pending (the transaction was sent and may still succeed), and a repeat of a check that is
      // being / was already settled (in progress / duplicate: the money moves once, settlement.succeeded covers it).
      else if (billing && caller && !res.success && !NOT_FAILED.has(res.errorReason ?? ""))
        billing.settlementFailed(caller, {
          payer: res.payer, payTo: String(body.paymentRequirements.payTo), amount: String(body.paymentRequirements.amount),
          reason: res.errorReason, transaction: res.transaction || undefined,
        });
      return bazaar ? c.json(res, 200, { "EXTENSION-RESPONSES": Buffer.from(JSON.stringify({ bazaar })).toString("base64") }) : c.json(res);
    } finally {
      credit?.ok && credit.release();
    }
  });

  app.onError((err, c) => {
    console.error("[facilitator] unexpected error:", err);
    return c.json({ error: "internal_error" }, 500);
  });

  return app;
}

/** The amount of a Circle Gateway payment (its fee is a share of it); undefined = an ordinary one, or malformed: verification says why. */
function gatewayAmountOf(body: FacilitatorRequest): bigint | undefined {
  const amount = String(body.paymentRequirements.amount ?? "");
  return isGatewayRequirement(body.paymentRequirements) && /^\d{1,30}$/.test(amount) ? BigInt(amount) : undefined;
}

// Fields that are read as text. A list or an object there isn't a payment that can be judged, and the code that reads them expects text:
// such a request would end as a fault of ours, and those raise an alarm. (Any other wrong type gets its answer from the verification.)
const TERMS = ["scheme", "network", "amount", "asset", "payTo"], EXTRA = ["name", "version", "assetTransferMethod", "paymentFlow", "verifyingContract"];
const AUTHORIZATION = ["from", "to", "value", "validAfter", "validBefore", "nonce"];
function wellFormed({ paymentPayload: p, paymentRequirements: r }: FacilitatorRequest): boolean {
  const text = (o: unknown, keys: string[]) => keys.every((k) => { const v = (o as Record<string, unknown> | null | undefined)?.[k]; return typeof v !== "object" || v === null; });
  return [r, p.accepted].every((t) => text(t, TERMS) && text(t?.extra, EXTRA)) && text(p.payload, ["signature"]) && text(p.payload?.authorization, AUTHORIZATION);
}

async function readBody(req: Request): Promise<FacilitatorRequest | null> {
  try {
    const body = (await req.json()) as FacilitatorRequest;
    return body && typeof body === "object" && body.paymentPayload && body.paymentRequirements && wellFormed(body) ? body : null;
  } catch {
    return null;
  }
}
