// Webhooks (F5): encryption, signature, URL check, outbox, delivery/retry, where events originate.
// No chain or network access: fake chain, fake sender (no real HTTPS).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { Hex } from "viem";
import { createFacilitator, MemorySettlementStore } from "@allotrxyz/facilitator";
import { createApp } from "../src/app.ts";
import {
  BillingStore, RETRY_DELAYS, checkFeeGrantsLow, createBilling, createWebhooks, ethUsdSource, httpsWebhookSender, newWebhookId,
  newWebhookSecret, signWebhook, webhookCipher, webhookUrlProblem, type GasReceipt, type WebhookSender,
} from "../src/billing/index.ts";
import { publicLookup } from "../src/billing/webhooks.ts";
import { FakeChain, FakeWriter, fixture, networks, now } from "../../../packages/facilitator/test/helpers.ts";

const KEY = "0x" + "11".repeat(32);
const REAL: GasReceipt = { status: "success", gasUsed: 85_684n, effectiveGasPrice: 6_000_000n, l1Fee: 11_582_101_205n };
const ETH_USD = 166_810_000_000n;

type Sent = { url: string; body: string; headers: Record<string, string> };

function setup(o: { result?: (n: number) => { ok: boolean; status?: number; error?: string }; events?: string[] } = {}) {
  let t = 1_800_000_000_000;
  const clock = { now: () => t, advance: (ms: number) => (t += ms) };
  const store = new BillingStore(":memory:", { now: () => Math.floor(t / 1000) });
  const cipher = webhookCipher(KEY);
  const sent: Sent[] = [];
  const send: WebhookSender = async (url, body, headers) => {
    sent.push({ url, body, headers });
    return o.result?.(sent.length) ?? { ok: true, status: 200 };
  };
  const webhooks = createWebhooks({ store, cipher, send, network: "eip155:84532", now: clock.now, log: () => {} });
  const id = newWebhookId();
  const secret = newWebhookSecret();
  store.addWebhook({ id, account: "acc1", url: "https://magaza.example/hook", events: o.events ?? ["settlement.succeeded", "settlement.failed", "settlement.rejected", "fees.collected", "fee_grant.low"], secretEnc: cipher.encrypt(secret, id, "acc1"), createdAt: Math.floor(t / 1000) });
  return { store, cipher, webhooks, sent, id, secret, clock };
}

// ── Secret, signature, URL ───────────────────────────────────────────────

test("secret encryption: decrypts back; another endpoint/account or another key can't decrypt; the key must be 32 bytes", () => {
  const c = webhookCipher(KEY);
  const enc = c.encrypt("whsec_x", "wh_1", "acc1");
  assert.equal(c.decrypt(enc, "wh_1", "acc1"), "whsec_x");
  assert.ok(!enc.includes("whsec_x"));
  assert.notEqual(c.encrypt("whsec_x", "wh_1", "acc1"), enc); // random IV
  assert.throws(() => c.decrypt(enc, "wh_2", "acc1")); // AAD: can't be moved to another endpoint
  assert.throws(() => c.decrypt(enc, "wh_1", "acc2"));
  assert.throws(() => webhookCipher("0x" + "22".repeat(32)).decrypt(enc, "wh_1", "acc1"));
  assert.throws(() => webhookCipher("abcd"), /32 bytes/);
  assert.match(newWebhookSecret(), /^whsec_[A-Za-z0-9_-]{43}$/);
});

test("signature: t=…,v1=HMAC-SHA256(secret, t.body) — the format the seller verifies", () => {
  const h = signWebhook("whsec_s", 1795000000, '{"a":1}');
  const expected = createHmac("sha256", "whsec_s").update('1795000000.{"a":1}').digest("hex");
  assert.equal(h, `t=1795000000,v1=${expected}`);
});

test("URL check: https only; username/password, #, local and private addresses are rejected", () => {
  assert.equal(webhookUrlProblem("https://magaza.example/hook?x=1"), null);
  assert.equal(webhookUrlProblem("https://8.8.8.8/hook"), null);
  for (const bad of [
    "http://magaza.example/hook", "https://u:p@magaza.example/", "https://magaza.example/#x", "https://localhost/hook",
    "https://a.localhost/", "https://printer.local/", "https://intranet/", "https://127.0.0.1/", "https://10.1.2.3/",
    "https://169.254.169.254/latest", "https://[::1]/", "https://[fd00::1]/", "ftp://x.example/", "not-a-url",
  ]) assert.ok(webhookUrlProblem(bad), bad);
});

test("sender: the DNS lookup at connect time rejects a name resolving to a private address (no DNS rebinding); no request to an invalid URL", async () => {
  // localhost resolves to 127.0.0.1 / ::1 without going to the network: even if a domain that looked valid at registration later
  // points to an internal address, no connection is made.
  const err = await new Promise<NodeJS.ErrnoException | null>((resolve) => publicLookup("localhost", {}, (e) => resolve(e)));
  assert.equal(err?.code, "EPRIVATE");
  const r = await httpsWebhookSender({ timeoutMs: 2000 })("https://127.0.0.1/hook", "{}", {});
  assert.deepEqual(r, { ok: false, error: "invalid URL" });
});

// ── Outbox and delivery ──────────────────────────────────────────────────

test("delivery: signed POST, headers, body with the event id; 2xx → delivered, not sent again next round", async () => {
  const s = setup();
  const id = s.webhooks.emit("acc1", "settlement.failed", { payTo: "0xabc", amount: "1" });
  assert.match(id!, /^evt_[0-9a-f]{24}$/);
  assert.equal(await s.webhooks.deliver(), 1);
  const m = s.sent[0]!;
  assert.equal(m.url, "https://magaza.example/hook");
  const body = JSON.parse(m.body) as { id: string; type: string; created: number; network: string; data: { amount: string } };
  assert.deepEqual([body.id, body.type, body.network, body.data.amount], [id, "settlement.failed", "eip155:84532", "1"]);
  assert.equal(m.headers["allotr-event-id"], id);
  assert.equal(m.headers["allotr-event-type"], "settlement.failed");
  const t = Math.floor(s.clock.now() / 1000);
  assert.equal(m.headers["allotr-signature"], signWebhook(s.secret, t, m.body));
  assert.equal(s.store.listDeliveries("acc1")[0]!.status, "success");
  assert.equal(await s.webhooks.deliver(), 0);
});

test("fairness: one endpoint's backlog doesn't take a whole round; a slow URL holds only its own worker; a failing one gets a short timeout", async () => {
  let t = 1_800_000_000_000;
  const store = new BillingStore(":memory:", { now: () => Math.floor(t / 1000) });
  const cipher = webhookCipher(KEY);
  const sent: { url: string; timeoutMs?: number }[] = [];
  let slowRelease!: () => void;
  const slowGate = new Promise<void>((r) => (slowRelease = r));
  const send: WebhookSender = async (url, _body, _headers, opts) => {
    sent.push({ url, timeoutMs: opts?.timeoutMs });
    if (url.includes("slow")) await slowGate;
    return url.includes("down") ? { ok: false, error: "HTTP 500" } : { ok: true, status: 200 };
  };
  const webhooks = createWebhooks({ store, cipher, send, now: () => t, log: () => {} });
  const add = (account: string, url: string) => {
    const id = newWebhookId();
    store.addWebhook({ id, account, url, events: ["settlement.failed"], secretEnc: cipher.encrypt(newWebhookSecret(), id, account), createdAt: Math.floor(t / 1000) });
  };
  add("busy", "https://busy.example/hook");
  add("quiet", "https://quiet.example/hook");
  for (let i = 0; i < 30; i++) webhooks.emit("busy", "settlement.failed", { i });
  webhooks.emit("quiet", "settlement.failed", {});
  // A healthy endpoint's backlog is worked off in the same run (10 per round), and quiet's one goes out in the first round.
  assert.equal(await webhooks.deliver(), 31);
  assert.ok(sent.slice(0, 11).some((x) => x.url.includes("quiet")));
  assert.equal(store.dueDeliveries().length, 0);

  // A slow endpoint doesn't stop the others from being delivered in the meantime.
  add("slowacc", "https://slow.example/hook");
  webhooks.emit("slowacc", "settlement.failed", {});
  webhooks.emit("quiet", "settlement.failed", {});
  sent.length = 0;
  const round = webhooks.deliver();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(sent.some((x) => x.url.includes("quiet")), "quiet delivered while slow is pending");
  slowRelease();
  await round;

  // An endpoint that failed last time gets the short timeout.
  add("downacc", "https://down.example/hook");
  webhooks.emit("downacc", "settlement.failed", {});
  sent.length = 0;
  await webhooks.deliver();
  assert.equal(sent.find((x) => x.url.includes("down"))!.timeoutMs, undefined);
  t += 31_000;
  sent.length = 0;
  await webhooks.deliver();
  assert.equal(sent.find((x) => x.url.includes("down"))!.timeoutMs, 3_000);
});

test("fairness: every account's first delivery is due before anyone's second", () => {
  let t = 1_800_000_000;
  const store = new BillingStore(":memory:", { now: () => t });
  const webhooks = createWebhooks({ store, cipher: webhookCipher(KEY), send: async () => ({ ok: true, status: 200 }), now: () => t * 1000, log: () => {} });
  for (const a of ["a", "b", "late"]) {
    const id = newWebhookId();
    store.addWebhook({ id, account: a, url: `https://${a}.example/hook`, events: ["settlement.failed"], secretEnc: webhookCipher(KEY).encrypt(newWebhookSecret(), id, a), createdAt: t });
  }
  for (let i = 0; i < 20; i++) for (const a of ["a", "b"]) webhooks.emit(a, "settlement.failed", { i });
  t += 60;
  webhooks.emit("late", "settlement.failed", {});
  assert.deepEqual(store.dueDeliveries(3).map((d) => d.account).sort(), ["a", "b", "late"]);
});

test("delivery: an unsubscribed event and another account's event aren't sent; without a subscribed endpoint the event isn't written at all", async () => {
  const s = setup({ events: ["fees.collected"] });
  assert.equal(s.webhooks.emit("acc1", "settlement.failed", {}), undefined);
  assert.equal(s.webhooks.emit("acc2", "fees.collected", {}), undefined);
  assert.ok(s.webhooks.emit("acc1", "fees.collected", {}));
  await s.webhooks.deliver();
  assert.equal(s.sent.length, 1);
});

test("retry: non-2xx and errors are retried with growing waits; same body, new signature time; gives up after the last wait (12 h): 9 attempts over ~23 h", async () => {
  const s = setup({ result: () => ({ ok: false, status: 500, error: "HTTP 500" }) });
  s.webhooks.emit("acc1", "settlement.failed", {});
  await s.webhooks.deliver();
  assert.equal(s.sent.length, 1);
  await s.webhooks.deliver(); // not due yet
  assert.equal(s.sent.length, 1);
  for (let i = 0; i < RETRY_DELAYS.length; i++) {
    s.clock.advance(RETRY_DELAYS[i]! * 1000);
    await s.webhooks.deliver();
  }
  assert.equal(s.sent.length, RETRY_DELAYS.length + 1);
  assert.ok(RETRY_DELAYS.reduce((a, b) => a + b, 0) > 22 * 3600); // the window is about a day
  assert.ok(s.sent.every((x) => x.body === s.sent[0]!.body));
  assert.notEqual(s.sent[0]!.headers["allotr-signature"], s.sent[1]!.headers["allotr-signature"]);
  const d = s.store.listDeliveries("acc1")[0]!;
  assert.deepEqual([d.status, d.attempts, d.lastStatus], ["failed", RETRY_DELAYS.length + 1, 500]);
  s.clock.advance(86_400_000);
  await s.webhooks.deliver();
  assert.equal(s.sent.length, RETRY_DELAYS.length + 1);
});

test("an endpoint that can't receive for 3 days is disabled; once re-enabled in the panel new events go again; a successful delivery resets the counter", async () => {
  let fail = true;
  const s = setup({ result: () => (fail ? { ok: false, error: "connection refused" } : { ok: true, status: 204 }) });
  for (let day = 0; day < 4; day++) {
    s.webhooks.emit("acc1", "settlement.failed", { day });
    await s.webhooks.deliver();
    s.clock.advance(86_400_000);
    await s.webhooks.deliver();
  }
  const ep = s.store.getWebhook(s.id)!;
  assert.ok(ep.disabledAt);
  assert.ok(s.store.listDeliveries("acc1").every((d) => d.status === "failed"));
  assert.equal(s.webhooks.emit("acc1", "settlement.failed", {}), undefined); // no event written for a disabled endpoint

  assert.ok(s.store.enableWebhook("acc1", s.id));
  fail = false;
  s.webhooks.emit("acc1", "settlement.failed", {});
  await s.webhooks.deliver();
  assert.equal(s.store.listDeliveries("acc1")[0]!.status, "success");
  assert.equal(s.store.getWebhook(s.id)!.failingSince, undefined);
});

test("a test notification (ping) goes only to the chosen endpoint, regardless of subscriptions", async () => {
  const s = setup({ events: ["fees.collected"] });
  const other = newWebhookId();
  s.store.addWebhook({ id: other, account: "acc1", url: "https://diger.example/", events: ["fees.collected"], secretEnc: s.cipher.encrypt("whsec_o", other, "acc1"), createdAt: 0 });
  assert.ok(s.webhooks.ping("acc1", s.id));
  await s.webhooks.deliver();
  assert.deepEqual(s.sent.map((x) => x.url), ["https://magaza.example/hook"]);
  assert.equal(s.webhooks.ping("acc2", s.id), undefined); // another account's endpoint
});

test("a deleted endpoint's pending deliveries are dropped; an undecryptable secret (key changed) counts the delivery as failed", async () => {
  const s = setup();
  s.webhooks.emit("acc1", "settlement.failed", {});
  assert.ok(s.store.removeWebhook("acc1", s.id));
  assert.equal(await s.webhooks.deliver(), 0);

  const s2 = setup();
  const wrong = createWebhooks({ store: s2.store, cipher: webhookCipher("0x" + "33".repeat(32)), send: async () => ({ ok: true }), now: s2.clock.now, log: () => {} });
  wrong.emit("acc1", "settlement.failed", {});
  await wrong.deliver();
  assert.equal(s2.store.listDeliveries("acc1")[0]!.status, "failed");
});

test("retention: finished events older than 30 days are deleted, pending ones stay", async () => {
  const s = setup();
  s.webhooks.emit("acc1", "settlement.failed", {});
  await s.webhooks.deliver();
  s.clock.advance(31 * 86_400_000);
  assert.equal(s.webhooks.prune(), 1);
  assert.equal(s.store.listDeliveries("acc1").length, 0);
});

// ── Where events originate ───────────────────────────────────────────────

function hostedWithHooks(receipt: (h: Hex) => Promise<GasReceipt | null> = async () => REAL) {
  const s = setup();
  const chain = new FakeChain();
  const writer = new FakeWriter(chain);
  const facilitator = createFacilitator({ chain, writer, store: new MemorySettlementStore(), networks, now });
  const billing = createBilling({ store: s.store, receipt, ethUsd: ethUsdSource({ fixed: ETH_USD }), webhooks: s.webhooks, now: s.clock.now, log: () => {} });
  const { secret } = s.store.createKey("acc1", "k");
  const post = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}` }, body: JSON.stringify(body) });
  return { ...s, app: createApp(facilitator, { billing }), billing, post };
}

const bodyOf = (x: Sent) => JSON.parse(x.body) as { type: string; data: Record<string, unknown> };

test("settlement.succeeded comes with the fee, once; a repeated /settle produces no second notification", async () => {
  const h = hostedWithHooks();
  const f = fixture();
  h.store.addPayTo("acc1", f.payTo);
  const req = await f.request();
  const r = (await (await h.app.request("/settle", h.post(req))).json()) as { transaction: string };
  await new Promise((x) => setImmediate(x));
  await h.app.request("/settle", h.post(req));
  await new Promise((x) => setImmediate(x));
  await h.webhooks.deliver();
  assert.equal(h.sent.length, 1);
  const e = bodyOf(h.sent[0]!);
  assert.equal(e.type, "settlement.succeeded");
  assert.equal(e.data.transaction, r.transaction.toLowerCase());
  assert.equal(e.data.amount, "10000");
  assert.equal(e.data.fee, h.store.getCharge(r.transaction as Hex)!.fee);
  assert.ok(e.data.fee);
});

test("settlement.succeeded: if the fee can't be computed within 2 minutes it goes with fee: null, and isn't sent again once computed", async () => {
  let ready = false;
  const h = hostedWithHooks(async () => (ready ? REAL : null));
  const f = fixture();
  h.store.addPayTo("acc1", f.payTo);
  await h.app.request("/settle", h.post(await f.request()));
  await new Promise((x) => setImmediate(x));
  await h.billing.processPending();
  await h.webhooks.deliver();
  assert.equal(h.sent.length, 0); // 2 min not over yet
  h.clock.advance(121_000);
  await h.billing.processPending();
  await h.webhooks.deliver();
  assert.equal(h.sent.length, 1);
  assert.equal(bodyOf(h.sent[0]!).data.fee, null);
  ready = true;
  await h.billing.processPending();
  await h.webhooks.deliver();
  assert.equal(h.sent.length, 1);
});

test("settlement.failed: invalid check; settlement.rejected: when credit is insufficient, at most one every 10 minutes", async () => {
  const h = hostedWithHooks();
  const f = fixture();
  h.store.addPayTo("acc1", f.payTo);
  const bad = await f.request({ auth: { value: "1" } }); // the signed amount doesn't match the requested one
  const r = (await (await h.app.request("/settle", h.post(bad))).json()) as { success: boolean };
  assert.equal(r.success, false);
  await h.webhooks.deliver();
  const e = bodyOf(h.sent[0]!);
  assert.equal(e.type, "settlement.failed");
  assert.equal(e.data.payTo, f.payTo);
  assert.ok(e.data.reason);

  // A credit layer that always rejects: 402 and settlement.rejected
  const s = setup();
  const chain = new FakeChain();
  const facilitator = createFacilitator({ chain, writer: new FakeWriter(chain), store: new MemorySettlementStore(), networks, now });
  const credit = { reserve: async () => ({ ok: false as const, reason: "no fee grant", limit: 0n, exposure: 0n }) } as unknown as Parameters<typeof createBilling>[0]["credit"];
  const billing = createBilling({ store: s.store, credit, receipt: async () => REAL, ethUsd: ethUsdSource({ fixed: ETH_USD }), webhooks: s.webhooks, now: s.clock.now });
  const app = createApp(facilitator, { billing });
  const { secret } = s.store.createKey("acc1", "k");
  s.store.addPayTo("acc1", f.payTo);
  const send = async () => app.request("/settle", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}` }, body: JSON.stringify(await f.request()) });
  assert.equal((await send()).status, 402);
  assert.equal((await send()).status, 402);
  await s.webhooks.deliver();
  assert.equal(s.sent.length, 1);
  assert.equal(bodyOf(s.sent[0]!).type, "settlement.rejected");
  assert.equal(bodyOf(s.sent[0]!).data.reason, "no fee grant");
  s.clock.advance(600_000);
  await send();
  await s.webhooks.deliver();
  assert.equal(s.sent.length, 2);
});

test("fees.collected: collection info; the internal key produces no events", async () => {
  const s = setup();
  s.webhooks.feesCollected({ id: "col_1", account: "acc1", grantId: 6n, amount: 2125n, status: "success", txHash: "0xabc", createdAt: 0, updatedAt: 0 }, 3);
  await s.webhooks.deliver();
  assert.deepEqual(bodyOf(s.sent[0]!).data, { collection: "col_1", grantId: "6", amount: "2125", transaction: "0xabc", charges: 3 });

  const billing = createBilling({ store: s.store, receipt: async () => REAL, ethUsd: ethUsdSource({ fixed: ETH_USD }), webhooks: s.webhooks });
  billing.settlementFailed({ account: "_internal", keyId: "internal", internal: true }, { payTo: "0x1", amount: "1" });
  billing.settlementRejected({ account: "_internal", keyId: "internal", internal: true }, { payTo: "0x1", amount: "1", reason: "x" });
  await s.webhooks.deliver();
  assert.equal(s.sent.length, 1);
});

test("fee_grant.low: once when below 2× the cap; re-armed at 3×; no chain read for an unsubscribed account", async () => {
  const s = setup();
  let total = 1_000_000n;
  const read: string[] = [];
  const run = () => checkFeeGrantsLow({
    store: s.store, webhooks: s.webhooks, debtCap: () => 100_000n,
    capacity: async (a) => (read.push(a), { total, grants: [{ grantId: 6n, cap: total }] }),
  });
  await run();
  total = 150_000n; // < 2 × tavan
  await run();
  await run();
  total = 250_000n; // between 2× and 3×: the alert stays
  await run();
  total = 300_000n; // ≥ 3×: reset
  await run();
  total = 100_000n;
  await run();
  await s.webhooks.deliver();
  assert.deepEqual(s.sent.map((x) => bodyOf(x).type), ["fee_grant.low", "fee_grant.low"]);
  assert.equal(bodyOf(s.sent[0]!).data.collectable, "150000");
  assert.ok(read.every((a) => a === "acc1"));
});

test("fee_grant.low: repeated once a day while it stays low (a nearly used-up old grant next to a new one never lets it recover)", async () => {
  const s = setup();
  const at = async (hours: number, ...caps: bigint[]) => {
    s.clock.advance(hours * 3_600_000);
    await checkFeeGrantsLow({
      store: s.store, webhooks: s.webhooks, debtCap: () => 500_000n,
      capacity: async () => ({ total: caps.reduce((t, c) => t + c, 0n), grants: caps.map((cap, i) => ({ grantId: BigInt(i + 1), cap, most: 1_000_000n })) }),
    });
    await s.webhooks.deliver();
    return s.sent.length;
  };
  assert.equal(await at(0, 400_000n), 1);
  assert.equal(await at(1, 10_000n), 1);
  assert.equal(await at(1, 10_000n, 1_000_000n), 1); // the new grant: not low, but not back above the upper line either
  assert.equal(await at(10, 10_000n, 300_000n), 1);
  assert.equal(await at(13, 10_000n, 300_000n), 2);
  assert.equal(await at(1, 10_000n, 100_000n), 2);
  assert.equal(await at(23, 10_000n, 0n), 3);
});

test("fee_grant.low: a grant of 1 USDC a day warns below half of it; without a valid or a limited one the debt cap decides", async () => {
  const s = setup();
  let grants: { grantId: bigint; cap: bigint; most?: bigint }[] = [];
  const at = async (...g: typeof grants) => {
    grants = g;
    await checkFeeGrantsLow({
      store: s.store, webhooks: s.webhooks, debtCap: () => 500_000n,
      capacity: async () => ({ total: grants.reduce((t, x) => t + x.cap, 0n), grants }),
    });
    await s.webhooks.deliver();
    return s.sent.length;
  };
  const day = (cap: bigint) => ({ grantId: 6n, cap, most: 1_000_000n });
  assert.equal(await at(day(1_000_000n)), 0);
  assert.equal(await at(day(900_000n)), 0); // the first collection is no reason to warn
  assert.equal(await at(day(490_000n)), 1);
  assert.equal(await at(day(600_000n)), 1); // hovering
  assert.equal(await at(day(300_000n)), 1);
  assert.equal(await at(day(1_000_000n)), 1); // the next day …
  assert.equal(await at(day(400_000n)), 2); // … it can warn again
  assert.equal(await at(day(1_000_000n)), 2);
  assert.equal(await at({ grantId: 6n, cap: 0n, most: 0n }), 3); // expired or revoked
  assert.equal(await at(day(1_000_000n), { grantId: 5n, cap: 0n, most: 0n }), 3); // an old revoked one next to a new one: recovered …
  assert.equal(await at(day(450_000n), { grantId: 5n, cap: 0n, most: 0n }), 4); // … and judged by the new one alone
  assert.equal(await at({ grantId: 7n, cap: 1_400_000n }), 4); // no limit: 3 × the debt cap, as before
  assert.equal(await at({ grantId: 7n, cap: 1_500_000n }), 4);
  assert.equal(await at({ grantId: 7n, cap: 990_000n }), 5);
});

test("settlement.failed: at most 30 per account per 10 minutes, the last one says so; the window then opens again", () => {
  const s = setup();
  const fail = () => s.webhooks.settlementFailed("acc1", { payTo: "0xabc", amount: "1", reason: "invalid_signature" });
  for (let i = 0; i < 35; i++) fail();
  const ds = s.store.listDeliveries("acc1", 100);
  assert.equal(ds.length, 30);
  s.clock.advance(10 * 60_000);
  fail();
  assert.equal(s.store.listDeliveries("acc1", 100).length, 31);
});

test("delivery throughput: a healthy endpoint gets up to 100 per run; a failing one keeps the small share per round and each delivery is tried once", async () => {
  let t = 1_800_000_000_000;
  const store = new BillingStore(":memory:", { now: () => Math.floor(t / 1000) });
  const cipher = webhookCipher(KEY);
  const sent: string[] = [];
  let inRound = 0;
  let maxDownAtOnce = 0;
  const send: WebhookSender = async (url) => {
    sent.push(url);
    if (!url.includes("down")) return { ok: true, status: 200 };
    maxDownAtOnce = Math.max(maxDownAtOnce, ++inRound);
    await new Promise((r) => setTimeout(r, 2));
    inRound--;
    return { ok: false, error: "HTTP 500" };
  };
  const webhooks = createWebhooks({ store, cipher, send, now: () => t, log: () => {} });
  const add = (account: string, url: string) => {
    const id = newWebhookId();
    store.addWebhook({ id, account, url, events: ["settlement.failed"], secretEnc: cipher.encrypt(newWebhookSecret(), id, account), createdAt: Math.floor(t / 1000) });
  };
  add("good", "https://good.example/hook");
  for (let i = 0; i < 150; i++) store.enqueueEvent({ id: `evt_g${i}`, account: "good", type: "settlement.failed", body: "{}" });
  assert.equal(await webhooks.deliver(), 100); // 10 rounds × 10
  assert.equal(await webhooks.deliver(), 50);

  add("bad", "https://down.example/hook");
  store.enqueueEvent({ id: "evt_b_first", account: "bad", type: "settlement.failed", body: "{}" });
  await webhooks.deliver(); // its first delivery fails: from now on it is a failing endpoint
  maxDownAtOnce = 0;
  for (let i = 0; i < 8; i++) store.enqueueEvent({ id: `evt_b${i}`, account: "bad", type: "settlement.failed", body: "{}" });
  sent.length = 0;
  await webhooks.deliver();
  assert.equal(sent.length, 8); // each tried once, then rescheduled (not due any more)
  assert.ok(maxDownAtOnce <= 3, `at most 3 at a time once it is failing (was ${maxDownAtOnce})`);
});

test("prune: deliveries still pending 2 days after their event are given up; finished events older than 30 days are deleted", async () => {
  const s = setup({ result: () => ({ ok: false, error: "HTTP 500" }) });
  s.webhooks.emit("acc1", "settlement.failed", { n: 1 });
  s.clock.advance(86_400_000);
  s.webhooks.prune();
  assert.equal(s.store.listDeliveries("acc1")[0]!.status, "pending"); // a day old: still being retried
  s.clock.advance(86_400_000 + 1_000);
  s.webhooks.emit("acc1", "settlement.failed", { n: 2 });
  s.webhooks.prune();
  const ds = s.store.listDeliveries("acc1");
  assert.deepEqual(ds.map((d) => d.status), ["pending", "failed"]); // newest first: the fresh one stays
  assert.match(ds[1]!.lastError ?? "", /expired/);
  assert.equal(s.store.dueDeliveries().length, 1);
  s.clock.advance(31 * 86_400_000);
  s.webhooks.prune();
  assert.equal(s.store.listDeliveries("acc1").length, 0);
});

test("a settlement's fee, its mark and its event are written together; an event that can't be written leaves the fee, and nothing half", async () => {
  const { store, webhooks } = setup();
  const billing = createBilling({ store, webhooks, receipt: async () => ({ status: "success", gasUsed: 86_000n, effectiveGasPrice: 6_000_000n, l1Fee: 0n }), ethUsd: ethUsdSource({ fixed: 170_000_000_000n }) });
  const pay = async (n: number) => {
    const txHash = `0x${String(n).repeat(64)}` as const;
    await billing.recordSettlement({ account: "acc1", keyId: "k" }, { txHash, payer: "0x1111111111111111111111111111111111111111", payTo: "0x2222222222222222222222222222222222222222", amount: "1000" });
    return store.getCharge(txHash)!;
  };
  assert.ok((await pay(1)).fee);
  assert.equal(store.dueDeliveries().length, 1);
  const real = webhooks.settlementSucceeded.bind(webhooks);
  webhooks.settlementSucceeded = (c) => (real(c), assert.fail("no room"));
  const second = await pay(2);
  assert.ok(second.fee);
  assert.equal(store.dueDeliveries().length, 1); // undone with its mark …
  webhooks.settlementSucceeded = real;
  real(second);
  assert.equal(store.dueDeliveries().length, 2); // … so it can be written later, once
  real(second);
  assert.equal(store.dueDeliveries().length, 2);

  // Parts of one transaction: the outer one takes everything back, an inner one only its own
  assert.throws(() => store.together(() => (store.setMeta("a", "1"), store.together(() => store.setMeta("b", "1")), (() => { throw new Error("x"); })())));
  assert.deepEqual([store.getMeta("a"), store.getMeta("b")], [undefined, undefined]);
  store.together(() => {
    store.setMeta("a", "1");
    assert.throws(() => store.together(() => (store.setMeta("b", "1"), (() => { throw new Error("x"); })())));
  });
  assert.deepEqual([store.getMeta("a"), store.getMeta("b")], ["1", undefined]);
});
