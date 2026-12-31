// Spending wallet plugin: when and how much to top up; working together with createPaidFetch.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createFacilitator, MemorySettlementStore } from "@allotrxyz/facilitator";
import { paymentMiddleware } from "@allotrxyz/server";
import { FakeChain, FakeWriter, NOW, networks } from "../../facilitator/test/helpers.ts";
import { createPaidFetch, createSpendingWallet, TopUpError, BASE_SEPOLIA_USDC, usdc } from "../src/index.ts";

// Fake wallet with an in-memory balance: top-ups raise the balance, payments lower it.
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

test("no top-up if the balance is enough", async () => {
  const w = fakeWallet(usdc("0.10"));
  await w.wallet.ensure(usdc("0.01"));
  assert.deepEqual(w.topUps, []);
});

test("tops up at least topUpAmount if the balance would drop below the threshold after the payment", async () => {
  const w = fakeWallet(usdc("0.025"));
  await w.wallet.ensure(usdc("0.01")); // 0.015 < 0.02 threshold
  assert.deepEqual(w.topUps, [usdc("0.10")]);
});

test("large payment: tops up the shortfall + threshold", async () => {
  const w = fakeWallet(0n);
  await w.wallet.ensure(usdc("0.30"));
  assert.deepEqual(w.topUps, [usdc("0.32")]);
});

test("a payment above the per-top-up cap is rejected", async () => {
  const w = fakeWallet(0n);
  await assert.rejects(w.wallet.ensure(usdc("0.80")), TopUpError);
  assert.deepEqual(w.topUps, []);
});

test("two concurrent payments make a single top-up", async () => {
  const w = fakeWallet(0n, { delayMs: 10 });
  await Promise.all([w.wallet.ensure(usdc("0.01")), w.wallet.ensure(usdc("0.01"))]);
  assert.deepEqual(w.topUps, [usdc("0.10")]);
});

test("concurrent payments count in-flight amounts: together they don't overdraw the balance", async () => {
  // What happened live: 0.019 balance, three concurrent 0.01 payments; each saw the balance as "enough".
  const w = fakeWallet(usdc("0.05")); // threshold 0.02
  const releases = await Promise.all([1, 2, 3, 4].map(() => w.wallet.ensure(usdc("0.01"))));
  // 0.05 → 0.04 → 0.03 → 0.02 (at the threshold, enough) → a 4th payment would drop it to 0.01: top-up
  assert.deepEqual(w.topUps, [usdc("0.10")]);
  assert.equal(w.wallet.inFlight(), usdc("0.04"));
  releases.forEach((r) => r());
  releases[0](); // a second call is harmless
  assert.equal(w.wallet.inFlight(), 0n);
});

test("refundAll: no refund while a payment is in flight; afterwards refunds the whole balance", async () => {
  const w = fakeWallet(usdc("0.05"));
  const release = await w.wallet.ensure(usdc("0.01"));
  assert.deepEqual(await w.wallet.refundAll(), { refunded: false, reason: "a payment is awaiting its result" });
  release();
  assert.deepEqual(await w.wallet.refundAll(), { refunded: true, amount: usdc("0.05"), txHash: "0xiade" });
  assert.deepEqual(await w.wallet.refundAll(), { refunded: false, reason: "wallet is empty" });
  assert.deepEqual(w.refunds, [usdc("0.05")]);
});

test("a top-up error comes back as TopUpError with its cause", async () => {
  const w = fakeWallet(0n, { failTopUp: true });
  await assert.rejects(w.wallet.ensure(usdc("0.01")), (e: unknown) => e instanceof TopUpError && /transfer-amount-exceeded/.test((e as Error).message));
});

// ── Buffer target (top up to the target) ──────────────────────────────────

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

test("target: below the threshold, tops the post-payment balance up to the target; no top-ups until the buffer runs out", async () => {
  const w = targetWallet(0n);
  for (let i = 0; i < 20; i++) {
    const release = await w.wallet.ensure(usdc("0.05"));
    w.spend(usdc("0.05"));
    release();
  }
  // first payment: 0 → 1.05 topped up (1.00 after payment); 19 more payments of 0.05 use 0.95 → balance 0.05, above the threshold
  assert.deepEqual(w.topUps, [usdc("1.05")]);
  await w.wallet.ensure(usdc("0.05")); // 0.05 - 0.05 = 0 < 0.02 → back up to the target
  assert.deepEqual(w.topUps, [usdc("1.05"), usdc("1")]);
});

test("target: capped by the grant limit (maxAvailable); if not even enough for the payment, no top-up is attempted", async () => {
  const w = targetWallet(0n, { cap: usdc("0.30") });
  await w.wallet.ensure(usdc("0.05"));
  assert.deepEqual(w.topUps, [usdc("0.30")]);
  const z = targetWallet(0n, { cap: usdc("0.01") });
  await assert.rejects(z.wallet.ensure(usdc("0.05")), (e: unknown) => e instanceof TopUpError && /grant limit isn't enough/.test((e as Error).message));
  assert.deepEqual(z.topUps, []);
});

test("setLimits: settings change at runtime; invalid settings are rejected and the old ones stay", async () => {
  const w = targetWallet(0n);
  w.wallet.setLimits({ target: usdc("0.20") });
  await w.wallet.ensure(usdc("0.05"));
  assert.deepEqual(w.topUps, [usdc("0.25")]);
  assert.throws(() => w.wallet.setLimits({ target: usdc("0.01") }), RangeError); // below the threshold
  assert.throws(() => w.wallet.setLimits({ target: usdc("3") }), RangeError); // above the per-top-up cap
  assert.equal(w.wallet.limits().target, usdc("0.20"));
});

// With createPaidFetch: real middleware + embedded facilitator + fake chain.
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

test("paidFetch: tops up before signing, then pays", async () => {
  const w = fakeWallet(0n);
  const { paidFetch, writer } = world(w);
  assert.equal((await paidFetch("http://api.test/x")).status, 200);
  assert.deepEqual(w.topUps, [usdc("0.10")]);
  assert.equal(writer.sent.length, 1);
  assert.equal(w.wallet.inFlight(), 0n); // the in-flight amount is released once the result arrives
});

test("paidFetch: if the top-up fails nothing is signed and the budget reservation is released", async () => {
  const w = fakeWallet(0n, { failTopUp: true });
  const { paidFetch, writer } = world(w, usdc("0.05"));
  await assert.rejects(paidFetch("http://api.test/x"), TopUpError);
  assert.equal(writer.sent.length, 0);
  assert.equal((await paidFetch.ledger.entries()).length, 0);
  assert.equal(await paidFetch.ledger.remaining(), usdc("0.05"));
});

test("paidFetch: no pointless top-up if the budget isn't enough", async () => {
  const w = fakeWallet(0n);
  const { paidFetch } = world(w, usdc("0.005"));
  await assert.rejects(paidFetch("http://api.test/x"));
  assert.deepEqual(w.topUps, []);
});

// For background top-ups: a fake wallet whose top-up request is finished manually (controlled).
function prefillWallet(start: bigint, opts: { fail?: boolean; defer?: () => Promise<boolean> } = {}) {
  let balance = start;
  const topUps: bigint[] = [];
  const errors: string[] = [];
  let release: (() => void) | undefined;
  const wallet = createSpendingWallet({
    balanceOf: async () => balance,
    topUp: async (amount) => {
      await new Promise<void>((r) => (release = r)); // waits until the test says "confirmed on-chain"
      if (opts.fail) throw new Error("relay down");
      topUps.push(amount);
      balance += amount;
      return { txHash: `0x${topUps.length}` };
    },
    threshold: usdc("0.02"),
    target: usdc("0.20"),
    prefillBelow: usdc("0.10"),
    onBackgroundError: (e) => errors.push(e.message),
    ...(opts.defer ? { deferBackground: opts.defer } : {}),
  });
  const confirm = async () => {
    while (!release) await new Promise((r) => setTimeout(r, 1));
    const r = release;
    release = undefined;
    r();
  };
  return { wallet, topUps, errors, confirm, spend: (a: bigint) => { balance -= a; }, balance: () => balance };
}

test("background: when the balance drops below the target (but above the threshold) the payment doesn't wait; the top-up fills to the target in the background", async () => {
  const w = prefillWallet(usdc("0.12"));
  const done = await w.wallet.ensure(usdc("0.05")); // afterwards 0.07 < 0.10 → background; the payment goes through immediately
  assert.deepEqual(w.topUps, []); // the top-up isn't finished yet but the payment wasn't held up
  w.spend(usdc("0.05"));
  done();
  await w.confirm();
  await w.wallet.settled();
  assert.deepEqual(w.topUps, [usdc("0.13")]); // 0.07 → 0.20
  assert.equal(w.balance(), usdc("0.20"));
});

test("background: while a top-up is running, a payment the balance can't cover doesn't start a second one, it waits", async () => {
  const w = prefillWallet(usdc("0.12"));
  (await w.wallet.ensure(usdc("0.05")))(); // background started (0.13 incoming)
  w.spend(usdc("0.05")); // balance 0.07
  const p = w.wallet.ensure(usdc("0.06")); // afterwards 0.01 < threshold → waits for the background one
  await w.confirm(); // background top-up confirmed → balance 0.20
  (await p)();
  assert.deepEqual(w.topUps, [usdc("0.13")]); // a single top-up
});

test("background: if the top-up fails the payment isn't affected and the error is reported", async () => {
  const w = prefillWallet(usdc("0.12"), { fail: true });
  (await w.wallet.ensure(usdc("0.05")))();
  await w.confirm();
  await w.wallet.settled();
  assert.deepEqual(w.topUps, []);
  assert.deepEqual(w.errors, ["relay down"]);
});

test("the background threshold can't be below the top-up threshold", () => {
  const w = fakeWallet(usdc("0.10"));
  assert.throws(() => w.wallet.setLimits({ prefillBelow: usdc("0.01") }), RangeError);
});

test("balance already covers the payment: a buffer top-up the grant can't give (0 available) is skipped, the payment proceeds", async () => {
  let balance = usdc("0.03");
  const topUps: bigint[] = [];
  const wallet = createSpendingWallet({
    balanceOf: async () => balance,
    topUp: async (a) => (topUps.push(a), (balance += a), { txHash: "0x1" }),
    threshold: usdc("0.05"),
    target: usdc("1"),
    maxAvailable: async () => 0n,
  });
  const done = await wallet.ensure(usdc("0.01")); // after 0.02 < threshold, but 0.03 covers 0.01
  done();
  assert.deepEqual(topUps, []);
});

test("balance already covers the payment: a failing buffer top-up is reported and the payment proceeds (no TopUpError)", async () => {
  const errors: string[] = [];
  const wallet = createSpendingWallet({
    balanceOf: async () => usdc("0.03"),
    topUp: async () => { throw new Error("relay down"); },
    threshold: usdc("0.05"),
    target: usdc("1"),
    onBackgroundError: (e) => errors.push(e.message),
  });
  (await wallet.ensure(usdc("0.01")))();
  assert.deepEqual(errors, ["relay down"]);
  // A payment the balance can't cover still fails closed
  await assert.rejects(wallet.ensure(usdc("0.05")), TopUpError);
});

test("overshoot: the background prefill fills only to the target and is skipped when that's below the minimum top-up; the floor applies in the threshold path", async () => {
  let balance = usdc("1.40");
  const topUps: bigint[] = [];
  let release: (() => void) | undefined;
  const wallet = createSpendingWallet({
    balanceOf: async () => balance,
    topUp: async (a) => {
      await new Promise<void>((r) => (release = r));
      topUps.push(a);
      balance += a;
      return { txHash: "0x1" };
    },
    threshold: usdc("0.05"),
    target: usdc("2"),
    topUpAmount: usdc("1"),
    prefillBelow: usdc("1"),
  });
  const confirm = async () => {
    while (!release) await new Promise((r) => setTimeout(r, 1));
    const r = release;
    release = undefined;
    r();
  };
  // after 0.40 < 1 (prefill): target − after = 1.60 ≥ min → tops up exactly 1.60 (not more)
  (await wallet.ensure(usdc("1")))();
  balance -= usdc("1");
  await confirm();
  await wallet.settled();
  assert.deepEqual(topUps, [usdc("1.60")]);
  assert.equal(balance, usdc("2"));

  wallet.setLimits({ target: usdc("1.50"), prefillBelow: usdc("1") });
  topUps.length = 0;
  // balance 2.00, pay 1.10 → after 0.90 < 1 (prefill): target − after = 0.60 < min 1 → skipped
  (await wallet.ensure(usdc("1.10")))();
  balance -= usdc("1.10");
  await wallet.settled();
  assert.deepEqual(topUps, []);
  // threshold path: balance 0.90, pay 0.88 → after 0.02 < 0.05: need = 1.48, floor 1 doesn't raise it
  const p = wallet.ensure(usdc("0.88"));
  await confirm();
  (await p)();
  assert.deepEqual(topUps, [usdc("1.48")]);
});

test("active(): true while a top-up/refund is running or a payment awaits its result", async () => {
  const w = fakeWallet(usdc("0.01"), { delayMs: 30 });
  assert.equal(w.wallet.active(), false);
  const p = w.wallet.ensure(usdc("0.005")); // needs a top-up (slow)
  assert.equal(w.wallet.active(), true);
  const release = await p;
  assert.equal(w.wallet.active(), true); // the payment is in flight
  release();
  assert.equal(w.wallet.active(), false);
  const r = w.wallet.refundAll();
  assert.equal(w.wallet.active(), true);
  await r;
  assert.equal(w.wallet.active(), false);
});

test("deferBackground: optional top-ups are skipped while it says so; the top-up a payment needs still happens", async () => {
  let defer = true;
  const w = prefillWallet(usdc("0.12"), { defer: async () => defer });
  (await w.wallet.ensure(usdc("0.05")))(); // 0.07 < 0.10 → would prefill, deferred
  w.spend(usdc("0.05"));
  await w.wallet.settled();
  assert.deepEqual(w.topUps, []);
  (await w.wallet.ensure(usdc("0.06")))(); // 0.01 < threshold but covered → refresh, deferred too
  w.spend(usdc("0.06"));
  assert.deepEqual(w.topUps, []);
  const pay = w.wallet.ensure(usdc("0.05")); // balance 0.01 can't cover 0.05 → required top-up, never deferred
  await w.confirm();
  (await pay)();
  assert.equal(w.topUps.length, 1);
  defer = false;
});

test("background: a minimum top-up above target − threshold doesn't rule the prefill out; it's then at least target − threshold", async () => {
  let balance = usdc("1");
  const topUps: bigint[] = [];
  const wallet = createSpendingWallet({
    balanceOf: async () => balance,
    topUp: async (a) => {
      topUps.push(a);
      balance += a;
      return { txHash: "0x1" };
    },
    threshold: usdc("0.05"),
    target: usdc("1"),
    topUpAmount: usdc("1"), // = the target: target − after can never reach it while the balance is above the threshold
    prefillBelow: usdc("0.50"),
  });
  // after 0.40 < 0.50 (prefill): target − after = 0.60 < 0.95 (target − threshold) → skipped, a small top-up isn't worth its gas
  (await wallet.ensure(usdc("0.60")))();
  balance -= usdc("0.60");
  await wallet.settled();
  assert.deepEqual(topUps, []);
  // after exactly at the threshold (0.05): target − after = 0.95 → the prefill runs in the background, to the target, not above it
  (await wallet.ensure(usdc("0.35")))();
  balance -= usdc("0.35");
  await wallet.settled();
  assert.deepEqual(topUps, [usdc("0.95")]);
  assert.equal(balance, usdc("1"));
});

test("a balance read from a node that hasn't seen the last top-up yet doesn't cause a second one; money really spent does", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let balance = usdc("0.05"), shown: bigint | undefined;
  const topUps: bigint[] = [];
  const wallet = createSpendingWallet({
    balanceOf: async () => shown ?? balance,
    topUp: async (amount) => (topUps.push(amount), (balance += amount), { txHash: "0x1" }),
    threshold: usdc("0.02"), target: usdc("2"), prefillBelow: usdc("0.04"),
  });
  const pay = async (amount: bigint) => {
    let ready = false;
    const p = wallet.ensure(amount).then((release) => ((ready = true), release()));
    for (let i = 0; i < 30 && !ready; i++) {
      await new Promise((r) => setImmediate(r));
      if (i === 10) shown = undefined; // the node has caught up
      if (i === 20) t.mock.timers.tick(1_500);
    }
    await p;
    balance -= amount;
  };
  await pay(usdc("0.04")); // tops up to 2
  assert.equal(topUps.length, 1);
  shown = usdc("0.05"); // from before the top-up
  await pay(usdc("0.04"));
  assert.equal(topUps.length, 1);
  shown = usdc("0.05");
  await pay(usdc("0.02")); // enough for this payment: no refresh in the background either
  await wallet.settled();
  assert.equal(topUps.length, 1);
  balance = usdc("0.01"); // really spent
  await pay(usdc("0.04"));
  assert.equal(topUps.length, 2);
});
