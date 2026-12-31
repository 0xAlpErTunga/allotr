// The panel's "Facilitator" section.
//
//   GET  /api/facilitator                 address, tariff, API keys, allowed payTo, fee grants (with the on-chain
//                                         collectable amount), debt / threshold / cap, recent fees and collections
//   POST /api/facilitator/keys            new API key: a linked wallet's `CreateApiKey` signature. The key is returned ONCE.
//                                         If the allowed payTo list is empty, the account's linked wallets are added.
//   POST /api/facilitator/keys/revoke     `RevokeApiKey` signature
//   POST /api/facilitator/pay-to          add an allowed payTo: `AddPayTo` signature
//   POST /api/facilitator/pay-to/remove   `RemovePayTo` signature
//   POST /api/facilitator/webhooks        add a webhook URL: `AddWebhook` signature (URL + events). The signing secret
//                                         (whsec_…) is returned ONCE and stored encrypted. At most 5 URLs per account.
//   POST /api/facilitator/webhooks/remove `RemoveWebhook` signature
//   POST /api/facilitator/webhooks/test   test notification (ping) — a session is enough (the URL doesn't change)
//   POST /api/facilitator/webhooks/enable re-enable an automatically disabled URL — a session is enough (the URL doesn't change)
//   POST /api/facilitator/fee-grants      link a fee grant to the account. No signature needed: the grant itself was given with the owner's
//                                         signature; the server reads it from the chain and verifies the owner is a wallet linked to this account, the agent
//                                         is the fee collector and the token is USDC (no charging your debt to someone else's grant;
//                                         a grant is linked to one account).
//   GET  /api/facilitator/routes          the account's routes in the public discovery index (state, why one isn't listed, use)
//   POST /api/facilitator/routes/hide     { id, hidden } one route, { hidden } all of them — a session is enough: it only
//                                         changes what the public catalog shows, no money or key is involved
//   POST /api/facilitator/routes/check    { id } look at the route again (after the seller fixed it) — a session is enough
//   GET  /api/facilitator/gateway          what the account's payTo addresses have at Circle (tiny payments, seller-gateway.ts)
//   POST /api/facilitator/gateway/prepare  { address } the amounts to sign for bringing that balance to the address's wallet
//   POST /api/facilitator/gateway/withdraw { address, value, maxFee, maxBlockHeight, salt, signature } signed by that address itself
// The ledger (BillingStore) is in the same file as the hosted account database; the facilitator process reads the same tables.

import type { Context, Hono } from "hono";
import { formatUnits, getAddress, isAddress, type Address } from "viem";
import {
  CHARGE_CURSOR, DEFAULT_FEE_POLICY, MAX_WEBHOOKS_PER_ACCOUNT, WEBHOOK_EVENTS, newWebhookId, newWebhookSecret, webhookUrlProblem,
  type BillingStore, type Charge, type ChargeFilter, type Credit, type FeeGrantChain, type WebhookCipher, gatewayFreeFromEnv,
} from "@allotrxyz/facilitator-app/billing";
import type { DiscoveryStore } from "@allotrxyz/facilitator-app/discovery";
import { PUBLIC_DAYS } from "@allotrxyz/facilitator-app/discovery";
import { randomBytes } from "node:crypto";
import { NETWORK, type ApiErrorCode, type ApiErrorParams } from "@allotrxyz/shared";
import type { WalletAction } from "./panel-http.ts";
import { EDGES_HELP, INSIDE_HELP, insideEdges, minuteLimiter, readEdges } from "./server.ts";
import { readWithdrawal, SELLER_GATEWAY_MIN, type SellerGateway } from "./seller-gateway.ts";

const CSV_MAX = 10_000; // rows in one CSV download
const MAX_ACTIVE_KEYS = 20; // active (not revoked) API keys per account

export type FacilitatorPanelOptions = {
  store: BillingStore;
  reader: FeeGrantChain;
  credit: Credit;
  url: string; // the facilitator URL the seller writes into their server
  discovery?: DiscoveryStore; // the facilitator's discovery index; the routes section is off without it
  gateway?: SellerGateway; // the sellers' balances at Circle (payments below 0.01 USDC); the section is off without it
  webhookCipher?: WebhookCipher; // FACILITATOR_WEBHOOK_KEY; webhooks disabled without it
};

/** Helpers from the panel core (panel-http.ts → mountPanel). */
export type PanelHelpers = {
  session: (c: Context, mutating: boolean) => { account: string };
  body: (c: Context) => Promise<Record<string, unknown>>;
  fail: (c: Context, e: unknown) => Response;
  deadlineOf: (v: unknown) => bigint;
  linkedSigner: (account: string, action: WalletAction, message: Record<string, unknown>, signer: unknown, signature: unknown, opts?: { consume?: boolean }) => Promise<Address>;
  consumeSig: (action: WalletAction, message: Record<string, unknown>) => boolean; // marks a message used; false if it was
  wallets: (account: string) => Address[];
  error: (code: ApiErrorCode, params?: ApiErrorParams, status?: number) => Error;
  now: () => number;
  log: (line: string) => void;
};

export function mountFacilitatorPanel(app: Hono<any>, h: PanelHelpers, f: FacilitatorPanelOptions) {
  // The key of an API sold without code belongs to the sell proxy (sell.ts): not shown, not counted, not revoked from here
  const keysOf = (account: string) => f.store.listKeys(account).filter((k) => !k.sell);
  const addressOf = (v: unknown) => {
    if (typeof v !== "string" || !isAddress(v, { strict: false })) throw h.error("address_invalid");
    return getAddress(v);
  };

  // Settlement list filter from the query: from/to (unix s), payTo, status (paid | unpaid).
  const chargeFilter = (c: Context): ChargeFilter => {
    const q = (k: string) => c.req.query(k) || undefined;
    const time = (k: string) => {
      const v = q(k);
      if (v === undefined) return undefined;
      if (!/^\d{1,12}$/.test(v)) throw h.error("bad_request", { detail: `${k} must be a unix time in seconds` });
      return Number(v);
    };
    const payTo = q("payTo");
    if (payTo !== undefined && !isAddress(payTo, { strict: false })) throw h.error("address_invalid");
    const status = q("status");
    if (status !== undefined && status !== "paid" && status !== "unpaid") throw h.error("bad_request", { detail: "status must be paid or unpaid" });
    return { from: time("from"), to: time("to"), payTo, status };
  };
  // Selling without code: `fee` is the whole amount owed, `share` the part of it that is our share of the sale (`shareBps`)
  const shareJson = (x: Charge) => (x.share === undefined ? {} : { share: x.share, shareBps: x.shareBps });
  const chargeJson = (x: Charge & { paid: boolean }) => ({
    txHash: x.txHash, payer: x.payer, payTo: x.payTo, amount: x.amount, fee: x.fee ?? null, createdAt: x.createdAt, paid: x.paid, ...shareJson(x),
  });

  // Settlements: filtered + paged (cursor), with the totals of everything matching the filter.
  app.get("/api/facilitator/charges", (c) => {
    try {
      const { account } = h.session(c, false);
      const filter = chargeFilter(c);
      const limit = Number(c.req.query("limit") ?? 50);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw h.error("bad_request", { detail: "limit must be 1–200" });
      const before = c.req.query("before") || undefined;
      if (before !== undefined && !CHARGE_CURSOR.test(before)) throw h.error("bad_request", { detail: "invalid cursor" });
      const page = f.store.queryCharges(account, filter, { before, limit });
      const sum = before ? undefined : f.store.chargeSummary(account, filter); // totals only with the first page
      c.header("Cache-Control", "no-store");
      return c.json({
        charges: page.charges.map(chargeJson),
        ...(page.next ? { next: page.next } : {}),
        ...(sum ? { summary: { count: sum.count, amount: sum.amount.toString(), fee: sum.fee.toString(), unpaidFee: sum.unpaidFee.toString(), feePending: sum.feePending } } : {}),
        ...(c.req.query("facets") === "1" ? { facets: { payTo: f.store.chargePayTos(account) } } : {}),
      });
    } catch (e) {
      return h.fail(c, e);
    }
  });

  // Earnings per slice of time (the panel's day, week and month views): ?at=… borders as in /history/spending, ?from&until the part
  // `by` covers (default: all of it), payTo and status as above. `by`: per API key, the only thing that tells a seller's servers
  // apart; the key of an API sold without code carries `sell`.
  app.get("/api/facilitator/charges/slices", (c) => {
    try {
      const { account } = h.session(c, false);
      const edges = readEdges(c.req.query("at"));
      if (!edges) throw h.error("bad_request", { detail: EDGES_HELP });
      const { from, to: _to, ...filter } = chargeFilter(c);
      const until = c.req.query("until");
      if (until !== undefined && !/^\d{1,12}$/.test(until)) throw h.error("bad_request", { detail: "until must be a unix time in seconds" });
      if (!insideEdges(edges, from, until === undefined ? undefined : Number(until))) throw h.error("bad_request", { detail: INSIDE_HELP });
      const r = f.store.chargeSlices(account, filter, { edges, ...(from !== undefined ? { from } : {}), ...(until !== undefined ? { until: Number(until) } : {}) });
      const keys = new Map(f.store.listKeys(account).map((k) => [k.id, k]));
      c.header("Cache-Control", "no-store");
      return c.json({
        slices: r.slices.map((x) => ({ amount: x.amount.toString(), count: x.count })),
        by: r.by.map((x) => {
          const k = keys.get(x.keyId);
          return { key: x.keyId, name: k?.name ?? null, ...(k?.sell ? { sell: true } : {}), amount: x.amount.toString(), count: x.count };
        }),
      });
    } catch (e) {
      return h.fail(c, e);
    }
  });

  // The same list as CSV (accounting), at most CSV_MAX rows, newest first. Amounts in USDC.
  // A CSV reads up to 10 000 rows; a test ping sends an HTTP request to the seller's URL: a few a minute per account
  const csvTries = minuteLimiter(10, h.now);
  const pingTries = minuteLimiter(10, h.now);
  app.get("/api/facilitator/charges.csv", (c) => {
    try {
      const { account } = h.session(c, false);
      if (csvTries(account)) throw h.error("rate_limited", {}, 429);
      const filter = chargeFilter(c);
      // A last column only for accounts that sell without code: our share of the sale, the part of allotr_fee_usdc on top of the settlement fee
      const shares = !!f.store.sellTerms(account);
      const lines = [`time_utc,tx_hash,payer,pay_to,amount_usdc,allotr_fee_usdc,fee_collected${shares ? ",sale_share_usdc" : ""}`];
      let before: string | undefined;
      for (let n = 0; n < CSV_MAX; ) {
        const page = f.store.queryCharges(account, filter, { before, limit: 500 });
        for (const x of page.charges) {
          lines.push([new Date(x.createdAt * 1000).toISOString(), x.txHash, x.payer, x.payTo, formatUnits(BigInt(x.amount), 6),
            x.fee === undefined ? "" : formatUnits(BigInt(x.fee), 6), x.paid ? "yes" : "no",
            ...(shares ? [x.share === undefined ? "" : formatUnits(BigInt(x.share), 6)] : [])].join(","));
          if (++n >= CSV_MAX) break;
        }
        if (!page.next) break;
        before = page.next;
      }
      c.header("Cache-Control", "no-store");
      c.header("Content-Type", "text/csv; charset=utf-8");
      c.header("Content-Disposition", `attachment; filename="allotr-settlements-${new Date(h.now() * 1000).toISOString().slice(0, 10)}.csv"`);
      return c.body(lines.join("\n") + "\n");
    } catch (e) {
      return h.fail(c, e);
    }
  });

  app.get("/api/facilitator", async (c) => {
    try {
      const { account } = h.session(c, false);
      const caps = await f.credit.capacities(account).catch(() => null); // the section still opens if the chain can't be read
      const debt = f.store.debt(account);
      const collections = f.store.listCollections(account, 200);
      const status = new Map(collections.map((x) => [x.id, x.status]));
      c.header("Cache-Control", "no-store");
      return c.json({
        url: f.url,
        collector: f.reader.collector,
        pricing: { multiplier: DEFAULT_FEE_POLICY.multiplierBps / 10_000, minFee: DEFAULT_FEE_POLICY.min.toString() },
        keys: keysOf(account),
        payTo: f.store.listPayTo(account),
        feeGrants: f.store.listFeeGrants(account).map((g) => ({
          grantId: g.grantId.toString(), owner: g.owner,
          collectable: caps?.find((x) => x.grant.grantId === g.grantId)?.cap.toString() ?? null,
        })),
        debt: { computed: debt.computed.toString(), uncomputed: debt.uncomputed },
        threshold: f.credit.thresholdOf(account).toString(),
        cap: f.credit.debtCap(account).toString(),
        trusted: f.credit.trusted(account),
        // The overview's latest settlements; the full, filtered list is GET /api/facilitator/charges
        charges: f.store.listCharges(account, 10).map((x) => ({
          txHash: x.txHash, payer: x.payer, payTo: x.payTo, amount: x.amount, fee: x.fee ?? null, createdAt: x.createdAt,
          paid: x.collectionId ? status.get(x.collectionId) === "success" : false, ...shareJson(x),
        })),
        // Last 7 days, counted in the database (not from a page of rows)
        week: (() => {
          const w = f.store.chargeSummary(account, { from: h.now() - 7 * 86_400 });
          return { count: w.count, amount: w.amount.toString() };
        })(),
        rejections: f.store.listRejections(account, 20),
        collections: collections.slice(0, 20).map((x) => ({
          id: x.id, grantId: x.grantId.toString(), amount: x.amount.toString(), status: x.status, txHash: x.txHash ?? null, createdAt: x.createdAt,
        })),
        webhooks: f.webhookCipher
          ? {
              events: WEBHOOK_EVENTS,
              endpoints: f.store.listWebhooks(account).map((w) => ({
                id: w.id, url: w.url, events: w.events, createdAt: w.createdAt, disabledAt: w.disabledAt ?? null, failingSince: w.failingSince ?? null,
              })),
              deliveries: f.store.listDeliveries(account, 30),
            }
          : null,
      });
    } catch (e) {
      return h.fail(c, e);
    }
  });

  app.post("/api/facilitator/keys", async (c) => {
    try {
      const { account } = h.session(c, true);
      const b = await h.body(c);
      if (typeof b.name !== "string" || !b.name.trim() || b.name.length > 64) throw h.error("key_name");
      // Active keys per account are capped (each is a row and a lookup target; a seller needs a few, one per server or stage)
      if (keysOf(account).filter((k) => !k.revokedAt).length >= MAX_ACTIVE_KEYS) throw h.error("key_limit", { max: MAX_ACTIVE_KEYS });
      const deadline = h.deadlineOf(b.deadline);
      const signer = await h.linkedSigner(account, "CreateApiKey", { account, name: b.name, deadline }, b.signer, b.signature);
      const { key, secret } = f.store.createKey(account, b.name.trim());
      // First-setup convenience: if the allowed payTo list is empty, the account's linked (signature-verified) wallets are added.
      if (!f.store.listPayTo(account).length) for (const w of h.wallets(account)) f.store.addPayTo(account, w);
      h.log(`facilitator key ${key.id} created ← account ${account} (signer ${signer})`);
      return c.json({ key, secret });
    } catch (e) {
      return h.fail(c, e);
    }
  });

  app.post("/api/facilitator/keys/revoke", async (c) => {
    try {
      const { account } = h.session(c, true);
      const b = await h.body(c);
      if (typeof b.keyId !== "string" || !/^key_[0-9a-f]{16}$/.test(b.keyId)) throw h.error("bad_request", { detail: "keyId required" });
      const deadline = h.deadlineOf(b.deadline);
      await h.linkedSigner(account, "RevokeApiKey", { account, keyId: b.keyId, deadline }, b.signer, b.signature);
      if (!keysOf(account).some((k) => k.id === b.keyId) || !f.store.revokeKey(account, b.keyId)) throw h.error("key_not_found");
      h.log(`facilitator key ${b.keyId} revoked ← account ${account}`);
      return c.json({ keys: keysOf(account) });
    } catch (e) {
      return h.fail(c, e);
    }
  });

  for (const [path, action] of [["/api/facilitator/pay-to", "AddPayTo"], ["/api/facilitator/pay-to/remove", "RemovePayTo"]] as const) {
    app.post(path, async (c) => {
      try {
        const { account } = h.session(c, true);
        const b = await h.body(c);
        const address = addressOf(b.address);
        const deadline = h.deadlineOf(b.deadline);
        await h.linkedSigner(account, action, { account, address, deadline }, b.signer, b.signature);
        if (action === "AddPayTo") f.store.addPayTo(account, address);
        else if (!f.store.removePayTo(account, address)) throw h.error("pay_to_not_listed");
        h.log(`facilitator payTo ${action === "AddPayTo" ? "+" : "−"} ${address} ← account ${account}`);
        return c.json({ payTo: f.store.listPayTo(account) });
      } catch (e) {
        return h.fail(c, e);
      }
    });
  }

  // ── Webhooks ───────────────────────────────────────────────────────────
  const webhookOf = (account: string, v: unknown) => {
    if (typeof v !== "string" || !/^wh_[0-9a-f]{16}$/.test(v)) throw h.error("bad_request", { detail: "webhookId required" });
    const w = f.store.getWebhook(v);
    if (!w || w.account !== account) throw h.error("webhook_not_found", {}, 404);
    return w;
  };
  const cipherOf = () => {
    if (!f.webhookCipher) throw h.error("webhooks_off", {}, 404);
    return f.webhookCipher;
  };

  app.post("/api/facilitator/webhooks", async (c) => {
    try {
      const cipher = cipherOf();
      const { account } = h.session(c, true);
      const b = await h.body(c);
      if (typeof b.url !== "string") throw h.error("bad_request", { detail: "url required" });
      const problem = webhookUrlProblem(b.url);
      if (problem) throw h.error("webhook_url", { problem });
      if (typeof b.events !== "string") throw h.error("bad_request", { detail: "events is required (comma-separated)" });
      const events = b.events.split(",").filter(Boolean);
      if (!events.length || new Set(events).size !== events.length || !events.every((e) => (WEBHOOK_EVENTS as readonly string[]).includes(e)))
        throw h.error("webhook_events", { events: WEBHOOK_EVENTS.join(", ") });
      if (f.store.listWebhooks(account).length >= MAX_WEBHOOKS_PER_ACCOUNT) throw h.error("webhook_max", { max: MAX_WEBHOOKS_PER_ACCOUNT });
      const deadline = h.deadlineOf(b.deadline);
      const signer = await h.linkedSigner(account, "AddWebhook", { account, url: b.url, events: b.events, deadline }, b.signer, b.signature);
      const id = newWebhookId();
      const secret = newWebhookSecret();
      f.store.addWebhook({ id, account, url: b.url, events, secretEnc: cipher.encrypt(secret, id, account), createdAt: h.now() });
      h.log(`facilitator webhook ${id} → ${new URL(b.url).host} ← account ${account} (signer ${signer})`);
      return c.json({ id, secret });
    } catch (e) {
      return h.fail(c, e);
    }
  });

  app.post("/api/facilitator/webhooks/remove", async (c) => {
    try {
      cipherOf();
      const { account } = h.session(c, true);
      const b = await h.body(c);
      const w = webhookOf(account, b.webhookId);
      const deadline = h.deadlineOf(b.deadline);
      await h.linkedSigner(account, "RemoveWebhook", { account, webhookId: w.id, deadline }, b.signer, b.signature);
      f.store.removeWebhook(account, w.id);
      h.log(`facilitator webhook ${w.id} deleted ← account ${account}`);
      return c.json({ ok: true });
    } catch (e) {
      return h.fail(c, e);
    }
  });

  app.post("/api/facilitator/webhooks/test", async (c) => {
    try {
      cipherOf();
      const { account } = h.session(c, true);
      if (pingTries(account)) throw h.error("rate_limited", {}, 429);
      const w = webhookOf(account, (await h.body(c)).webhookId);
      if (w.disabledAt) throw h.error("webhook_disabled");
      // Written to the outbox; the facilitator's delivery job sends it within a few seconds.
      const id = `evt_${randomBytes(12).toString("hex")}`;
      const body = JSON.stringify({ id, type: "ping", created: h.now(), network: NETWORK, data: { message: "Allotr webhook test" } }); // same format as facilitator events
      f.store.enqueueEvent({ id, account, type: "ping", body }, w.id);
      return c.json({ eventId: id });
    } catch (e) {
      return h.fail(c, e);
    }
  });

  app.post("/api/facilitator/webhooks/enable", async (c) => {
    try {
      cipherOf();
      const { account } = h.session(c, true);
      const w = webhookOf(account, (await h.body(c)).webhookId);
      f.store.enableWebhook(account, w.id);
      return c.json({ ok: true });
    } catch (e) {
      return h.fail(c, e);
    }
  });

  // ----- discovery index: what agents can find of this account's routes
  const index = () => {
    if (!f.discovery) throw h.error("bad_request", { detail: "the discovery index is off on this server" }, 404);
    return f.discovery;
  };
  const routeId = (v: unknown) => {
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) throw h.error("bad_request", { detail: "id must be a route number" });
    return v;
  };
  const routesOf = (d: DiscoveryStore, account: string) => {
    const rows = d.listForAccount(account);
    const now = h.now();
    const quality = d.quality(rows.map((r) => r.id), Math.floor(now / 86_400) - 29);
    return {
      hiddenAll: d.accountHidden(account),
      publicDays: PUBLIC_DAYS,
      routes: rows.map((r) => ({
        id: r.id, method: r.method, resource: r.resource, hidden: r.hidden,
        // stale: nobody paid for it lately, so it's neither shown nor looked at until the next payment
        state: r.lastPaid < now - PUBLIC_DAYS * 86_400 ? "stale" : r.state,
        price: r.listing?.amount ?? null, serviceName: r.listing?.serviceName ?? null, description: r.listing?.description ?? null,
        calls: quality.get(r.id)?.calls ?? 0, payers: quality.get(r.id)?.payers ?? 0,
        lastPaid: r.lastPaid, lastCheck: r.lastProbe ?? null, problem: r.probeError ?? null,
      })),
    };
  };

  app.get("/api/facilitator/routes", (c) => {
    try {
      const { account } = h.session(c, false);
      c.header("Cache-Control", "no-store");
      return c.json(routesOf(index(), account));
    } catch (e) {
      return h.fail(c, e);
    }
  });

  app.post("/api/facilitator/routes/hide", async (c) => {
    try {
      const { account } = h.session(c, true);
      const d = index();
      const b = await h.body(c);
      if (typeof b.hidden !== "boolean") throw h.error("bad_request", { detail: "hidden must be true or false" });
      if (b.id === undefined) d.setAccountHidden(account, b.hidden);
      else if (!d.setHidden(account, routeId(b.id), b.hidden)) throw h.error("bad_request", { detail: "no such route in this account" }, 404);
      return c.json(routesOf(d, account));
    } catch (e) {
      return h.fail(c, e);
    }
  });

  const checkTries = minuteLimiter(10, h.now);
  app.post("/api/facilitator/routes/check", async (c) => {
    try {
      const { account } = h.session(c, true);
      const d = index();
      if (checkTries(account)) throw h.error("rate_limited", {}, 429);
      if (!d.requeue(account, routeId((await h.body(c)).id))) throw h.error("bad_request", { detail: "no such route in this account" }, 404);
      return c.json(routesOf(d, account));
    } catch (e) {
      return h.fail(c, e);
    }
  });

  // ----- balances at Circle Gateway
  const gateway = () => {
    if (!f.gateway) throw h.error("bad_request", { detail: "Circle Gateway is off on this server" }, 404);
    return f.gateway;
  };
  // Also addresses that aren't on the list any more but were paid once: their balance is still there
  const payToOf = (account: string) =>
    [...new Set([...f.store.listPayTo(account), ...f.store.chargePayTos(account), ...h.wallets(account)].filter((a) => isAddress(a, { strict: false })).map((a) => getAddress(a)))].slice(0, 25);
  const gatewayReads = minuteLimiter(30, h.now);
  const gatewayTries = minuteLimiter(6, h.now);

  app.get("/api/facilitator/gateway", async (c) => {
    try {
      const { account } = h.session(c, false);
      const g = gateway();
      if (gatewayReads(account)) throw h.error("rate_limited", {}, 429);
      const rows = await g.balances(payToOf(account));
      c.header("Cache-Control", "no-store");
      return c.json({
        min: SELLER_GATEWAY_MIN.toString(), ...(gatewayFreeFromEnv() && { free: true }),
        balances: rows.filter((r) => r.amount || r.pending).map((r) => ({ address: r.address, amount: r.amount!.toString(), pending: r.pending.toString() })),
        unread: rows.some((r) => r.amount === null),
      });
    } catch (e) {
      return h.fail(c, e);
    }
  });

  app.post("/api/facilitator/gateway/prepare", async (c) => {
    try {
      const { account } = h.session(c, true);
      const g = gateway();
      if (gatewayTries(account)) throw h.error("rate_limited", {}, 429);
      const address = addressOf((await h.body(c)).address);
      if (!payToOf(account).includes(address)) throw h.error("pay_to_not_listed");
      const w = await g.prepare(address);
      return c.json({ value: w.value.toString(), maxFee: w.maxFee.toString(), maxBlockHeight: w.maxBlockHeight.toString(), salt: w.salt });
    } catch (e) {
      return h.fail(c, e);
    }
  });

  app.post("/api/facilitator/gateway/withdraw", async (c) => {
    try {
      const { account } = h.session(c, true);
      const g = gateway();
      if (gatewayTries(account)) throw h.error("rate_limited", {}, 429);
      const b = readWithdrawal(await h.body(c));
      if (!b) throw h.error("bad_request", { detail: "body must be { address, value, maxFee, maxBlockHeight, salt, signature }" });
      if (!payToOf(account).includes(b.address)) throw h.error("pay_to_not_listed");
      const r = await g.withdraw(b.address, b.w, b.signature);
      return c.json(r.status === "done" ? { status: r.status, amount: r.amount.toString(), fee: r.fee.toString(), txHash: r.txHash ?? null } : r);
    } catch (e) {
      return h.fail(c, e);
    }
  });

  app.post("/api/facilitator/fee-grants", async (c) => {
    try {
      const { account } = h.session(c, true);
      const b = await h.body(c);
      if (typeof b.grantId !== "string" || !/^[1-9][0-9]{0,30}$/.test(b.grantId)) throw h.error("bad_request", { detail: "grantId required" });
      const id = BigInt(b.grantId);
      const g = await f.reader.grant(id);
      if (!g) throw h.error("fee_grant_missing", { id: String(id) });
      if (getAddress(g.agent) !== getAddress(f.reader.collector)) throw h.error("fee_grant_agent", { id: String(id) });
      if (getAddress(g.token) !== getAddress(f.reader.usdc)) throw h.error("fee_grant_token", { id: String(id) });
      if (g.revoked || g.expiry < h.now()) throw h.error("fee_grant_dead", { id: String(id) });
      if (!h.wallets(account).includes(getAddress(g.owner))) throw h.error("fee_grant_owner", { id: String(id), owner: g.owner });
      if (!f.store.addFeeGrant(account, id, getAddress(g.owner))) throw h.error("fee_grant_taken", { id: String(id) }, 409);
      f.credit.invalidate(account);
      h.log(`facilitator fee grant #${id} (owner ${g.owner}) → account ${account}`);
      return c.json({ ok: true });
    } catch (e) {
      return h.fail(c, e);
    }
  });
}


