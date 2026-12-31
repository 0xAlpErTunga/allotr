// Our share of sales made without code (the sell proxy's key): rates, the introductory period, carry, credit, collection, webhook.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Address } from "viem";
import { createFacilitator, MemorySettlementStore } from "@allotrxyz/facilitator";
import { createApp } from "../src/app.ts";
import { BillingStore, createBilling, createCredit, createWebhooks, DEFAULT_FEE_POLICY, DEFAULT_SELL_FEE, ethUsdSource, saleShare, sellFeeFromEnv, webhookCipher, type FeeGrantChain } from "../src/billing/index.ts";
import { ASSET, FakeChain, FakeWriter, fixture, networks, now, NOW } from "../../../packages/facilitator/test/helpers.ts";

const RECEIPT = { status: "success" as const, gasUsed: 85_684n, effectiveGasPrice: 1_000_000n, l1Fee: 0n }; // fee: the 0.001 USDC floor
const FLOOR = 1_000n;
const COLLECTOR = "0x00000000000000000000000000000000000000C1" as Address;
const OWNER = "0x00000000000000000000000000000000000000A1" as Address;
const DAY = 86_400;

function world(o: { available?: bigint; amount?: string } = {}) {
  const clock = { t: NOW };
  const store = new BillingStore(":memory:", { now: () => clock.t });
  const chain = new FakeChain();
  chain.balance = 10n ** 12n;
  const writer = new FakeWriter(chain);
  const grants = { available: o.available ?? 5_000_000n };
  const feeChain: FeeGrantChain = {
    collector: COLLECTOR, usdc: ASSET,
    grant: async () => ({ owner: OWNER, agent: COLLECTOR, token: ASSET, revoked: false, expiry: NOW + 999 * DAY }),
    available: async () => grants.available, balance: async () => 10n ** 12n, allowance: async () => 10n ** 12n,
  };
  const credit = createCredit({ store, chain: feeChain, fee: DEFAULT_FEE_POLICY, now: () => clock.t * 1000, policy: undefined });
  const webhooks = createWebhooks({ store, cipher: webhookCipher("11".repeat(32)), network: "eip155:84532", now: () => clock.t * 1000, log: () => {} });
  const jobs: Promise<unknown>[] = [];
  const billing = createBilling({ store, credit, webhooks, receipt: async () => RECEIPT, ethUsd: ethUsdSource({ fixed: 166_810_000_000n }), now: () => clock.t * 1000, log: () => {} });
  const record = billing.recordSettlement;
  billing.recordSettlement = (...a) => { const j = record(...a); if (j) jobs.push(j); return j; };
  const app = createApp(createFacilitator({ chain, writer, store: new MemorySettlementStore(), networks, now }), { billing });
  const f = fixture();
  store.addPayTo("s", f.payTo);
  store.addFeeGrant("s", 1n, OWNER);
  const sell = store.createKey("s", "sell proxy", { sell: true }).secret;
  const own = store.createKey("s", "my server").secret;
  const pay = async (key: string, amount: string, path = "/settle") => {
    const body = await f.request({ requirements: { amount }, auth: { value: amount } });
    const res = await app.request(path, { method: "POST", body: JSON.stringify(body), headers: { authorization: `Bearer ${key}`, "content-type": "application/json" } });
    await Promise.all(jobs);
    return { status: res.status, body: (await res.json()) as { success?: boolean; isValid?: boolean; error?: string; transaction?: `0x${string}` } };
  };
  const row = (r: { body: { transaction?: `0x${string}` } }) => store.getCharge(r.body.transaction!)!;
  return { store, credit, billing, clock, sell, own, pay, row, writer, grants };
}

test("share: rounded down, the fraction carried to the next sale", () => {
  assert.deepEqual(saleShare(10_000n, 0n, 200), { share: 200n, carry: 0n });
  assert.deepEqual(saleShare(10_001n, 0n, 100), { share: 100n, carry: 100n });
  let carry = 0n, sum = 0n;
  for (let i = 0; i < 100; i++) {
    const r = saleShare(10_001n, carry, 100);
    sum += r.share;
    carry = r.carry;
  }
  assert.equal(sum, 10_001n); // exactly 1% of 100 sales
  assert.throws(() => saleShare(1n, 10_000n, 100));
});

test("rates from the environment: defaults, limits, the intro rate is never the higher one", () => {
  assert.deepEqual(sellFeeFromEnv({}), { bps: 200, introBps: 100, introDays: 90 });
  assert.deepEqual(sellFeeFromEnv({ SELL_FEE_BPS: "50" }), { bps: 50, introBps: 50, introDays: 90 });
  for (const bad of [{ SELL_FEE_BPS: "2.5" }, { SELL_FEE_BPS: "9000" }, { SELL_FEE_INTRO_BPS: "300" }, { SELL_FEE_INTRO_DAYS: "-1" }]) assert.throws(() => sellFeeFromEnv(bad), JSON.stringify(bad));
});

test("a sale through the sell proxy owes the settlement fee plus the share; the same account's own server owes only the fee", async () => {
  const w = world();
  const sale = w.row(await w.pay(w.sell, "1000000"));
  assert.deepEqual([sale.fee, sale.share, sale.shareBps], [String(FLOOR + 20_000n), "20000", 200]);
  const own = w.row(await w.pay(w.own, "1000000"));
  assert.deepEqual([own.fee, own.share, own.shareBps], [String(FLOOR), undefined, undefined]);
  // An ordinary key doesn't start anything either
  const other = world();
  await other.pay(other.own, "10000");
  assert.equal(other.store.sellTerms("s"), undefined);
});

test("introductory rate: 90 days from the first paid sale; pausing, a new approval or a new key never move it; past sales keep their rate", async () => {
  const w = world();
  w.store.setSellIntro("s", true);
  assert.equal(w.store.sellRate("s", DEFAULT_SELL_FEE), 100);
  w.clock.t += 40 * DAY; // approved long before the first sale: nothing has started
  assert.equal(w.store.sellTerms("s")!.introUntil, undefined);
  const first = w.row(await w.pay(w.sell, "1000000"));
  assert.equal(first.share, "10000");
  const until = w.store.sellTerms("s")!.introUntil!;
  assert.equal(until, w.clock.t + 90 * DAY);
  w.store.setSellIntro("s", false);
  w.store.setSellIntro("s", true);
  const again = w.store.createKey("s", "published again", { sell: true }).secret;
  w.clock.t = until - 1;
  assert.equal(w.row(await w.pay(again, "1000000")).shareBps, 100);
  w.clock.t = until;
  const later = w.row(await w.pay(again, "1000000"));
  assert.deepEqual([later.share, later.shareBps], ["20000", 200]);
  assert.equal(w.store.sellTerms("s")!.introUntil, until);
  assert.equal(w.store.getCharge(first.txHash)!.share, "10000");
});

test("without the introductory rate at the first sale it can't be switched on later", async () => {
  const w = world();
  w.store.setSellIntro("s", false);
  await w.pay(w.sell, "10000");
  w.store.setSellIntro("s", true);
  assert.equal(w.store.sellRate("s", DEFAULT_SELL_FEE), 200);
  assert.deepEqual(w.store.sellTerms("s"), { intro: false, firstSaleAt: NOW });
});

test("credit: a sale whose share the fee grant can't pay is refused before the work and before settlement; a big one isn't stopped by the debt cap", async () => {
  const w = world({ available: 1_500_000n }); // 1.5 USDC left to collect
  const big = await w.pay(w.sell, "100000000", "/verify"); // 100 USDC → 2 USDC
  assert.deepEqual([big.status, big.body.error], [402, "fee_credit_insufficient"]);
  assert.equal((await w.pay(w.sell, "100000000")).status, 402);
  assert.equal(w.writer.sent.length, 0);
  // The same payment on the seller's own server only needs the settlement fee
  assert.equal((await w.pay(w.own, "100000000", "/verify")).status, 200);
  const x = world({ available: 5_000_000n });
  assert.equal((await x.pay(x.sell, "100000000", "/verify")).body.isValid, true);
  assert.equal(x.row(await x.pay(x.sell, "100000000")).fee, String(2_000_000n + FLOOR)); // far above a new account's debt cap (0.50)
  assert.equal(x.credit.debtCap("s") < 2_000_000n, true);
  assert.equal(x.credit.due("s"), true);
  // … which leaves room for the next small sale, since a share isn't gas we spent
  assert.equal((await x.pay(x.sell, "10000")).status, 200);
});

test("the shares of sales settling at the same moment are reserved together", async () => {
  const w = world({ available: 2_500_000n });
  const caller = { account: "s", keyId: "k", sell: true as const };
  const a = await w.billing.reserve(caller, undefined, "100000000");
  assert.equal(a.ok, true);
  assert.equal((await w.billing.reserve(caller, undefined, "100000000")).ok, false);
  if (a.ok) a.release();
  assert.equal((await w.billing.reserve(caller, undefined, "100000000")).ok, true);
});

test("one big share doesn't change what others are asked for: estimates and the public average leave shares out", async () => {
  const w = world();
  await w.pay(w.sell, "50000000");
  assert.equal(w.store.recentCosts(0).maxFee, FLOOR);
  assert.deepEqual(w.store.feeStats(0), { count: 1, total: FLOOR });
  assert.equal(w.store.debt("s").computed, 1_000_000n + FLOOR);
  assert.equal(w.store.chargeSummary("s").fee, 1_000_000n + FLOOR);
});

test("collection takes fee and share together; a failed settlement owes nothing; a repeated one owes once", async () => {
  const w = world();
  const sale = await w.pay(w.sell, "1000000");
  const c = w.store.createCollection("s", 1n, w.store.collectableCharges("s").map((x) => x.txHash))!;
  assert.equal(c.amount, 20_000n + FLOOR);
  w.writer.receiptMode = "reverted";
  assert.equal((await w.pay(w.sell, "1000000")).body.success, false);
  assert.equal(w.store.listCharges("s").length, 1);
  const caller = { account: "s", keyId: "k", sell: true as const };
  assert.equal(w.billing.recordSettlement(caller, { txHash: sale.body.transaction!, payer: OWNER, payTo: OWNER, amount: "1000000" }), undefined);
  assert.equal(w.store.getCharge(sale.body.transaction!)!.share, "20000");
});

test("webhook: the share stands next to the whole fee for a sale without code, and is absent for everything else", async () => {
  const w = world();
  w.store.addWebhook({ id: "wh1", account: "s", url: "https://x.example/h", events: ["settlement.succeeded"], secretEnc: "x", createdAt: 1 });
  await w.pay(w.sell, "1000000");
  await w.pay(w.own, "1000000");
  const data = w.store.dueDeliveries(10, 10, 10).map((d) => (JSON.parse(d.body) as { data: Record<string, unknown> }).data);
  assert.equal(data.length, 2);
  const sold = data.find((d) => "saleShare" in d)!;
  assert.deepEqual([sold.fee, sold.saleShare], ["21000", { amount: "20000", percent: 2 }]);
  const plain = data.find((d) => d !== sold)!;
  assert.deepEqual(Object.keys(plain).sort(), ["amount", "fee", "payTo", "payer", "settledAt", "transaction"]);
});

test("credit: one sale's fee must fit one grant, not all of them together; largestSaleShare says how far one reaches", async () => {
  const w = world({ available: 1_000_000n }); // 1 USDC a day …
  w.store.addFeeGrant("s", 2n, OWNER); // … in each of two grants
  const refused = await w.pay(w.sell, "75000000", "/verify"); // 75 USDC → 1.5
  assert.deepEqual([refused.status, refused.body.error], [402, "fee_credit_insufficient"]);
  assert.equal((await w.pay(w.sell, "75000000")).status, 402);
  assert.equal(w.writer.sent.length, 0);
  const share = await w.credit.largestSaleShare("s"); // less twice the floor for the settlement fee
  assert.equal(share, 998_000n);
  const most = (share * 10_000n) / 200n; // 49.9 USDC
  assert.equal((await w.pay(w.sell, String(most + 100n), "/verify")).status, 402);
  assert.equal((await w.pay(w.sell, String(most - 100n), "/verify")).body.isValid, true);
  assert.equal((await w.pay(w.own, "75000000", "/verify")).body.isValid, true); // no share, no limit of this kind
});

test("a fee computed by an older version without the share is computed again; one that is already in a collection stays", () => {
  const path = join(mkdtempSync(join(tmpdir(), "sell-fee-")), "b.db");
  const store = new BillingStore(path, { now: () => NOW });
  const tx = (n: number) => `0x${String(n).repeat(64)}` as `0x${string}`;
  for (const n of [1, 2, 3]) store.insertCharge({ txHash: tx(n), account: "s", keyId: "k", payer: OWNER, payTo: OWNER, amount: "1000000" }, DEFAULT_SELL_FEE);
  const gas = { gasUsed: 1n, gasPrice: 1n, l1Fee: 0n, ethUsd: 1n, priceSource: "fixed", fee: FLOOR };
  store.setChargeFee(tx(1), gas);
  store.addFeeGrant("s", 1n, OWNER);
  // What the version before the share writes: the settlement fee alone
  const old = new DatabaseSync(path);
  old.prepare("UPDATE fac_charges SET fee = '1000' WHERE tx_hash IN (?, ?)").run(tx(2), tx(3));
  old.close();
  store.createCollection("s", 1n, [tx(3)]);
  store.close();
  const again = new BillingStore(path, { now: () => NOW });
  assert.equal(again.getCharge(tx(1))!.fee, "21000");
  assert.equal(again.getCharge(tx(2))!.fee, undefined);
  assert.equal(again.getCharge(tx(3))!.fee, "1000");
  assert.deepEqual(again.pendingCharges().map((c) => c.txHash), [tx(2)]);
  again.setChargeFee(tx(2), gas);
  assert.equal(again.getCharge(tx(2))!.fee, "21000");
});

test("a sale paid through Circle owes our share alone, at the seller's rate, with the fraction carried and one row per payment", () => {
  const store = new BillingStore(":memory:", { now: () => NOW });
  const sale = (n: number, amount: string) => ({ transferId: `00000000-0000-4000-8000-00000000000${n}`, account: "s", keyId: "k", payer: OWNER, payTo: OWNER, amount });
  store.setSellIntro("s", true);
  const first = store.insertGatewaySale(sale(1, "5000"), DEFAULT_SELL_FEE)!;
  assert.deepEqual([first.fee, first.share, first.shareBps], ["50", "50", 100]); // the introductory rate starts with it
  assert.ok(store.sellTerms("s")!.introUntil);
  assert.equal(store.insertGatewaySale(sale(1, "5000"), DEFAULT_SELL_FEE), undefined);
  assert.equal(store.insertGatewaySale(sale(2, "2050"), DEFAULT_SELL_FEE)!.fee, "20"); // 20.5
  assert.equal(store.insertGatewaySale(sale(3, "2050"), DEFAULT_SELL_FEE)!.fee, "21"); // 20.5 + 0.5
  assert.deepEqual([store.debt("s").computed, store.debt("s").uncomputed, store.pendingCharges().length], [91n, 0, 0]);
});

test("a sale paid through Circle is free without a rate: nothing is owed and the introductory period doesn't start", () => {
  const store = new BillingStore(":memory:", { now: () => NOW });
  store.setSellIntro("s", true);
  const c = store.insertGatewaySale({ transferId: "00000000-0000-4000-8000-000000000001", account: "s", keyId: "k", payer: OWNER, payTo: OWNER, amount: "5000" }, undefined)!;
  assert.deepEqual([c.fee, c.share, c.shareBps], ["0", "0", 0]);
  assert.equal(store.sellTerms("s")!.firstSaleAt, undefined);
  assert.deepEqual([store.debt("s").computed, store.debt("s").uncomputed], [0n, 0]);
});
