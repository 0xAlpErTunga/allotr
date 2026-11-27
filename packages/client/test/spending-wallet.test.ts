// Harcama cüzdanı eklentisi: ne zaman ve ne kadar doldurulur; createPaidFetch ile birlikte çalışma.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createFacilitator, MemorySettlementStore } from "@allotr/facilitator";
import { paymentMiddleware } from "@allotr/server";
import { FakeChain, FakeWriter, NOW, networks } from "../../facilitator/test/helpers.ts";
import { createPaidFetch, createSpendingWallet, TopUpError, BASE_SEPOLIA_USDC, usdc } from "../src/index.ts";

// Bakiyesi bellekte tutulan sahte cüzdan: doldurma bakiyeyi artırır, ödeme azaltır.
function fakeWallet(start: bigint, opts: { failTopUp?: boolean; delayMs?: number } = {}) {
  let balance = start;
  const topUps: bigint[] = [];
  const refunds: bigint[] = [];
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
    refund: async (amount) => {
      refunds.push(amount);
      balance -= amount;
      return { txHash: "0xiade" };
    },
  });
  return { wallet, topUps, refunds, spend: (a: bigint) => { balance -= a; }, balance: () => balance };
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

test("eşzamanlı ödemeler yoldaki tutarları hesaba katar: bakiye birlikte aşılmaz", async () => {
  // Canlıda yaşanan: 0.019 bakiye, üç eşzamanlı 0.01 ödeme; her biri bakiyeyi "yeterli" gördü.
  const w = fakeWallet(usdc("0.05")); // eşik 0.02
  const releases = await Promise.all([1, 2, 3, 4].map(() => w.wallet.ensure(usdc("0.01"))));
  // 0.05 → 0.04 → 0.03 → 0.02 (eşikte, yeterli) → 4. ödeme 0.01'e düşürürdü: doldurma
  assert.deepEqual(w.topUps, [usdc("0.10")]);
  assert.equal(w.wallet.inFlight(), usdc("0.04"));
  releases.forEach((r) => r());
  releases[0](); // ikinci çağrı zararsız
  assert.equal(w.wallet.inFlight(), 0n);
});

test("refundAll: yolda ödeme varken iade etmez; bitince bakiyenin tamamını iade eder", async () => {
  const w = fakeWallet(usdc("0.05"));
  const release = await w.wallet.ensure(usdc("0.01"));
  assert.deepEqual(await w.wallet.refundAll(), { refunded: false, reason: "sonucu beklenen ödeme var" });
  release();
  assert.deepEqual(await w.wallet.refundAll(), { refunded: true, amount: usdc("0.05"), txHash: "0xiade" });
  assert.deepEqual(await w.wallet.refundAll(), { refunded: false, reason: "cüzdan boş" });
  assert.deepEqual(w.refunds, [usdc("0.05")]);
});

test("doldurma hatası TopUpError olarak sebebiyle döner", async () => {
  const w = fakeWallet(0n, { failTopUp: true });
  await assert.rejects(w.wallet.ensure(usdc("0.01")), (e: unknown) => e instanceof TopUpError && /transfer-amount-exceeded/.test((e as Error).message));
});

// ── Tampon hedefi (hedefe tamamlama) ──────────────────────────────────

function targetWallet(start: bigint, o: { cap?: bigint } = {}) {
  let balance = start;
  const topUps: bigint[] = [];
  const wallet = createSpendingWallet({
    balanceOf: async () => balance,
    topUp: async (a) => (topUps.push(a), (balance += a), { txHash: "0x1" }),
    threshold: usdc("0.02"),
    target: usdc("1"),
    maxTopUp: usdc("2"),
    ...(o.cap !== undefined ? { maxAvailable: async () => o.cap! } : {}),
  });
  return { wallet, topUps, spend: (a: bigint) => { balance -= a; } };
}

test("hedef: eşiğin altına düşünce ödemeden sonraki bakiyeyi hedefe tamamlar; tampon bitene kadar doldurma yok", async () => {
  const w = targetWallet(0n);
  for (let i = 0; i < 20; i++) {
    const release = await w.wallet.ensure(usdc("0.05"));
    w.spend(usdc("0.05"));
    release();
  }
  // ilk ödeme: 0 → 1.05 doldurulur (ödeme sonrası 1.00); 19 ödeme daha 0.05'ten 0.95 → bakiye 0.05, eşik üstü
  assert.deepEqual(w.topUps, [usdc("1.05")]);
  await w.wallet.ensure(usdc("0.05")); // 0.05 - 0.05 = 0 < 0.02 → yeniden hedefe
  assert.deepEqual(w.topUps, [usdc("1.05"), usdc("1")]);
});

test("hedef: izin limitine (maxAvailable) göre kırpılır; ödemeye bile yetmiyorsa doldurma denenmez", async () => {
  const w = targetWallet(0n, { cap: usdc("0.30") });
  await w.wallet.ensure(usdc("0.05"));
  assert.deepEqual(w.topUps, [usdc("0.30")]);
  const z = targetWallet(0n, { cap: usdc("0.01") });
  await assert.rejects(z.wallet.ensure(usdc("0.05")), (e: unknown) => e instanceof TopUpError && /izin limiti yetmiyor/.test((e as Error).message));
  assert.deepEqual(z.topUps, []);
});

test("setLimits: ayar çalışırken değişir; geçersiz ayar reddedilir ve eskisi kalır", async () => {
  const w = targetWallet(0n);
  w.wallet.setLimits({ target: usdc("0.20") });
  await w.wallet.ensure(usdc("0.05"));
  assert.deepEqual(w.topUps, [usdc("0.25")]);
  assert.throws(() => w.wallet.setLimits({ target: usdc("0.01") }), RangeError); // eşikten küçük
  assert.throws(() => w.wallet.setLimits({ target: usdc("3") }), RangeError); // tek doldurma sınırından büyük
  assert.equal(w.wallet.limits().target, usdc("0.20"));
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
  assert.equal(w.wallet.inFlight(), 0n); // sonuç gelince yoldaki tutar serbest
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

// Arka plan doldurması için: doldurma isteği elle bitirilen (kontrollü) sahte cüzdan.
function prefillWallet(start: bigint, opts: { fail?: boolean } = {}) {
  let balance = start;
  const topUps: bigint[] = [];
  const errors: string[] = [];
  let release: (() => void) | undefined;
  const wallet = createSpendingWallet({
    balanceOf: async () => balance,
    topUp: async (amount) => {
      await new Promise<void>((r) => (release = r)); // test "zincirde onaylandı" diyene kadar bekler
      if (opts.fail) throw new Error("relay kapalı");
      topUps.push(amount);
      balance += amount;
      return { txHash: `0x${topUps.length}` };
    },
    threshold: usdc("0.02"),
    target: usdc("0.20"),
    prefillBelow: usdc("0.10"),
    onBackgroundError: (e) => errors.push(e.message),
  });
  const confirm = async () => {
    while (!release) await new Promise((r) => setTimeout(r, 1));
    const r = release;
    release = undefined;
    r();
  };
  return { wallet, topUps, errors, confirm, spend: (a: bigint) => { balance -= a; }, balance: () => balance };
}

test("arka plan: bakiye hedefin altına (ama eşiğin üstüne) düşünce ödeme beklemez, doldurma arka planda hedefe tamamlar", async () => {
  const w = prefillWallet(usdc("0.12"));
  const done = await w.wallet.ensure(usdc("0.05")); // sonrası 0.07 < 0.10 → arka plan; ödeme hemen geçer
  assert.deepEqual(w.topUps, []); // doldurma henüz bitmedi ama ödeme bekletilmedi
  w.spend(usdc("0.05"));
  done();
  await w.confirm();
  await w.wallet.settled();
  assert.deepEqual(w.topUps, [usdc("0.13")]); // 0.07 → 0.20
  assert.equal(w.balance(), usdc("0.20"));
});

test("arka plan: süren doldurma varken bakiye yetmeyen ödeme ikinci doldurma başlatmaz, onu bekler", async () => {
  const w = prefillWallet(usdc("0.12"));
  (await w.wallet.ensure(usdc("0.05")))(); // arka plan başladı (0.13 gelecek)
  w.spend(usdc("0.05")); // bakiye 0.07
  const p = w.wallet.ensure(usdc("0.06")); // sonrası 0.01 < eşik → arka planı bekler
  await w.confirm(); // arka plan doldurması onaylandı → bakiye 0.20
  (await p)();
  assert.deepEqual(w.topUps, [usdc("0.13")]); // tek doldurma
});

test("arka plan: doldurma başarısız olursa ödeme etkilenmez, hata bildirilir", async () => {
  const w = prefillWallet(usdc("0.12"), { fail: true });
  (await w.wallet.ensure(usdc("0.05")))();
  await w.confirm();
  await w.wallet.settled();
  assert.deepEqual(w.topUps, []);
  assert.deepEqual(w.errors, ["relay kapalı"]);
});

test("arka plan eşiği doldurma eşiğinden küçük olamaz", () => {
  const w = fakeWallet(usdc("0.10"));
  assert.throws(() => w.wallet.setLimits({ prefillBelow: usdc("0.01") }), RangeError);
});
