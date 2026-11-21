// Uçtan uca (ağsız): bizim istemcimiz → bizim middleware'imiz → gömülü facilitator → sahte zincir.
// İmzalar gerçek; sadece zincir sahte. Port açılmaz: istemcinin fetch'i yerine Hono'nun app.request'i verilir.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createFacilitator, MemorySettlementStore } from "@40two/facilitator";
import { paymentMiddleware } from "@40two/x402-server";
import { FakeChain, FakeWriter, NOW, networks } from "../../facilitator/test/helpers.ts";
import { createPaidFetch, usdc, BASE_SEPOLIA_USDC, BudgetExceededError, PolicyRejectedError, type PaymentEvent, type Policy } from "../src/index.ts";

const BASE = "http://api.test";

function world(policy: Partial<Policy> = {}) {
  let clock = NOW;
  const now = () => clock;
  const chain = new FakeChain();
  const writer = new FakeWriter(chain);
  const facilitator = createFacilitator({ chain, writer, store: new MemorySettlementStore(), networks, now });
  const payTo = privateKeyToAccount(generatePrivateKey()).address;

  const app = new Hono();
  const handled: string[] = [];
  app.use(paymentMiddleware(facilitator, {
    "GET /joke": { price: "0.001", payTo },
    "GET /weather": { price: "0.01", payTo },
    "GET /missing": { price: "0.01", payTo },
    "GET /pricey": { price: "1", payTo },
  }));
  app.get("/free", (c) => c.text("ücretsiz"));
  app.get("/joke", (c) => { handled.push("joke"); return c.json({ joke: "ha ha" }); });
  app.get("/weather", (c) => { handled.push("weather"); return c.json({ tempC: 18 }); });
  app.get("/missing", (c) => { handled.push("missing"); return c.json({ error: "yok" }, 404); });
  app.get("/pricey", (c) => c.json({ ok: true }));

  const events: PaymentEvent[] = [];
  const signer = privateKeyToAccount(generatePrivateKey());
  const paidFetch = createPaidFetch({
    signer,
    policy: { assets: [BASE_SEPOLIA_USDC], ...policy },
    fetch: (async (input: string | URL | Request, init?: RequestInit) => app.request(String(input), init)) as typeof fetch,
    isAuthorizationUsed: (asset, payer, nonce) => chain.authorizationState(asset, payer, nonce),
    onEvent: (e) => events.push(e),
    now,
  });
  return { paidFetch, writer, chain, events, handled, signer, advance: (s: number) => { clock += s; } };
}

test("ücretsiz endpoint: ödeme yok, deftere bir şey yazılmaz", async () => {
  const w = world();
  const res = await w.paidFetch(`${BASE}/free`);
  assert.equal(res.status, 200);
  assert.equal((await w.paidFetch.ledger.entries()).length, 0);
});

test("ücretli endpoint: 402 → imzala → 200; defterde 'spent' + tx", async () => {
  const w = world();
  const res = await w.paidFetch(`${BASE}/joke`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { joke: "ha ha" });
  const [e] = await w.paidFetch.ledger.entries();
  assert.equal(e.status, "spent");
  assert.equal(e.amount, "1000");
  assert.match(e.txHash ?? "", /^0x/);
  assert.deepEqual(w.events.map((x) => x.type), ["payment-required", "signed", "paid"]);
  assert.equal(w.writer.sent.length, 1);
});

test("istek başına sınırı aşan fiyat: imza ATILMAZ, PolicyRejectedError", async () => {
  const w = world({ maxPerRequest: usdc("0.05") });
  await assert.rejects(w.paidFetch(`${BASE}/pricey`), (e: unknown) => e instanceof PolicyRejectedError && /istek başına sınır/.test(e.message));
  assert.equal((await w.paidFetch.ledger.entries()).length, 0);
  assert.equal(w.writer.sent.length, 0);
});

test("izin listesinde olmayan host ve alıcı reddedilir", async () => {
  await assert.rejects(world({ allowedHosts: ["localhost"] }).paidFetch(`${BASE}/joke`), PolicyRejectedError);
  await assert.rejects(world({ allowedPayTo: ["0x0000000000000000000000000000000000000002"] }).paidFetch(`${BASE}/joke`), PolicyRejectedError);
});

test("onay eşiği: eşik üstünde onay sorulur; 'hayır' → imza yok, 'evet' → ödenir", async () => {
  const asked: bigint[] = [];
  const no = world({ confirmAbove: { threshold: usdc("0.005"), confirm: (i) => { asked.push(i.amount); return false; } } });
  await assert.rejects(no.paidFetch(`${BASE}/weather`), /onaylanmadı/);
  assert.equal(no.writer.sent.length, 0);

  const yes = world({ confirmAbove: { threshold: usdc("0.005"), confirm: (i) => { asked.push(i.amount); return true; } } });
  assert.equal((await yes.paidFetch(`${BASE}/weather`)).status, 200);
  assert.equal((await yes.paidFetch(`${BASE}/joke`)).status, 200); // eşik altı: sorulmaz
  assert.deepEqual(asked, [10_000n, 10_000n]);
});

test("bütçe: limit dolunca bir sonraki ödeme imzalanmaz", async () => {
  const w = world({ budget: { limit: usdc("0.015"), window: "total" } });
  assert.equal((await w.paidFetch(`${BASE}/joke`)).status, 200); // 0.001
  assert.equal((await w.paidFetch(`${BASE}/weather`)).status, 200); // 0.011
  await assert.rejects(w.paidFetch(`${BASE}/weather`), BudgetExceededError); // 0.021 > 0.015
  assert.equal(w.writer.sent.length, 2);
  assert.equal(await w.paidFetch.ledger.remaining(), usdc("0.004"));
});

test("handler 404 dönerse para alınmaz ama tutar süre dolana kadar AYRILMIŞ kalır; sonra reconcile geri verir", async () => {
  const w = world({ budget: { limit: usdc("0.01"), window: "total" }, maxValiditySeconds: 30 });
  const res = await w.paidFetch(`${BASE}/missing`);
  assert.equal(res.status, 404);
  assert.equal(w.writer.sent.length, 0); // tahsilat yok
  const [e] = await w.paidFetch.ledger.entries();
  assert.equal(e.status, "reserved");

  // Çek hâlâ geçerli: bütçe dolu sayılır, yeni ödeme yapılamaz.
  await assert.rejects(w.paidFetch(`${BASE}/weather`), BudgetExceededError);
  assert.equal((await w.paidFetch.reconcile()).stillPending.length, 1);

  w.advance(31); // çekin süresi doldu
  const r = await w.paidFetch.reconcile();
  assert.equal(r.released.length, 1);
  assert.equal(await w.paidFetch.ledger.remaining(), usdc("0.01"));
});

test("kötü niyetli sunucu: makbuz vermeden çeki bozdurursa reconcile bunu 'spent' olarak yakalar", async () => {
  const w = world({ maxValiditySeconds: 30 });
  await w.paidFetch(`${BASE}/missing`); // 404, makbuz yok
  const [e] = await w.paidFetch.ledger.entries();
  w.chain.usedNonces.add(`${e.payer.toLowerCase()}:${e.nonce}`); // sunucu çeki gizlice bozdurdu
  w.advance(31);
  const r = await w.paidFetch.reconcile();
  assert.equal(r.spent.length, 1);
  assert.match(r.spent[0].note ?? "", /makbuz alınmadı/);
});

test("aynı anda iki ödeme, bütçe tek birine yetiyor: sadece biri imzalanır", async () => {
  const w = world({ budget: { limit: usdc("0.01"), window: "total" } });
  const results = await Promise.allSettled([w.paidFetch(`${BASE}/weather`), w.paidFetch(`${BASE}/weather`)]);
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(w.writer.sent.length, 1);
});

test("imzanın geçerlilik süresi politikayla kısaltılır", async () => {
  const w = world({ maxValiditySeconds: 15 });
  await w.paidFetch(`${BASE}/joke`);
  const [e] = await w.paidFetch.ledger.entries();
  assert.equal(e.validBefore, NOW + 15); // sunucu 120 sn izin verse de
});
