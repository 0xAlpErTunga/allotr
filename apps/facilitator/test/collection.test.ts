// Credit check and batch collection (F2). Fake chain: grants, balances, allowances and collection transactions in memory.

import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createFacilitator, MemorySettlementStore } from "@allotrxyz/facilitator";
import { createApp } from "../src/app.ts";
import {
  BillingStore, createBilling, createCollector, createCredit, DEFAULT_FEE_POLICY, ethUsdSource,
  type CollectorChain, type FeeGrantChain, type GasReceipt,
} from "../src/billing/index.ts";
import { FakeChain, FakeWriter, fixture, networks, now } from "../../../packages/facilitator/test/helpers.ts";

const addr = () => privateKeyToAccount(generatePrivateKey()).address;
const USDC = getAddress("0x036CbD53842c5426634e7929541eC2318f3dCF7e");
const COLLECTOR = addr();
const NOW_MS = 1_800_000_000_000;
const NOW_S = NOW_MS / 1000;

type FakeGrant = { owner: Address; agent: Address; token: Address; revoked: boolean; expiry: number; available: bigint };

class FakeFeeChain implements FeeGrantChain, CollectorChain {
  readonly collector = COLLECTOR;
  readonly usdc = USDC;
  grants = new Map<bigint, FakeGrant>();
  balances = new Map<string, bigint>();
  allowances = new Map<string, bigint>();
  sent: { grantId: bigint; amount: bigint; hash: Hex }[] = [];
  sendError: Error | null = null;
  confirmResult: boolean | null | "auto" = "auto";
  reads = 0;

  async grant(id: bigint) {
    this.reads++;
    const g = this.grants.get(id);
    return g ? { owner: g.owner, agent: g.agent, token: g.token, revoked: g.revoked, expiry: g.expiry } : null;
  }
  async available(id: bigint) {
    return this.grants.get(id)?.available ?? 0n;
  }
  async balance(owner: Address) {
    return this.balances.get(owner) ?? 0n;
  }
  async allowance(owner: Address) {
    return this.allowances.get(owner) ?? 0n;
  }
  async topUp(grantId: bigint, amount: bigint): Promise<Hex> {
    if (this.sendError) throw this.sendError;
    const g = this.grants.get(grantId)!;
    // Like the real contract: limit + balance + allowance go down
    g.available -= amount;
    this.balances.set(g.owner, (this.balances.get(g.owner) ?? 0n) - amount);
    this.allowances.set(g.owner, (this.allowances.get(g.owner) ?? 0n) - amount);
    const hash = `0x${(this.sent.length + 1).toString(16).padStart(64, "0")}` as Hex;
    this.sent.push({ grantId, amount, hash });
    return hash;
  }
  async confirm(txHash: Hex, from: Address, amount: bigint) {
    if (this.confirmResult !== "auto") return this.confirmResult;
    const s = this.sent.find((x) => x.hash === txHash);
    return !!s && s.amount === amount && getAddress(this.grants.get(s.grantId)!.owner) === getAddress(from);
  }
  /** Adds a valid fee grant for the owner. */
  addGrant(id: bigint, owner: Address, over: Partial<FakeGrant> = {}, funds = 10_000_000n) {
    this.grants.set(id, { owner, agent: COLLECTOR, token: USDC, revoked: false, expiry: NOW_S + 86_400 * 30, available: 5_000_000n, ...over });
    this.balances.set(owner, funds);
    this.allowances.set(owner, funds);
  }
}

function setup(over: { now?: () => number } = {}) {
  let t = NOW_MS;
  const nowMs = over.now ?? (() => t);
  const store = new BillingStore(":memory:", { now: () => Math.floor(nowMs() / 1000) });
  const chain = new FakeFeeChain();
  const credit = createCredit({ store, chain, fee: DEFAULT_FEE_POLICY, now: nowMs });
  const logs: string[] = [];
  const collector = createCollector({ store, credit, chain, now: nowMs, log: (m) => logs.push(m) });
  /** Adds a settlement row with a computed fee. */
  let n = 0;
  const charge = (account: string, fee: bigint, gas: Partial<{ gasUsed: bigint; gasPrice: bigint; l1Fee: bigint; ethUsd: bigint }> = {}) => {
    const txHash = `0x${(++n).toString(16).padStart(64, "0")}` as Hex;
    store.insertCharge({ txHash, account, keyId: "k", payer: addr(), payTo: addr(), amount: "1000" });
    store.setChargeFee(txHash, { gasUsed: 85_000n, gasPrice: 6_000_000n, l1Fee: 0n, ethUsd: 170_000_000_000n, priceSource: "fixed", fee, ...gas });
    return txHash;
  };
  return { store, chain, credit, collector, logs, charge, advance: (ms: number) => (t += ms) };
}

// ── Credit ────────────────────────────────────────────────────────────────

test("credit: no settlement without a fee grant", async () => {
  const { credit } = setup();
  const r = await credit.reserve("acc");
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.reason : "", /no fee grant/);
});

test("credit: capacity = min(grants' remaining, balance, allowance); shared per owner", async () => {
  const { store, chain, credit } = setup();
  const a = addr();
  const b = addr();
  chain.addGrant(1n, a, { available: 300_000n }, 1_000_000n);
  chain.addGrant(2n, a, { available: 900_000n }, 1_000_000n); // same owner: shares the balance
  chain.addGrant(3n, b, { available: 1_000_000n }, 1_000_000n);
  chain.allowances.set(b, 50_000n); // low allowance
  for (const [id, o] of [[1n, a], [2n, a], [3n, b]] as const) store.addFeeGrant("acc", id, o);
  const caps = await credit.capacities("acc");
  assert.deepEqual(caps.map((c) => [c.grant.grantId, c.cap]), [[1n, 300_000n], [2n, 700_000n], [3n, 50_000n]]);
});

test("credit: invalid grants (revoked, expired, agent/token/owner mismatch, missing) count as 0", async () => {
  const { store, chain, credit } = setup();
  const o = addr();
  chain.addGrant(1n, o, { revoked: true });
  chain.addGrant(2n, o, { expiry: NOW_S - 1 });
  chain.addGrant(3n, o, { agent: addr() });
  chain.addGrant(4n, o, { token: addr() });
  chain.addGrant(5n, addr()); // owner differs from the record
  for (const id of [1n, 2n, 3n, 4n, 5n, 6n]) store.addFeeGrant("acc", id, o);
  assert.ok((await credit.capacities("acc")).every((c) => c.cap === 0n));
  const r = await credit.reserve("acc");
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.reason : "", /not enough left/);
});

test("credit: a grant expiring before the next collection counts 0", async () => {
  const { store, chain, credit } = setup();
  const o = addr();
  chain.addGrant(1n, o, { expiry: NOW_S + 3_600 });
  store.addFeeGrant("acc", 1n, o);
  assert.equal((await credit.capacities("acc", true))[0]!.cap, 0n);
});

test("credit: a wallet backing two accounts isn't counted twice (the other account's debt comes out of its balance)", async () => {
  const { store, chain, credit, charge } = setup();
  const o = addr();
  chain.addGrant(1n, o, {}, 1_000_000n);
  chain.addGrant(2n, o, {}, 1_000_000n);
  store.addFeeGrant("a", 1n, o);
  store.addFeeGrant("b", 2n, o);
  for (let i = 0; i < 10; i++) charge("b", 30_000n);
  assert.equal((await credit.capacities("a", true))[0]!.cap, 700_000n);
});

test("credit: a grant is linked to one account (no charging your debt to someone else's grant)", () => {
  const { store } = setup();
  const o = addr();
  assert.equal(store.addFeeGrant("acc1", 7n, o), true);
  assert.equal(store.addFeeGrant("acc1", 7n, o), true); // same account again: fine
  assert.equal(store.addFeeGrant("acc2", 7n, o), false);
  assert.equal(store.listFeeGrants("acc2").length, 0);
});

test("credit: debt cap on a new account is 1.25 × threshold (0.125 USDC); at the cap a 402 reason", async () => {
  const { store, chain, credit, charge } = setup();
  const o = addr();
  chain.addGrant(1n, o);
  store.addFeeGrant("acc", 1n, o);
  assert.equal(credit.threshold(), 100_000n);
  assert.equal(credit.debtCap("acc"), 125_000n);
  assert.equal(credit.trusted("acc"), false);
  // Largest observed fee 0.001 → single-settlement estimate max(1.5 × 0.001, 2 × 0.001) = 0.002
  for (let i = 0; i < 123; i++) charge("acc", 1_000n); // debt 0.123
  assert.equal((await credit.reserve("acc")).ok, true); // 0.123 + 0.002 = 0.125 ≤ cap
  charge("acc", 1_000n); // debt 0.124
  const r = await credit.reserve("acc");
  assert.equal(r.ok, false); // 0.124 + 0.002 > 0.125
  assert.match(!r.ok ? r.reason : "", /debt cap/);
});

test("credit: the threshold depends on gas (50 × collection cost); on a trusted account the cap is max(1, 3 × threshold)", async () => {
  const { store, chain, credit, charge, advance } = setup();
  const o = addr();
  chain.addGrant(1n, o);
  store.addFeeGrant("acc", 1n, o);
  // gas 10× pricier: 85k × 0.06 gwei × $1700 ≈ $0.00867 → threshold ≈ 0.43
  charge("acc", 10_000n, { gasPrice: 60_000_000n });
  assert.equal(credit.threshold(), 433_500n);
  assert.equal(credit.debtCap("acc"), 541_875n); // new account: 1.25 × threshold

  // Trust: 1 USDC collected + 7 days + last collection successful
  const id = store.createCollection("acc", 1n, store.collectableCharges("acc").map((c) => c.txHash))!.id;
  store.markCollectionSent(id, `0x${"cd".repeat(32)}`);
  store.markCollectionSuccess(id);
  assert.equal(credit.trusted("acc"), false); // 0.01 collected, not 1
  for (let i = 0; i < 100; i++) charge("acc", 10_000n, { gasPrice: 60_000_000n });
  const id2 = store.createCollection("acc", 1n, store.collectableCharges("acc").map((c) => c.txHash))!.id;
  store.markCollectionSuccess(id2);
  assert.equal(credit.trusted("acc"), false); // 7 days not over
  advance(7 * 86_400_000);
  assert.equal(credit.trusted("acc"), true);
  // After 7 days no measurement in the last 24 hours → threshold back to the floor (0.10) → cap max(1, 0.30) = 1 USDC
  assert.equal(credit.debtCap("acc"), 1_000_000n);
  charge("acc", 10_000n, { gasPrice: 60_000_000n }); // gas still expensive → threshold 0.43 → cap 3 × threshold
  assert.equal(credit.debtCap("acc"), 1_000_000n); // the gas estimate is cached for 15 s (read on every /settle)
  advance(15_000);
  assert.equal(credit.debtCap("acc"), 1_300_500n);
});

test("credit: concurrent settlements can't exceed the cap together thanks to reserved room; release gives the room back", async () => {
  const { store, chain, credit } = setup();
  const o = addr();
  chain.addGrant(1n, o, { available: 9_000n }); // grant remaining 0.009 → at most 4 × 0.002
  store.addFeeGrant("acc", 1n, o);
  const rs = await Promise.all(Array.from({ length: 6 }, () => credit.reserve("acc")));
  assert.equal(rs.filter((r) => r.ok).length, 4);
  for (const r of rs) if (r.ok) r.release();
  assert.equal((await credit.reserve("acc")).ok, true);
});

test("credit: chain reads are cached; invalidate refreshes", async () => {
  const { store, chain, credit } = setup();
  const o = addr();
  chain.addGrant(1n, o);
  store.addFeeGrant("acc", 1n, o);
  await credit.capacities("acc");
  await credit.capacities("acc");
  assert.equal(chain.reads, 1);
  credit.invalidate("acc");
  await credit.capacities("acc");
  assert.equal(chain.reads, 2);
});

// ── Batch collection ─────────────────────────────────────────────────────

test("collection: waits below the threshold, collects once it's passed or after 24 hours", async () => {
  const { store, chain, collector, charge, advance } = setup();
  const o = addr();
  chain.addGrant(1n, o);
  store.addFeeGrant("acc", 1n, o);
  for (let i = 0; i < 50; i++) charge("acc", 1_000n); // 0.05 < 0.10
  assert.deepEqual(await collector.run(), { collected: 0n, collections: 0 });
  advance(86_400_000);
  assert.deepEqual(await collector.run(), { collected: 50_000n, collections: 1 });
  assert.equal(chain.balances.get(o), 10_000_000n - 50_000n);
  assert.deepEqual(store.debt("acc"), { computed: 0n, uncomputed: 0 });
  assert.equal(store.listCollections("acc")[0]?.status, "success");

  for (let i = 0; i < 100; i++) charge("acc", 1_000n); // 0.10 = threshold
  assert.deepEqual(await collector.run(), { collected: 100_000n, collections: 1 });
  assert.equal(chain.sent.length, 2);
  assert.deepEqual(await collector.run(), { collected: 0n, collections: 0 }); // doesn't collect twice
});

test("collection: split across several grants by capacity; what doesn't fit waits for the next round", async () => {
  const { store, chain, collector, charge, logs } = setup();
  const o = addr();
  chain.addGrant(1n, o, { available: 40_000n });
  chain.addGrant(2n, o, { available: 50_000n });
  store.addFeeGrant("acc", 1n, o);
  store.addFeeGrant("acc", 2n, o);
  for (let i = 0; i < 10; i++) charge("acc", 10_000n); // 0.10
  const r = await collector.run();
  assert.deepEqual(r, { collected: 90_000n, collections: 2 });
  assert.deepEqual(chain.sent.map((s) => [s.grantId, s.amount]), [[1n, 40_000n], [2n, 50_000n]]);
  assert.equal(store.debt("acc").computed, 10_000n);
  assert.match(logs.join("\n"), /didn't fit/);
});

test("collection: if it can't be sent or fails on-chain, the fees are released and collected again later", async () => {
  const { store, chain, collector, charge } = setup();
  const o = addr();
  chain.addGrant(1n, o);
  store.addFeeGrant("acc", 1n, o);
  for (let i = 0; i < 100; i++) charge("acc", 1_000n);

  chain.sendError = new Error("insufficient funds for gas");
  assert.deepEqual(await collector.run(), { collected: 0n, collections: 0 });
  assert.equal(store.listCollections("acc")[0]?.status, "failed");
  assert.equal(store.collectableCharges("acc").length, 100);

  chain.sendError = null;
  chain.confirmResult = false; // transaction went out but failed on-chain
  await collector.run();
  assert.equal(store.listCollections("acc")[0]?.status, "failed");
  assert.equal(store.collectableCharges("acc").length, 100);

  chain.confirmResult = "auto";
  assert.deepEqual(await collector.run(), { collected: 100_000n, collections: 1 });
});

test("collection: a late receipt reconciles next round; a half-finished record without a hash becomes 'unknown' and isn't collected again", async () => {
  const { store, chain, credit, collector, charge, advance, logs } = setup();
  const o = addr();
  chain.addGrant(1n, o);
  store.addFeeGrant("acc", 1n, o);
  for (let i = 0; i < 100; i++) charge("acc", 1_000n);

  chain.confirmResult = null; // no receipt
  await collector.run();
  assert.equal(store.listCollections("acc")[0]?.status, "sent");
  assert.equal(store.debt("acc").computed, 100_000n); // debt until the money arrives
  chain.confirmResult = "auto";
  await collector.run(); // the open collection reconciles
  assert.equal(store.listCollections("acc")[0]?.status, "success");

  // The process crashed while sending: record opened, no hash
  for (let i = 0; i < 100; i++) charge("acc", 1_000n);
  const c = store.createCollection("acc", 1n, store.collectableCharges("acc").map((x) => x.txHash))!;
  await collector.run();
  assert.equal(store.listCollections("acc")[0]?.status, "pending"); // still fresh
  advance(121_000);
  await collector.run();
  const after = store.listCollections("acc").find((x) => x.id === c.id)!;
  assert.equal(after.status, "unknown");
  assert.equal(store.collectableCharges("acc").length, 0); // fees stay linked: under-collect rather than collect twice
  assert.equal(chain.sent.length, 1);
  assert.match(logs.join("\n"), /check by hand/);
  // under review: left out of debt (so neither the credit check nor "due" is stuck on them forever)
  assert.equal(store.debt("acc").computed, 0n);
  assert.equal(store.debt("acc").uncomputed, 0);
  assert.equal(credit.due("acc"), false);
  assert.equal((await credit.reserve("acc")).ok, true); // settlements aren't blocked by fees under review
});

test("collection: a send whose receipt doesn't arrive for 1 hour becomes 'unknown', the account opens for new collections", async () => {
  const { store, chain, collector, charge, advance } = setup();
  const o = addr();
  chain.addGrant(1n, o);
  store.addFeeGrant("acc", 1n, o);
  for (let i = 0; i < 100; i++) charge("acc", 1_000n);
  chain.confirmResult = null;
  await collector.run();
  for (let i = 0; i < 100; i++) charge("acc", 1_000n);
  await collector.run(); // no new collection while one is open
  assert.equal(chain.sent.length, 1);
  advance(3_601_000);
  await collector.run();
  assert.equal(store.listCollections("acc").at(-1)?.status, "unknown");
  chain.confirmResult = "auto";
  await collector.run();
  assert.equal(chain.sent.length, 2); // the second 100 fees were collected
  assert.equal(chain.sent[1]!.amount, 100_000n);
});

test("collection: an open collection whose fee grant was unbound becomes 'unknown' after the timeout (not stuck in 'sent')", async () => {
  const { store, chain, collector, charge, advance } = setup();
  const o = addr();
  chain.addGrant(1n, o);
  store.addFeeGrant("acc", 1n, o);
  for (let i = 0; i < 100; i++) charge("acc", 1_000n);
  chain.confirmResult = null;
  await collector.run();
  assert.equal(store.listCollections("acc").at(-1)?.status, "sent");
  store.removeFeeGrant("acc", 1n);
  await collector.run();
  assert.equal(store.listCollections("acc").at(-1)?.status, "sent");
  advance(3_601_000);
  await collector.run();
  assert.equal(store.listCollections("acc").at(-1)?.status, "unknown");
});

// ── With /settle ─────────────────────────────────────────────────────────

test("keyed mode + credit: without a fee grant 402 and nothing is sent; once a grant is given the settlement goes through", async () => {
  const fc = new FakeChain();
  const writer = new FakeWriter(fc);
  const facilitator = createFacilitator({ chain: fc, writer, store: new MemorySettlementStore(), networks, now });
  const store = new BillingStore(":memory:");
  const chain = new FakeFeeChain();
  const credit = createCredit({ store, chain, fee: DEFAULT_FEE_POLICY, policy: { ...(await import("../src/billing/index.ts")).DEFAULT_CREDIT_POLICY, cacheMs: 0 } });
  const REAL: GasReceipt = { status: "success", gasUsed: 85_684n, effectiveGasPrice: 6_000_000n, l1Fee: 11_582_101_205n };
  const billing = createBilling({ store, credit, receipt: async () => REAL, ethUsd: ethUsdSource({ fixed: 166_810_000_000n }) });
  const app = createApp(facilitator, { billing });
  const { secret } = store.createKey("acc", "t");
  const f = fixture();
  store.addPayTo("acc", f.payTo);
  const req = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}` }, body: JSON.stringify(body) });

  const no = await app.request("/settle", req(await f.request()));
  assert.equal(no.status, 402);
  assert.equal(((await no.json()) as { error: string }).error, "fee_credit_insufficient");
  assert.equal(writer.sent.length, 0);
  assert.equal(store.listRejections("acc")[0]!.code, "fee_credit_insufficient"); // shown in the seller's panel

  const o = addr();
  chain.addGrant(1n, o);
  store.addFeeGrant("acc", 1n, o);
  const yes = await app.request("/settle", req(await f.request()));
  assert.equal(yes.status, 200);
  assert.equal(((await yes.json()) as { success: boolean }).success, true);
  await new Promise((r) => setImmediate(r));
  assert.equal(store.debt("acc").computed, 1097n);
});

test("credit policy from the environment: the shared overrides, validated", async () => {
  const { creditPolicyFromEnv, DEFAULT_CREDIT_POLICY } = await import("../src/billing/index.ts");
  assert.deepEqual(creditPolicyFromEnv({}), DEFAULT_CREDIT_POLICY);
  const p = creditPolicyFromEnv({ FACILITATOR_MIN_COLLECT: "0.002", FACILITATOR_COLLECT_GAS_MULTIPLE: "2", FACILITATOR_COLLECT_MAX_AGE: "60" });
  assert.deepEqual([p.minThreshold, p.thresholdGasMultiple, p.maxAgeSeconds], [2_000n, 2n, 60]);
  assert.throws(() => creditPolicyFromEnv({ FACILITATOR_MIN_COLLECT: "abc" }), /USDC amount/);
  assert.throws(() => creditPolicyFromEnv({ FACILITATOR_COLLECT_MAX_AGE: "-1" }), /positive/);
});

test("collection: a send that times out may be on-chain → unknown, the fees stay linked (never collected twice)", async () => {
  const { store, chain, collector, charge } = setup();
  const o = addr();
  chain.addGrant(1n, o);
  store.addFeeGrant("acc", 1n, o);
  for (let i = 0; i < 100; i++) charge("acc", 1_000n);
  chain.sendError = Object.assign(new Error("The request took too long to respond."), { name: "TimeoutError" });
  assert.deepEqual(await collector.run(), { collected: 0n, collections: 0 });
  assert.equal(store.listCollections("acc")[0]?.status, "unknown");
  assert.equal(store.collectableCharges("acc").length, 0);
  chain.sendError = null;
  await collector.run();
  assert.equal(chain.sent.length, 0); // nothing sent again for the same fees
});
