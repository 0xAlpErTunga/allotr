// Web kancaları (F5): şifreleme, imza, adres kontrolü, olay kutusu, teslim/yeniden deneme, olayların doğduğu yerler.
// Zincire ve ağa gitmez: sahte zincir, sahte gönderici (gerçek HTTPS yok).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { Hex } from "viem";
import { createFacilitator, MemorySettlementStore } from "@allotr/facilitator";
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

// ── Sır, imza, adres ─────────────────────────────────────────────────────

test("sır şifreleme: geri çözülür; başka adres/hesap ya da başka anahtar çözemez; anahtar 32 bayt olmalı", () => {
  const c = webhookCipher(KEY);
  const enc = c.encrypt("whsec_x", "wh_1", "acc1");
  assert.equal(c.decrypt(enc, "wh_1", "acc1"), "whsec_x");
  assert.ok(!enc.includes("whsec_x"));
  assert.notEqual(c.encrypt("whsec_x", "wh_1", "acc1"), enc); // rastgele IV
  assert.throws(() => c.decrypt(enc, "wh_2", "acc1")); // AAD: başka adrese taşınamaz
  assert.throws(() => c.decrypt(enc, "wh_1", "acc2"));
  assert.throws(() => webhookCipher("0x" + "22".repeat(32)).decrypt(enc, "wh_1", "acc1"));
  assert.throws(() => webhookCipher("abcd"), /32 bayt/);
  assert.match(newWebhookSecret(), /^whsec_[A-Za-z0-9_-]{43}$/);
});

test("imza: t=…,v1=HMAC-SHA256(sır, t.gövde) — satıcının doğrulayacağı biçim", () => {
  const h = signWebhook("whsec_s", 1795000000, '{"a":1}');
  const expected = createHmac("sha256", "whsec_s").update('1795000000.{"a":1}').digest("hex");
  assert.equal(h, `t=1795000000,v1=${expected}`);
});

test("adres kontrolü: sadece https; kullanıcı/şifre, #, yerel ve özel adresler reddedilir", () => {
  assert.equal(webhookUrlProblem("https://magaza.example/hook?x=1"), null);
  assert.equal(webhookUrlProblem("https://8.8.8.8/hook"), null);
  for (const bad of [
    "http://magaza.example/hook", "https://u:p@magaza.example/", "https://magaza.example/#x", "https://localhost/hook",
    "https://a.localhost/", "https://printer.local/", "https://intranet/", "https://127.0.0.1/", "https://10.1.2.3/",
    "https://169.254.169.254/latest", "https://[::1]/", "https://[fd00::1]/", "ftp://x.example/", "değil",
  ]) assert.ok(webhookUrlProblem(bad), bad);
});

test("gönderici: bağlantı anındaki DNS araması özel adrese çözülen adı reddeder (DNS rebinding yok); geçersiz adrese istek yok", async () => {
  // localhost ağa çıkmadan 127.0.0.1 / ::1'e çözülür: kayıtta geçerli görünen bir alan adı sonradan iç adrese
  // yönlendirilse de bağlantı kurulmaz.
  const err = await new Promise<NodeJS.ErrnoException | null>((resolve) => publicLookup("localhost", {}, (e) => resolve(e)));
  assert.equal(err?.code, "EPRIVATE");
  const r = await httpsWebhookSender({ timeoutMs: 2000 })("https://127.0.0.1/hook", "{}", {});
  assert.deepEqual(r, { ok: false, error: "adres geçersiz" });
});

// ── Olay kutusu ve teslim ────────────────────────────────────────────────

test("teslim: imzalı POST, başlıklar, gövde olay kimliğiyle; 2xx → teslim edildi, ikinci turda tekrar gitmez", async () => {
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

test("teslim: abone olmadığı olay ve başka hesabın olayı gitmez; abone adres yoksa olay hiç yazılmaz", async () => {
  const s = setup({ events: ["fees.collected"] });
  assert.equal(s.webhooks.emit("acc1", "settlement.failed", {}), undefined);
  assert.equal(s.webhooks.emit("acc2", "fees.collected", {}), undefined);
  assert.ok(s.webhooks.emit("acc1", "fees.collected", {}));
  await s.webhooks.deliver();
  assert.equal(s.sent.length, 1);
});

test("yeniden deneme: 2xx dışı ve hata artan beklemeyle yeniden denenir; aynı gövde, yeni imza zamanı; 8 denemeden sonra vazgeçilir", async () => {
  const s = setup({ result: () => ({ ok: false, status: 500, error: "HTTP 500" }) });
  s.webhooks.emit("acc1", "settlement.failed", {});
  await s.webhooks.deliver();
  assert.equal(s.sent.length, 1);
  await s.webhooks.deliver(); // zamanı gelmedi
  assert.equal(s.sent.length, 1);
  for (let i = 0; i < RETRY_DELAYS.length - 1; i++) {
    s.clock.advance(RETRY_DELAYS[i]! * 1000);
    await s.webhooks.deliver();
  }
  assert.equal(s.sent.length, RETRY_DELAYS.length);
  assert.ok(s.sent.every((x) => x.body === s.sent[0]!.body));
  assert.notEqual(s.sent[0]!.headers["allotr-signature"], s.sent[1]!.headers["allotr-signature"]);
  const d = s.store.listDeliveries("acc1")[0]!;
  assert.deepEqual([d.status, d.attempts, d.lastStatus], ["failed", RETRY_DELAYS.length, 500]);
  s.clock.advance(86_400_000);
  await s.webhooks.deliver();
  assert.equal(s.sent.length, RETRY_DELAYS.length);
});

test("adres 3 gün teslim alamazsa kapanır; panelden açılınca yeni olaylar yine gider; başarılı teslim sayacı sıfırlar", async () => {
  let fail = true;
  const s = setup({ result: () => (fail ? { ok: false, error: "bağlantı reddedildi" } : { ok: true, status: 204 }) });
  for (let day = 0; day < 4; day++) {
    s.webhooks.emit("acc1", "settlement.failed", { day });
    await s.webhooks.deliver();
    s.clock.advance(86_400_000);
    await s.webhooks.deliver();
  }
  const ep = s.store.getWebhook(s.id)!;
  assert.ok(ep.disabledAt);
  assert.ok(s.store.listDeliveries("acc1").every((d) => d.status === "failed"));
  assert.equal(s.webhooks.emit("acc1", "settlement.failed", {}), undefined); // kapalı adrese olay yazılmaz

  assert.ok(s.store.enableWebhook("acc1", s.id));
  fail = false;
  s.webhooks.emit("acc1", "settlement.failed", {});
  await s.webhooks.deliver();
  assert.equal(s.store.listDeliveries("acc1")[0]!.status, "success");
  assert.equal(s.store.getWebhook(s.id)!.failingSince, undefined);
});

test("deneme bildirimi (ping) sadece seçilen adrese gider, abonelikten bağımsız", async () => {
  const s = setup({ events: ["fees.collected"] });
  const other = newWebhookId();
  s.store.addWebhook({ id: other, account: "acc1", url: "https://diger.example/", events: ["fees.collected"], secretEnc: s.cipher.encrypt("whsec_o", other, "acc1"), createdAt: 0 });
  assert.ok(s.webhooks.ping("acc1", s.id));
  await s.webhooks.deliver();
  assert.deepEqual(s.sent.map((x) => x.url), ["https://magaza.example/hook"]);
  assert.equal(s.webhooks.ping("acc2", s.id), undefined); // başka hesabın adresi
});

test("silinen adresin bekleyen teslimleri silinir; çözülemeyen sır (anahtar değişti) teslimi başarısız sayar", async () => {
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

test("saklama: 30 günden eski sonuçlanmış olaylar silinir, bekleyenler kalır", async () => {
  const s = setup();
  s.webhooks.emit("acc1", "settlement.failed", {});
  await s.webhooks.deliver();
  s.clock.advance(31 * 86_400_000);
  assert.equal(s.webhooks.prune(), 1);
  assert.equal(s.store.listDeliveries("acc1").length, 0);
});

// ── Olayların doğduğu yerler ─────────────────────────────────────────────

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

test("settlement.succeeded ücretle birlikte, bir kez; tekrar eden /settle ikinci bildirim üretmez", async () => {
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

test("settlement.succeeded: ücret 2 dakikada hesaplanamazsa fee: null ile gider, sonradan hesaplanınca tekrar gitmez", async () => {
  let ready = false;
  const h = hostedWithHooks(async () => (ready ? REAL : null));
  const f = fixture();
  h.store.addPayTo("acc1", f.payTo);
  await h.app.request("/settle", h.post(await f.request()));
  await new Promise((x) => setImmediate(x));
  await h.billing.processPending();
  await h.webhooks.deliver();
  assert.equal(h.sent.length, 0); // henüz 2 dk olmadı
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

test("settlement.failed: geçersiz çek; settlement.rejected: kredi yetmeyince, 10 dakikada en fazla bir", async () => {
  const h = hostedWithHooks();
  const f = fixture();
  h.store.addPayTo("acc1", f.payTo);
  const bad = await f.request({ auth: { value: "1" } }); // imzalanan tutar istenenle uyuşmuyor
  const r = (await (await h.app.request("/settle", h.post(bad))).json()) as { success: boolean };
  assert.equal(r.success, false);
  await h.webhooks.deliver();
  const e = bodyOf(h.sent[0]!);
  assert.equal(e.type, "settlement.failed");
  assert.equal(e.data.payTo, f.payTo);
  assert.ok(e.data.reason);

  // Kredi katmanı her zaman reddeden: 402 ve settlement.rejected
  const s = setup();
  const chain = new FakeChain();
  const facilitator = createFacilitator({ chain, writer: new FakeWriter(chain), store: new MemorySettlementStore(), networks, now });
  const credit = { reserve: async () => ({ ok: false as const, reason: "ücret izni yok", limit: 0n, exposure: 0n }) } as unknown as Parameters<typeof createBilling>[0]["credit"];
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
  assert.equal(bodyOf(s.sent[0]!).data.reason, "ücret izni yok");
  s.clock.advance(600_000);
  await send();
  await s.webhooks.deliver();
  assert.equal(s.sent.length, 2);
});

test("fees.collected: çekim bilgisi; iç anahtar olay üretmez", async () => {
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

test("fee_grant.low: tavanın 2 katının altına inince bir kez; 3 katına çıkınca yeniden kurulur; abone olmayan hesap için zincir okunmaz", async () => {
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
  total = 250_000n; // 2–3 kat arası: uyarı sürer
  await run();
  total = 300_000n; // ≥ 3 kat: sıfırlanır
  await run();
  total = 100_000n;
  await run();
  await s.webhooks.deliver();
  assert.deepEqual(s.sent.map((x) => bodyOf(x).type), ["fee_grant.low", "fee_grant.low"]);
  assert.equal(bodyOf(s.sent[0]!).data.collectable, "150000");
  assert.ok(read.every((a) => a === "acc1"));
});
