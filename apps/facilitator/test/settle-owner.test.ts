// Two sellers' accounts may allow the same payment address: a settlement's result, its fee row and its webhooks belong to the
// account that handed the payment in. Also: ledger rows of a network this version doesn't know are left alone.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Hex } from "viem";
import { ERR } from "@allotrxyz/shared";
import { createFacilitator, MemorySettlementStore, settlementKey } from "@allotrxyz/facilitator";
import { createApp } from "../src/app.ts";
import { BillingStore, createBilling, createWebhooks, ethUsdSource, newWebhookSecret, webhookCipher, type GasReceipt } from "../src/billing/index.ts";
import { FakeChain, FakeWriter, fixture, networks, now } from "../../../packages/facilitator/test/helpers.ts";

const REAL: GasReceipt = { status: "success", gasUsed: 85_684n, effectiveGasPrice: 6_000_000n, l1Fee: 11_582_101_205n };
const HASH = `0x${"1".padStart(64, "0")}`;
type Answer = { success: boolean; errorReason?: string; transaction: string };

function setup(f = fixture()) {
  const chain = new FakeChain();
  const writer = new FakeWriter(chain);
  const settlements = new MemorySettlementStore();
  const store = new BillingStore(":memory:");
  const sent: { url: string; type: string }[] = [];
  const cipher = webhookCipher("ab".repeat(32));
  const webhooks = createWebhooks({
    store, cipher, network: "eip155:84532", log: () => {},
    send: async (url, body) => (sent.push({ url, type: (JSON.parse(body) as { type: string }).type }), { ok: true, status: 200 }),
  });
  const internal = `alk_internal_${"x".repeat(43)}`;
  const billing = createBilling({ store, receipt: async () => REAL, ethUsd: ethUsdSource({ fixed: 166_810_000_000n }), webhooks, log: () => {}, internal: { key: internal, payTo: [f.payTo] } });
  const app = createApp(createFacilitator({ chain, writer, store: settlements, networks, now }), { billing });
  const keys: Record<string, string> = { internal };
  for (const [name, account] of [["a", "acc-a"], ["a2", "acc-a"], ["b", "acc-b"]] as const) keys[name] = store.createKey(account, name).secret;
  keys["a-proxy"] = store.createKey("acc-a", "sell proxy", { sell: true }).secret;
  for (const account of ["acc-a", "acc-b"]) {
    store.addPayTo(account, f.payTo);
    const id = `wh_${account}`;
    store.addWebhook({ id, account, url: `https://${account}.example/hook`, events: ["settlement.succeeded", "settlement.failed"], secretEnc: cipher.encrypt(newWebhookSecret(), id, account), createdAt: 1 });
  }
  const settle = async (who: string, body: unknown) =>
    (await (await app.request("/settle", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${keys[who]}` }, body: JSON.stringify(body) })).json()) as Answer;
  return { f, writer, store, settlements, webhooks, billing, sent, settle };
}
const settled = () => new Promise((r) => setTimeout(r, 10));

test("a payment another account repeats while it waits: result, fee and webhook go to the account that handed it in", async () => {
  const s = setup();
  const req = await s.f.request();
  s.writer.receiptMode = "timeout";
  assert.equal((await s.settle("a", req)).errorReason, ERR.settlementPending);
  s.writer.receiptMode = "auto";
  for (const other of ["b", "internal"]) {
    const r = await s.settle(other, req);
    assert.deepEqual([r.success, r.errorReason, r.transaction], [false, ERR.duplicateSettlement, HASH]);
  }
  assert.equal((await s.settle("a2", req)).success, true); // the account counts, not the key
  await settled();
  await s.webhooks.deliver();
  assert.equal(s.store.listCharges("acc-a").length, 1);
  for (const other of ["acc-b", "_internal"]) assert.equal(s.store.listCharges(other).length, 0);
  assert.deepEqual(s.sent, [{ url: "https://acc-a.example/hook", type: "settlement.succeeded" }]);
  assert.equal(s.store.listRejections("acc-b").length, 0);
});

test("a sale handed in by the sell proxy is finished by the proxy, not by the same account's own key, and keeps its fee", async () => {
  const s = setup();
  const req = await s.f.request();
  s.writer.receiptMode = "timeout";
  assert.equal((await s.settle("a-proxy", req)).errorReason, ERR.settlementPending);
  s.writer.receiptMode = "auto";
  assert.equal((await s.settle("a", req)).errorReason, ERR.duplicateSettlement);
  assert.equal((await s.settle("a-proxy", req)).success, true);
  await settled();
  assert.ok(s.store.listCharges("acc-a")[0]?.share);
});

test("asked at the same moment by two accounts: one is sent, and the one that got the record has the success and the fee", async () => {
  for (let i = 0; i < 8; i++) {
    const s = setup();
    s.writer.sendDelayMs = 2;
    const req = await s.f.request();
    const first = i % 2 ? "a" : "b";
    const second = i % 2 ? "b" : "a";
    const [x, y, z] = await Promise.all([s.settle(first, req), s.settle(second, req), new Promise((r) => setTimeout(r, i)).then(() => s.settle(second, req))]);
    const owner = (await s.settlements.get(settlementKey(req.paymentPayload.payload.authorization.from, req.paymentPayload.payload.authorization.nonce)))?.owner;
    const winners = [x.success && `account:acc-${first}`, y.success && `account:acc-${second}`, z.success && `account:acc-${second}`].filter(Boolean);
    assert.deepEqual(winners, [owner]);
    await settled();
    assert.equal(s.store.listCharges(owner!.slice("account:".length)).length, 1);
    assert.equal(s.store.listCharges("acc-a").length + s.store.listCharges("acc-b").length, 1);
    assert.equal(s.writer.sent.length, 1);
  }
});

test("a transaction that reverts is reported to the account that handed the payment in, not to one that repeats it", async () => {
  const s = setup();
  const req = await s.f.request();
  s.writer.receiptMode = "timeout";
  await s.settle("a", req);
  s.writer.receiptMode = "reverted";
  assert.equal((await s.settle("b", req)).errorReason, ERR.duplicateSettlement);
  assert.equal((await s.settle("a", req)).errorReason, ERR.txFailed);
  await s.webhooks.deliver();
  assert.deepEqual(s.sent, [{ url: "https://acc-a.example/hook", type: "settlement.failed" }]);
});

test("without keys every request is the same caller's, as before", async () => {
  const chain = new FakeChain();
  const writer = new FakeWriter(chain);
  const app = createApp(createFacilitator({ chain, writer, store: new MemorySettlementStore(), networks, now }));
  const req = await fixture().request();
  const settle = async () => (await (await app.request("/settle", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(req) })).json()) as Answer;
  writer.receiptMode = "timeout";
  assert.equal((await settle()).errorReason, ERR.settlementPending);
  writer.receiptMode = "auto";
  assert.equal((await settle()).success, true);
  assert.equal((await settle()).errorReason, ERR.duplicateSettlement);
});

test("ledger rows of a network this version doesn't know: listed, but not priced, owed or collected", async () => {
  const s = setup();
  const id = "4".repeat(87) as Hex; // the shape of a Solana signature
  const row = { account: "acc-a", keyId: "k", payer: s.f.payer.address, payTo: s.f.payTo, amount: "1000" };
  const fee = { gasUsed: 1n, gasPrice: 1n, l1Fee: 0n, ethUsd: 1n, priceSource: "x", fee: 7n };
  s.store.insertCharge({ ...row, txHash: id });
  s.store.insertCharge({ ...row, txHash: `${id}5` as Hex });
  s.store.setChargeFee(`${id}5` as Hex, fee);
  const nothing = s.store.debt("acc-nobody");
  assert.deepEqual(s.store.debt("acc-a"), nothing);
  assert.deepEqual([s.store.pendingCharges().length, s.store.collectableCharges("acc-a").length, s.store.accountsWithCollectable().length], [0, 0, 0]);
  assert.equal(s.store.feeStats(0).count, 0);
  await s.billing.processPending();
  assert.equal(s.store.getCharge(id)?.fee, undefined);

  // A known one beside them is priced as ever; the list pages over all three
  s.store.insertCharge({ ...row, txHash: HASH as Hex });
  await s.billing.processPending();
  assert.ok(s.store.getCharge(HASH as Hex)?.fee);
  assert.deepEqual(s.store.collectableCharges("acc-a").map((c) => c.txHash), [HASH]);
  assert.equal(s.store.queryCharges("acc-a").charges.length, 3);
});

test("a pending settlement that turns out reverted is reported with its cost and the account", async () => {
  const told: unknown[] = [];
  const store = new BillingStore(":memory:");
  const billing = createBilling({
    store, ethUsd: ethUsdSource({ fixed: 1n }), log: () => {}, onReverted: (r) => told.push(r),
    receipt: async () => ({ status: "reverted", gasUsed: 40_000n, effectiveGasPrice: 6_000_000n, l1Fee: 7n }),
  });
  const txHash = `0x${"ab".repeat(32)}` as Hex;
  await billing.watchPending({ account: "acc", keyId: "k" }, { txHash, payer: "0x1111111111111111111111111111111111111111", payTo: "0x2222222222222222222222222222222222222222", amount: "1" }, { everyMs: 1 });
  assert.deepEqual(told, [{ txHash, payer: "0x1111111111111111111111111111111111111111", owner: "account:acc", gasCostWei: 240_000_000_007n }]);
  assert.equal(store.listCharges("acc").length, 0);
});
