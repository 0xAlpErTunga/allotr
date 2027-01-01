// Panel endpoints for selling without code (sell.ts), the admin's review, and the two internal endpoints of the sell proxy.
//
//   GET  /api/sell               the seller's page: their API, its state, warnings on it, sales per month, what a sale costs
//   POST /api/sell/prove         { host, how: "file" | "dns" }   is the API's address theirs?
//   POST /api/sell/test          { host, upstreamPath, place, secret, method?, params }   one real call to a proven address; the key isn't kept
//   POST /api/sell/publish       { listing, secret?, signer, signature, deadline }   `PublishApi`
//   POST /api/sell/price         { path, price, … }   `SetApiPrice`
//   POST /api/sell/secret        { secret, … }        `SetApiSecret`
//   POST /api/sell/pause|resume  `SetApiSelling`      POST /api/sell/delete   `DeleteApi`
//   GET  /api/admin/sell         every listing (admins only, 404 to everyone else)
//   POST /api/admin/sell/review  { id, digest, action: "approve" | "stop", introRate, note, … }   `ReviewApi`, an admin's wallet
//   POST /api/admin/sell/try     { id, path }   what the endpoint answers right now (admins only; the proxy makes the call)
//   POST /api/admin/sell/hold    { id }   off sale at once, without a signature (admins only; back on sale only with ReviewApi)
//   GET  /internal/sell/feed     what the proxy may sell; POST /internal/sell/usage   its counters (Bearer SELL_INTERNAL_KEY)
//
// A panel session alone changes nothing that matters (an admin's can stop sales, not start them): every other change is a message signed by a linked wallet, used once, with a
// deadline. The key itself is never in an answer, a log line or the signed message.

import type { Context, Hono } from "hono";
import { ApiError } from "@allotrxyz/shared";
import { DEFAULT_FEE_POLICY, gatewayFreeFromEnv } from "@allotrxyz/facilitator-app/billing";
import { listingDigest, MAX_PRICE, placeText, priceText, publishMessage, readPrice } from "@allotrxyz/sell-proxy/listing";
import { isUrgent } from "@allotrxyz/sell-proxy/scan";
import { sameSecret } from "./oauth.ts";
import { minuteLimiter } from "./server.ts";
import type { PanelHelpers } from "./facilitator-panel.ts";
import type { WalletAction } from "./panel-http.ts";
import { openFlags } from "./directory-panel.ts";
import type { Reputation } from "./reputation.ts";
import { SellService, stateOf, type SeenFlag, type SellApi } from "./sell.ts";

const MAX_SECRET_TESTS = 10; // test calls and publishes a minute per account: each makes our server call the seller's
const MAX_NOTE = 300;

export function mountSellPanel(app: Hono<any>, h: PanelHelpers & { isAdmin: (account: string) => boolean }, sell: SellService, rep?: Reputation) {
  const slow = minuteLimiter(MAX_SECRET_TESTS, h.now);
  const mutating = (c: Context) => h.session(c, true).account;

  /** Everything about an API except its keys. */
  const apiJson = (a: SellApi) => ({
    id: a.id, state: stateOf(a), listing: a.listing, address: sell.addressOf(a.listing.slug), proof: a.proof, provenAt: a.provenAt, paused: a.paused,
    review: a.review, reviewNote: a.reviewNote, suspended: a.suspended, hasKey: a.listing.routes.every((r) => !!a.secrets[r.path]), warnings: a.warnings,
    problem: a.problem ? { why: a.problem, at: a.problemAt } : null, publishedAt: a.publishedAt,
  });
  const mine = (account: string) => {
    const a = sell.store.get(account);
    return a ? apiJson(a) : null;
  };

  /** Checks a linked wallet's signature; the returned function uses it up, right before the change is written. */
  const signed = async (account: string, action: WalletAction, message: Record<string, unknown>, b: Record<string, unknown>) => {
    const signer = await h.linkedSigner(account, action, message, b.signer, b.signature, { consume: false });
    return {
      record: JSON.stringify({ action, message, signer, signature: b.signature }, (_, v) => (typeof v === "bigint" ? v.toString() : (v as unknown))),
      use: () => {
        if (!h.consumeSig(action, message)) throw h.error("signature_used");
      },
    };
  };
  const route = (path: string, work: (account: string, b: Record<string, unknown>) => Promise<unknown>) =>
    app.post(path, async (c) => {
      try {
        const account = mutating(c);
        return c.json(await work(account, await h.body(c)));
      } catch (e) {
        return h.fail(c, e);
      }
    });
  const known = (account: string): SellApi => {
    const a = sell.store.get(account);
    if (!a) throw h.error("sell_state", {}, 409);
    return a;
  };

  app.get("/api/sell", async (c) => {
    try {
      const { account } = h.session(c, false);
      const recent = sell.billing.feeStats(h.now() - 7 * 86_400);
      c.header("Cache-Control", "no-store");
      return c.json({
        base: sell.base, api: mine(account), slug: sell.nameOf(account)?.slug ?? null, slugKept: sell.nameOf(account)?.kept ?? false,
        proven: sell.store.proven(account).map((p) => ({ host: p.host, proof: p.proof })),
        payTo: sell.billing.listPayTo(account), feeGrant: sell.billing.listFeeGrants(account).length > 0,
        // Warnings on their address (POST /api/sellers/appeal). The purchases only for the selling address: the payment address may also be used elsewhere
        flags: rep ? openFlags(rep, sell.flaggable(account).map((x) => ({ ...x, evidence: x.kind === "host" }))) : [],
        months: sell.store.months(account), terms: sell.terms(account), largestSale: (await sell.largestSale(account))?.toString() ?? null,
        // The ordinary settlement fee: at least `min`, usually about `usual` (last 7 days)
        settlementFee: { min: DEFAULT_FEE_POLICY.min.toString(), usual: (recent.count ? recent.total / BigInt(recent.count) : DEFAULT_FEE_POLICY.min).toString() },
        priceRange: { min: sell.minPrice.toString(), max: MAX_PRICE.toString() },
        gateway: sell.gateway, // prices below 0.01 USDC can also be paid through Circle: no settlement fee
        gatewayFree: gatewayFreeFromEnv(), // and no share either
      });
    } catch (e) {
      return h.fail(c, e);
    }
  });

  route("/api/sell/prove", async (account, b) => {
    if (slow(account)) throw h.error("rate_limited", {}, 429);
    return { proven: await sell.prove(account, b.host, b.how), api: mine(account) };
  });
  route("/api/sell/test", async (account, b) => {
    if (slow(account)) throw h.error("rate_limited", {}, 429);
    return sell.test(account, b);
  });
  route("/api/sell/publish", async (account, b) => {
    if (slow(account)) throw h.error("rate_limited", {}, 429);
    const { listing } = sell.prepare(account, b.listing);
    const message = publishMessage({ account, address: sell.addressOf(listing.slug), listing, deadline: h.deadlineOf(b.deadline) });
    const s = await signed(account, "PublishApi", message, b);
    return { api: apiJson(await sell.publish(account, b.listing, b.secret, s.use, s.record)) };
  });
  route("/api/sell/price", async (account, b) => {
    const a = known(account);
    const path = typeof b.path === "string" ? b.path : "";
    const price = readPrice(b.price, sell.minPrice);
    await sell.checkTiny(a.listing.payTo, [price]);
    const message = { account, address: sell.addressOf(a.listing.slug), price: priceText({ ...a.listing.routes.find((r) => r.path === path), path, price }), deadline: h.deadlineOf(b.deadline) };
    const s = await signed(account, "SetApiPrice", message, b);
    return { api: apiJson(sell.setPrice(account, path, b.price, s.use)) };
  });
  route("/api/sell/secret", async (account, b) => {
    if (slow(account)) throw h.error("rate_limited", {}, 429);
    const a = known(account);
    const message = { account, upstream: a.listing.host, sentIn: placeText(a.listing.place), deadline: h.deadlineOf(b.deadline) };
    const s = await signed(account, "SetApiSecret", message, b);
    return { api: apiJson(await sell.setSecret(account, b.secret, s.use)) };
  });
  for (const [path, selling] of [["/api/sell/pause", false], ["/api/sell/resume", true]] as const)
    route(path, async (account, b) => {
      const s = await signed(account, "SetApiSelling", { account, address: sell.addressOf(known(account).listing.slug), selling, deadline: h.deadlineOf(b.deadline) }, b);
      return { api: apiJson(sell.setSelling(account, selling, s.use)) };
    });
  route("/api/sell/delete", async (account, b) => {
    const s = await signed(account, "DeleteApi", { account, address: sell.addressOf(known(account).listing.slug), deadline: h.deadlineOf(b.deadline) }, b);
    sell.remove(account, s.use);
    return { api: mine(account) };
  });

  // ── Admin ──
  const adminOnly = (account: string) => {
    if (!h.isAdmin(account)) throw h.error("bad_request", { detail: "not found" }, 404);
  };
  const adminJson = () => {
    const alike = sell.alikes();
    return sell.store.all().map((a) => ({ ...apiJson(a), account: a.account, digest: listingDigest(a.listing), reviewedAt: a.reviewedAt, closed: sell.closed(a), terms: sell.terms(a.account), past: sell.store.past(a.listing), alike: a.review === "pending" ? (alike(a)?.known ?? null) : null, flags: sell.store.flags(a.id).map((f) => ({ ...f, urgent: isUrgent(f.word) })), months: sell.store.months(a.account, 2) }));
  };
  app.get("/api/admin/sell", (c) => {
    try {
      adminOnly(h.session(c, false).account);
      c.header("Cache-Control", "no-store");
      return c.json({ apis: adminJson() });
    } catch (e) {
      return h.fail(c, e);
    }
  });
  route("/api/admin/sell/try", async (account, b) => {
    adminOnly(account);
    if (slow(account)) throw h.error("rate_limited", {}, 429);
    return sell.tryOut(b.id, b.path, `admin ${account}`);
  });
  route("/api/admin/sell/hold", async (account, b) => {
    adminOnly(account);
    sell.hold(b.id, account);
    return { apis: adminJson() };
  });
  route("/api/admin/sell/review", async (account, b) => {
    adminOnly(account);
    const { id, digest, action, introRate } = b;
    const note = typeof b.note === "string" ? b.note.trim() : "";
    if (typeof id !== "string" || typeof digest !== "string" || !/^0x[0-9a-f]{64}$/.test(digest) || (action !== "approve" && action !== "stop") || typeof introRate !== "boolean" || note.length > MAX_NOTE)
      throw h.error("bad_request", { detail: "id, digest, action, introRate and a short note required" });
    const seen = (Array.isArray(b.seen) ? (b.seen as Partial<SeenFlag>[]).slice(0, 200) : [])
      .filter((f): f is SeenFlag => typeof f?.path === "string" && typeof f.word === "string" && Number.isSafeInteger(f.lastAt));
    const s = await signed(account, "ReviewApi", { api: id, details: digest, action, introRate, note, deadline: h.deadlineOf(b.deadline) }, b);
    sell.review(id, digest, action, introRate, note, s.use, seen);
    return { apis: adminJson() };
  });
}

/**
 * The proxy's side: a list with nothing readable in it out, counters in. Anyone else gets a plain 404. `outside`: with the proxy
 * on the same machine, a request that came in through the public address is refused whatever it carries.
 */
export function mountSellInternal(app: Hono<any>, sell: SellService, key: string, log: (line: string) => void, outside: (c: Context) => boolean = () => false) {
  if (key.length < 32) throw new Error("SELL_INTERNAL_KEY must be at least 32 characters");
  const refused = (c: Context) => (!outside(c) && sameSecret(c.req.header("authorization"), `Bearer ${key}`) ? undefined : c.json({ error: "not found" }, 404));
  app.get("/internal/sell/feed", (c) => {
    const no = refused(c);
    if (no) return no;
    const feed = sell.feed();
    const tag = `"${feed.version}"`;
    c.header("Cache-Control", "no-store");
    c.header("ETag", tag);
    return c.req.header("if-none-match") === tag ? c.body(null, 304) : c.json(feed);
  });
  app.post("/internal/sell/usage", async (c) => {
    const no = refused(c);
    if (no) return no;
    try {
      sell.takeReport(((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>);
      return c.json({ ok: true });
    } catch (e) {
      if (e instanceof ApiError) return c.json({ error: e.message }, 400);
      log(`sell: a report couldn't be stored: ${(e as Error).message}`);
      return c.json({ error: "couldn't be stored" }, 500);
    }
  });
}
