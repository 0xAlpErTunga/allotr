// Harcama cüzdanı eklentisi: ne zaman ve ne kadar doldurulur; createPaidFetch ile birlikte çalışma.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createFacilitator, MemorySettlementStore } from "@40two/facilitator";
import { paymentMiddleware } from "@40two/x402-server";
import { FakeChain, FakeWriter, NOW, networks } from "../../facilitator/test/helpers.ts";
import { createPaidFetch, createSpendingWallet, TopUpError, BASE_SEPOLIA_USDC, usdc } from "../src/index.ts";

// Bakiyesi bellekte tutulan sahte cüzdan: doldurma bakiyeyi artırır, ödeme azaltır.
function fakeWallet(start: bigint, opts: { failTopUp?: boolean; delayMs?: number } = {}) {
  let balance = start;
  const topUps: bigint[] = [];
  const wallet = createSpendingWallet({
    balanceOf: async () => balance,
    topUp: async (amount) => {
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      if (opts.failTopUp) throw new Error("ERC20PeriodTransferEnforcer:transfer-amount-exceeded");
      topUps.push(amount);
      balance += amount;
      return { txHash: `0x${topUps.length}` };
    },
    threshold: usdc("0.02"),
    topUpAmount: usdc("0.10"),
    maxTopUp: usdc("0.50"),
  });
  return { wallet, topUps, spend: (a: bigint) => { balance -= a; }, balance: () => balance };
}

test("bakiye yeterliyse doldurma yapılmaz", async () => {
  const w = fakeWallet(usdc("0.10"));
  await w.wallet.ensure(usdc("0.01"));
  assert.deepEqual(w.topUps, []);
});

test("ödemeden sonra eşiğin altına düşecekse en az topUpAmount kadar doldurur", async () => {
  const w = fakeWallet(usdc("0.025"));
  await w.wallet.ensure(usdc("0.01")); // 0.015 < 0.02 eşik
  assert.deepEqual(w.topUps, [usdc("0.10")]);
});

test("büyük ödemede eksik + eşik kadar doldurur", async () => {
  const w = fakeWallet(0n);
  await w.wallet.ensure(usdc("0.30"));
  assert.deepEqual(w.topUps, [usdc("0.32")]);
});

test("tek doldurma sınırını aşan ödeme reddedilir", async () => {
  const w = fakeWallet(0n);
  await assert.rejects(w.wallet.ensure(usdc("0.80")), TopUpError);
  assert.deepEqual(w.topUps, []);
});

test("aynı anda gelen iki ödeme tek doldurma yapar", async () => {
  const w = fakeWallet(0n, { delayMs: 10 });
  await Promise.all([w.wallet.ensure(usdc("0.01")), w.wallet.ensure(usdc("0.01"))]);
  assert.deepEqual(w.topUps, [usdc("0.10")]);
});

test("doldurma hatası TopUpError olarak sebebiyle döner", async () => {
  const w = fakeWallet(0n, { failTopUp: true });
  await assert.rejects(w.wallet.ensure(usdc("0.01")), (e: unknown) => e instanceof TopUpError && /transfer-amount-exceeded/.test((e as Error).message));
});

// createPaidFetch ile: gerçek middleware + gömülü facilitator + sahte zincir.
function world(w: ReturnType<typeof fakeWallet>, budget?: bigint) {
  const chain = new FakeChain();
  const writer = new FakeWriter(chain);
  const facilitator = createFacilitator({ chain, writer, store: new MemorySettlementStore(), networks, now: () => NOW });
  const app = new Hono();
  app.use(paymentMiddleware(facilitator, { "GET /x": { price: "0.01", payTo: privateKeyToAccount(generatePrivateKey()).address } }));
  app.get("/x", (c) => c.json({ ok: true }));
  const paidFetch = createPaidFetch({
    signer: privateKeyToAccount(generatePrivateKey()),
    policy: { assets: [BASE_SEPOLIA_USDC], ...(budget !== undefined ? { budget: { limit: budget, window: "total" as const } } : {}) },
    fetch: (async (i: string | URL | Request, init?: RequestInit) => app.request(String(i), init)) as typeof fetch,
    spendingWallet: w.wallet,
    now: () => NOW,
  });
  return { paidFetch, writer };
}

test("paidFetch: imzadan önce doldurur, sonra öder", async () => {
  const w = fakeWallet(0n);
  const { paidFetch, writer } = world(w);
  assert.equal((await paidFetch("http://api.test/x")).status, 200);
  assert.deepEqual(w.topUps, [usdc("0.10")]);
  assert.equal(writer.sent.length, 1);
});

test("paidFetch: doldurma başarısızsa imza atılmaz ve bütçe ayırması geri bırakılır", async () => {
  const w = fakeWallet(0n, { failTopUp: true });
  const { paidFetch, writer } = world(w, usdc("0.05"));
  await assert.rejects(paidFetch("http://api.test/x"), TopUpError);
  assert.equal(writer.sent.length, 0);
  assert.equal((await paidFetch.ledger.entries()).length, 0);
  assert.equal(await paidFetch.ledger.remaining(), usdc("0.05"));
});

test("paidFetch: bütçe yetmiyorsa boşuna doldurma yapılmaz", async () => {
  const w = fakeWallet(0n);
  const { paidFetch } = world(w, usdc("0.005"));
  await assert.rejects(paidFetch("http://api.test/x"));
  assert.deepEqual(w.topUps, []);
});
