// The fee of Circle Gateway payments: a share of the amount, kept in the same ledger as ordinary settlement fees.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { getAddress, type Address, type Hex } from "viem";
import { NETWORKS, authorizationTypes, gatewayDomain, gatewayExtra, type GatewayApi, type PaymentRequirements } from "@allotrxyz/shared";
import { createFacilitator, MemorySettlementStore } from "@allotrxyz/facilitator";
import { createApp } from "../src/app.ts";
import {
  BillingStore, createBilling, createCredit, DEFAULT_FEE_POLICY, DEFAULT_GATEWAY_FEE, NO_GATEWAY_FEE, ethUsdSource, gatewayFee, type FeeGrantChain,
} from "../src/billing/index.ts";
import { FakeChain, FakeWriter, NETWORK, NOW, fixture, networks, now, randomNonce } from "../../../packages/facilitator/test/helpers.ts";

const N = NETWORKS["base-sepolia"];
const A = "0x00000000000000000000000000000000000000Ab" as Address;

test("1% of the amount, no minimum, never above the smallest ordinary fee; the remainder is carried, not rounded up", () => {
  assert.deepEqual(gatewayFee(10_000n, 0n), { fee: 100n, carry: 0n }); // 0.01 USDC → 0.0001
  assert.deepEqual(gatewayFee(1_000n, 0n), { fee: 10n, carry: 0n }); // 0.001 → 0.00001
  assert.deepEqual(gatewayFee(10n, 0n), { fee: 0n, carry: 1_000n }); // 0.00001 → a tenth of a µUSDC
  assert.deepEqual(gatewayFee(100_000n, 0n), { fee: 1_000n, carry: 0n });
  assert.deepEqual(gatewayFee(50_000_000n, 7n), { fee: DEFAULT_GATEWAY_FEE.max, carry: 7n });
  // 1,000 payments of 10 µUSDC = 10,000 µUSDC sold → exactly 100 µUSDC of fees
  let carry = 0n, total = 0n;
  for (let i = 0; i < 1000; i++) {
    const r = gatewayFee(10n, carry);
    carry = r.carry;
    total += r.fee;
  }
  assert.equal(total, 100n);
  assert.equal(carry, 0n);
  assert.throws(() => gatewayFee(1n, 10_000n));
});

test("ledger: the row is complete at once, one per transfer, the remainder is per account, and gas averages ignore it", () => {
  const store = new BillingStore(":memory:");
  const feeOf = (amount: bigint) => (carry: bigint) => gatewayFee(amount, carry);
  const row = (transferId: string, account = "acc") => ({ transferId, account, keyId: "k", payer: A, payTo: A, amount: "150" });
  const id = randomUUID();
  assert.equal(store.insertGatewayCharge(row(id), feeOf(150n))?.fee, "1"); // 1.5 → 1, a half carried
  assert.equal(store.insertGatewayCharge(row(id.toUpperCase()), feeOf(150n)), undefined); // the same transfer: no row, carry unchanged
  assert.equal(store.insertGatewayCharge(row(randomUUID(), "other"), feeOf(150n))?.fee, "1");
  assert.equal(store.insertGatewayCharge(row(randomUUID()), feeOf(150n))?.fee, "2"); // 1.5 + 0.5
  assert.equal(store.pendingCharges().length, 0); // nothing for the receipt job
  assert.equal(store.debt("acc").computed, 3n);
  assert.equal(store.debt("acc").uncomputed, 0);
  assert.equal(store.feeStats(0).count, 0);
  assert.equal(store.recentCosts(0).gasCostsMicro.length, 0);
  store.close();
});

function hosted(fee = DEFAULT_GATEWAY_FEE) {
  const f = fixture();
  let settles = 0;
  const api: GatewayApi = {
    verify: async () => ({ isValid: true }),
    settle: async (_p, r) => (settles++, { success: true, transaction: randomUUID(), network: r.network }),
    transferByNonce: async () => null,
  };
  const chain = new FakeChain();
  const facilitator = createFacilitator({
    chain, writer: new FakeWriter(chain), store: new MemorySettlementStore(), networks, now,
    gateway: { wallets: { [NETWORK]: getAddress(N.gateway!.wallet) }, api },
  });
  let ms = NOW * 1000;
  const store = new BillingStore(":memory:", { now: () => Math.floor(ms / 1000) });
  const collector = "0x00000000000000000000000000000000000000Cc" as Address;
  const usdc = getAddress(N.usdc.address);
  const owner = f.payTo;
  const grants: FeeGrantChain = {
    collector: getAddress(collector), usdc,
    grant: async () => ({ owner, agent: getAddress(collector), token: usdc, revoked: false, expiry: NOW + 86_400 * 30 }),
    available: async () => 1_000_000n, balance: async () => 1_000_000n, allowance: async () => 1_000_000n,
  };
  const credit = createCredit({ store, chain: grants, fee: DEFAULT_FEE_POLICY, now: () => ms });
  const billing = createBilling({ store, receipt: async () => null, ethUsd: ethUsdSource({ fixed: 166_810_000_000n }), credit, gatewayFee: fee });
  const { secret } = store.createKey("acc", "test");
  store.addPayTo("acc", f.payTo);
  const app = createApp(facilitator, { billing });
  const request = async (amount: string) => {
    const r: PaymentRequirements = { ...f.requirements, amount, maxTimeoutSeconds: 604_900, extra: gatewayExtra(N) };
    const authorization = { from: f.payer.address, to: f.payTo, value: amount, validAfter: "0", validBefore: String(NOW + 604_900), nonce: randomNonce() as Hex };
    const signature = await f.payer.signTypedData({
      domain: gatewayDomain(N), types: authorizationTypes, primaryType: "TransferWithAuthorization",
      message: { ...authorization, value: BigInt(amount), validAfter: 0n, validBefore: BigInt(authorization.validBefore) },
    });
    return { x402Version: 2, paymentRequirements: r, paymentPayload: { x402Version: 2, accepted: r, payload: { signature, authorization } } };
  };
  const settle = async (body: unknown) =>
    app.request("/settle", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}` }, body: JSON.stringify(body) });
  return { app, store, credit, owner, request, settle, settles: () => settles, advance: (s: number) => (ms += s * 1000) };
}

test("keyed /settle: 0.001 USDC costs the seller 0.00001; a repeat costs nothing; no fee grant = 402 before Circle is asked", async () => {
  const h = hosted();
  assert.equal((await h.settle(await h.request("1000"))).status, 402);
  assert.equal(h.settles(), 0);

  h.store.addFeeGrant("acc", 1n, h.owner);
  h.credit.invalidate("acc");
  const body = await h.request("1000");
  const res = (await (await h.settle(body)).json()) as { success: boolean; transaction: Hex };
  assert.equal(res.success, true);
  const c = h.store.getCharge(res.transaction)!;
  assert.equal(c.fee, "10");
  assert.equal(c.priceSource, "gateway");
  assert.equal(((await (await h.settle(body)).json()) as { success: boolean }).success, false);
  assert.equal(h.store.listCharges("acc").length, 1);
});

test("with GATEWAY_FREE nothing is owed, and /pricing says so", async () => {
  const h = hosted(NO_GATEWAY_FEE);
  h.store.addFeeGrant("acc", 1n, h.owner);
  h.credit.invalidate("acc");
  const res = (await (await h.settle(await h.request("9000"))).json()) as { success: boolean; transaction: Hex };
  assert.equal(res.success, true);
  assert.equal(h.store.getCharge(res.transaction)!.fee, "0");
  assert.equal(h.store.debt("acc").computed, 0n);
  assert.equal(((await (await h.app.request("/pricing")).json()) as { gateway: { percent: number } }).gateway.percent, 0);
});

test("a tiny debt isn't collected after a day (the transaction would cost more); from 0.001 USDC on it is", async () => {
  const h = hosted();
  h.store.addFeeGrant("acc", 1n, h.owner);
  h.credit.invalidate("acc");
  await h.settle(await h.request("1000"));
  h.advance(3 * 86_400);
  assert.equal(h.credit.due("acc"), false);
  for (let i = 0; i < 11; i++) await h.settle(await h.request("9000")); // 11 × 0.00009 more: past 0.001
  assert.equal(h.credit.due("acc"), true);
});

test("/pricing announces the Gateway fee", async () => {
  const p = (await (await hosted().app.request("/pricing")).json()) as { gateway?: { percent: number; maxFee: string } };
  assert.equal(p.gateway?.percent, 1);
  assert.equal(p.gateway?.maxFee, "1000");
});

test("the settlements list pages past Circle transfers (their id is a UUID, not a hash)", () => {
  const store = new BillingStore(":memory:");
  for (let i = 0; i < 5; i++) store.insertGatewayCharge({ account: "acc", keyId: "k", payer: "0x0000000000000000000000000000000000000001", payTo: "0x0000000000000000000000000000000000000002", amount: "1000", transferId: randomUUID() }, () => ({ fee: 10n, carry: 0n }));
  const seen = new Set<string>();
  for (let before: string | undefined, n = 0; n < 5; n++) {
    const p = store.queryCharges("acc", {}, { before, limit: 2 });
    for (const c of p.charges) seen.add(c.txHash);
    if (!p.next) break;
    before = p.next;
  }
  assert.equal(seen.size, 5);
});
