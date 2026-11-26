// Middleware davranışı: 402 cevabı, akış sırası, başarısız istekte tahsilat yapılmaması.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { HEADERS, decodeHeader, encodeHeader, ERR, type PaymentRequired, type SettleResponse, type VerifyResponse } from "@allotr/shared";
import { createFacilitator, MemorySettlementStore } from "@allotr/facilitator";
import { paymentMiddleware, type FacilitatorClient, type Routes } from "../src/index.ts";
import { FakeChain, FakeWriter, fixture, networks, now } from "../../facilitator/test/helpers.ts";

// Çağrı sırasını kaydeden sahte facilitator.
function stubFacilitator(opts: { verify?: Partial<VerifyResponse>; settle?: Partial<SettleResponse> } = {}) {
  const calls: string[] = [];
  const client: FacilitatorClient = {
    async verify() {
      calls.push("verify");
      return { isValid: true, payer: "0xpayer", ...opts.verify };
    },
    async settle() {
      calls.push("settle");
      return { success: true, transaction: `0x${"ab".repeat(32)}`, network: "eip155:84532", payer: "0xpayer", ...opts.settle };
    },
  };
  return { client, calls };
}

async function makeApp(client: FacilitatorClient, calls: string[], payTo: string) {
  const routes: Routes = {
    "GET /paid": { price: "0.01", payTo: payTo as `0x${string}` },
    "GET /upfront": { price: "0.01", payTo: payTo as `0x${string}`, flow: "upfront" },
    "GET /broken": { price: "0.01", payTo: payTo as `0x${string}` },
  };
  const app = new Hono();
  app.use(paymentMiddleware(client, routes));
  app.get("/free", (c) => c.text("ücretsiz"));
  app.get("/paid", (c) => { calls.push("handler"); return c.json({ data: "gizli veri" }); });
  app.get("/upfront", (c) => { calls.push("handler"); return c.json({ data: "pahalı veri" }); });
  app.get("/broken", (c) => { calls.push("handler"); return c.json({ error: "yok" }, 404); });
  return app;
}

async function paidHeader(f: ReturnType<typeof fixture>) {
  const req = await f.request();
  return { [HEADERS.paymentSignature]: encodeHeader(req.paymentPayload) };
}

test("ücretsiz endpoint'e dokunulmaz", async () => {
  const { client, calls } = stubFacilitator();
  const app = await makeApp(client, calls, fixture().payTo);
  const res = await app.request("/free");
  assert.equal(res.status, 200);
  assert.deepEqual(calls, []);
});

test("ödeme yoksa 402 + PAYMENT-REQUIRED başlığında fiyat bilgisi", async () => {
  const f = fixture();
  const { client, calls } = stubFacilitator();
  const app = await makeApp(client, calls, f.payTo);
  const res = await app.request("http://api.test/paid");

  assert.equal(res.status, 402);
  const pr = decodeHeader<PaymentRequired>(res.headers.get(HEADERS.paymentRequired)!);
  assert.equal(pr.x402Version, 2);
  assert.equal(pr.resource.url, "http://api.test/paid");
  assert.deepEqual(pr.accepts[0], { ...f.requirements, maxTimeoutSeconds: 120 });
  assert.match(res.headers.get("access-control-expose-headers") ?? "", /PAYMENT-REQUIRED/);
  assert.deepEqual(calls, []); // facilitator'a hiç gidilmedi
});

test("biçimsiz PAYMENT-SIGNATURE → 400", async () => {
  const { client, calls } = stubFacilitator();
  const app = await makeApp(client, calls, fixture().payTo);
  const res = await app.request("/paid", { headers: { [HEADERS.paymentSignature]: "not*base64!!" } });
  assert.equal(res.status, 400);
  assert.deepEqual(calls, []);
});

test("başka şartlara (farklı tutar) yazılmış çek facilitator'a gitmeden 402 alır", async () => {
  const f = fixture();
  const { client, calls } = stubFacilitator();
  const app = await makeApp(client, calls, f.payTo);
  const req = await f.request();
  req.paymentPayload.accepted.amount = "1";
  const res = await app.request("/paid", { headers: { [HEADERS.paymentSignature]: encodeHeader(req.paymentPayload) } });
  assert.equal(res.status, 402);
  assert.deepEqual(calls, []);
});

test("facilitator çeki reddederse 402 ve sebep 'error' alanında; handler çalışmaz", async () => {
  const f = fixture();
  const { client, calls } = stubFacilitator({ verify: { isValid: false, invalidReason: ERR.insufficientFunds } });
  const app = await makeApp(client, calls, f.payTo);
  const res = await app.request("/paid", { headers: await paidHeader(f) });
  assert.equal(res.status, 402);
  assert.equal(decodeHeader<PaymentRequired>(res.headers.get(HEADERS.paymentRequired)!).error, ERR.insufficientFunds);
  assert.deepEqual(calls, ["verify"]);
});

test("authorization akışı: doğrula → handler → tahsil; cevapta PAYMENT-RESPONSE", async () => {
  const f = fixture();
  const { client, calls } = stubFacilitator();
  const app = await makeApp(client, calls, f.payTo);
  const res = await app.request("/paid", { headers: await paidHeader(f) });

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { data: "gizli veri" });
  assert.deepEqual(calls, ["verify", "handler", "settle"]);
  const receipt = decodeHeader<SettleResponse>(res.headers.get(HEADERS.paymentResponse)!);
  assert.equal(receipt.success, true);
  assert.equal(receipt.transaction, `0x${"ab".repeat(32)}`);
});

test("handler hata verirse (404) tahsilat YAPILMAZ, agent'ın parası yerinde kalır", async () => {
  const f = fixture();
  const { client, calls } = stubFacilitator();
  const app = await makeApp(client, calls, f.payTo);
  const res = await app.request("/broken", { headers: await paidHeader(f) });
  assert.equal(res.status, 404);
  assert.deepEqual(calls, ["verify", "handler"]);
  assert.equal(res.headers.get(HEADERS.paymentResponse), null);
});

test("tahsilat başarısızsa handler'ın verisi agent'a GİTMEZ; 402 + PAYMENT-RESPONSE(success:false)", async () => {
  const f = fixture();
  const { client, calls } = stubFacilitator({ settle: { success: false, errorReason: ERR.nonceUsed, transaction: "" } });
  const app = await makeApp(client, calls, f.payTo);
  const res = await app.request("/paid", { headers: await paidHeader(f) });

  assert.equal(res.status, 402);
  const text = await res.text();
  assert.doesNotMatch(text, /gizli veri/);
  const receipt = decodeHeader<SettleResponse>(res.headers.get(HEADERS.paymentResponse)!);
  assert.equal(receipt.success, false);
  assert.equal(receipt.errorReason, ERR.nonceUsed);
});

test("upfront akışı: doğrula → tahsil → handler", async () => {
  const f = fixture();
  const { client, calls } = stubFacilitator();
  const app = await makeApp(client, calls, f.payTo);
  const res = await app.request("/upfront", { headers: await paidHeader(f) });
  assert.equal(res.status, 200);
  assert.deepEqual(calls, ["verify", "settle", "handler"]);
  assert.ok(res.headers.get(HEADERS.paymentResponse));
});

test("upfront akışında tahsilat başarısızsa handler hiç çalışmaz", async () => {
  const f = fixture();
  const { client, calls } = stubFacilitator({ settle: { success: false, errorReason: ERR.insufficientFunds, transaction: "" } });
  const app = await makeApp(client, calls, f.payTo);
  const res = await app.request("/upfront", { headers: await paidHeader(f) });
  assert.equal(res.status, 402);
  assert.deepEqual(calls, ["verify", "settle"]);
});

test("entegrasyon: gerçek imza + gerçek facilitator çekirdeği (gömülü) + sahte zincir", async () => {
  const f = fixture();
  const chain = new FakeChain();
  const writer = new FakeWriter(chain); // gönderilen çekin nonce'ı zincirde "kullanıldı" olur
  const embedded = createFacilitator({ chain, writer, store: new MemorySettlementStore(), networks, now });
  const calls: string[] = [];
  const app = await makeApp(embedded, calls, f.payTo);
  const headers = await paidHeader(f);

  const first = await app.request("/paid", { headers });
  assert.equal(first.status, 200);
  assert.equal(writer.sent.length, 1);

  // Aynı çekle ikinci istek (replay): /verify nonce'ın kullanıldığını görür → 402, veri VERİLMEZ,
  // yeni işlem de gönderilmez. (Canlı ağda gözlenen davranışla aynı.)
  const second = await app.request("/paid", { headers });
  assert.equal(second.status, 402);
  assert.equal(decodeHeader<PaymentRequired>(second.headers.get(HEADERS.paymentRequired)!).error, ERR.nonceUsed);
  assert.doesNotMatch(await second.text(), /gizli veri/);
  assert.equal(writer.sent.length, 1);
  assert.deepEqual(calls, ["handler"]); // handler sadece ilk (ödenmiş) istekte çalıştı
});
