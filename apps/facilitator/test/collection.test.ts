// Credit check and batch collection (F2). Fake chain: grants, balances, allowances and collection transactions in memory.

import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createFacilitator, MemorySettlementStore } from "@allotrxyz/facilitator";
import { createApp } from "../src/app.ts";
import {
  BillingStore, createBilling, createCollector, createCredit, DEFAULT_FEE_POLICY, DEFAULT_SELL_FEE, ethUsdSource,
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

test("credit: two settlements at once with room for one: only one gets it (capacity read from the chain or the cache)", async () => {
  const { store, chain, credit } = setup();
  const o = addr();
  chain.addGrant(1n, o, { available: 2_000n }); // exactly one estimated fee
  store.addFeeGrant("acc", 1n, o);
  for (const from of ["chain", "cache"]) {
    const rs = await Promise.all([credit.reserve("acc"), credit.reserve("acc")]);
    assert.deepEqual(rs.map((r) => r.ok), [true, false], from);
    assert.equal((await credit.room("acc")).ok, false, from);
    for (const r of rs) if (r.ok) r.release();
  }
  assert.equal(chain.reads, 1);
  // Asking without reserving takes nothing
  await Promise.all([credit.room("acc"), credit.room("acc")]);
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

// ── With /settle and keyed /verify ───────────────────────────────────────

/** The HTTP app with a seller's key and the credit layer. `available`: what's left in the fee grant (none given without it). */
async function http(over: { available?: bigint } = {}) {
  const fc = new FakeChain();
  const writer = new FakeWriter(fc);
  const facilitator = createFacilitator({ chain: fc, writer, store: new MemorySettlementStore(), networks, now });
  const store = new BillingStore(":memory:");
  const chain = new FakeFeeChain();
  const credit = createCredit({ store, chain, fee: DEFAULT_FEE_POLICY });
  const REAL: GasReceipt = { status: "success", gasUsed: 85_684n, effectiveGasPrice: 6_000_000n, l1Fee: 11_582_101_205n };
  const f = fixture();
  const internalKey = `alk_internal_${"x".repeat(43)}`;
  const logs: string[] = [];
  const billing = createBilling({ store, credit, receipt: async () => REAL, ethUsd: ethUsdSource({ fixed: 166_810_000_000n }), internal: { key: internalKey, payTo: [f.payTo] }, log: (m) => logs.push(m) });
  const app = createApp(facilitator, { billing });
  const { secret } = store.createKey("acc", "t");
  store.addPayTo("acc", f.payTo);
  if (over.available !== undefined) {
    const o = addr();
    chain.addGrant(1n, o, { available: over.available });
    store.addFeeGrant("acc", 1n, o);
  }
  const post = async (path: string, body: unknown, key: string | null = secret) => {
    const r = await app.request(path, { method: "POST", headers: { "content-type": "application/json", ...(key && { authorization: `Bearer ${key}` }) }, body: JSON.stringify(body) });
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  return { f, store, chain, credit, writer, logs, internalKey, post };
}

test("keyed /verify + credit: a valid payment without a fee grant gets the same 402 as /settle, recorded once; nothing is sent", async () => {
  const h = await http();
  const payment = await h.f.request();
  const verify = await h.post("/verify", payment);
  assert.equal(verify.status, 402);
  assert.equal(verify.body.error, "fee_credit_insufficient");
  const rejections = h.store.listRejections("acc");
  assert.deepEqual(rejections.map((r) => [r.code, r.payTo, r.amount]), [["fee_credit_insufficient", h.f.payTo, "10000"]]);
  assert.match(rejections[0]!.detail, /no fee grant/);
  assert.deepEqual(await h.post("/settle", payment), verify);
  assert.equal(h.writer.sent.length, 0);
});

test("keyed /verify + credit: with room the check is valid, and verifying takes no room from /settle", async () => {
  const h = await http({ available: 2_000n }); // room for exactly one settlement
  const payment = await h.f.request();
  for (let i = 0; i < 3; i++) assert.deepEqual(await h.post("/verify", payment), { status: 200, body: { isValid: true, payer: h.f.payer.address } });
  assert.equal((await h.post("/settle", payment)).body.success, true);
  assert.equal(h.store.listRejections("acc").length, 0);
});

test("keyed /verify + credit: an invalid payment keeps its own reason; without a key or with the internal key credit isn't asked", async () => {
  const h = await http();
  const expired = await h.post("/verify", await h.f.request({ auth: { validBefore: "1" } }));
  assert.equal(expired.status, 200);
  assert.equal(expired.body.isValid, false);
  assert.equal(expired.body.invalidReason, "invalid_exact_evm_payload_authorization_valid_before");
  for (const key of [null, `alk_test_${"z".repeat(43)}`, h.internalKey]) {
    const r = await h.post("/verify", await h.f.request(), key);
    assert.deepEqual([r.status, r.body.isValid], [200, true]);
  }
  assert.equal(h.store.listRejections("acc").length, 0);
});

test("keyed /verify + credit: a chain read that fails doesn't stop verification (logged without the RPC URL)", async () => {
  const h = await http({ available: 1_000_000n });
  h.chain.grant = async () => { throw new Error("HTTP request failed.\nURL: https://rpc.example/v2/secret-key"); };
  const r = await h.post("/verify", await h.f.request());
  assert.deepEqual([r.status, r.body.isValid], [200, true]);
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0]!, /couldn't be read on \/verify/);
  assert.doesNotMatch(h.logs[0]!, /secret-key/);
  assert.equal(h.store.listRejections("acc").length, 0);
});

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

test("collection: a fee that doesn't fit today is passed over, the others are collected oldest first, and it goes first once it fits", async () => {
  const { store, chain, collector, charge, advance } = setup();
  const owner = addr();
  chain.addGrant(1n, owner, { available: 1_000_000n });
  chain.addGrant(2n, owner, { available: 1_000_000n });
  store.addFeeGrant("acc", 1n, owner);
  store.addFeeGrant("acc", 2n, owner);
  charge("acc", 600_000n);
  charge("acc", 1_500_000n); // more than a grant gives in a day
  charge("acc", 500_000n);
  charge("acc", 300_000n);
  assert.deepEqual(await collector.run(), { collected: 1_400_000n, collections: 2 });
  assert.deepEqual(chain.sent.map((s) => [s.grantId, s.amount]), [[1n, 900_000n], [2n, 500_000n]]);
  assert.equal(store.debt("acc").computed, 1_500_000n);
  // A grant with a higher daily limit: the old one goes first
  chain.addGrant(3n, owner, { available: 1_600_000n });
  store.addFeeGrant("acc", 3n, owner);
  charge("acc", 400_000n);
  chain.grants.get(1n)!.available = 0n;
  chain.grants.get(2n)!.available = 0n;
  advance(60_000);
  await collector.run();
  assert.deepEqual(chain.sent.slice(2).map((s) => [s.grantId, s.amount]), [[3n, 1_500_000n]]);
});

test("collection: a fee rounded down to nothing never goes out alone (a used-up grant, or one with room for nothing else); it goes with a real one", async () => {
  for (const left of [0n, 15n]) {
    const { store, chain, collector, charge } = setup();
    const owner = addr();
    chain.addGrant(1n, owner, { available: left });
    chain.addGrant(2n, owner, { available: 1_000_000n });
    store.addFeeGrant("acc", 1n, owner);
    store.addFeeGrant("acc", 2n, owner);
    charge("acc", 0n); // a Circle payment of less than 0.0001 USDC
    charge("acc", 150_000n);
    assert.deepEqual(await collector.run(), { collected: 150_000n, collections: 1 });
    assert.deepEqual(chain.sent.map((s) => [s.grantId, s.amount]), [[2n, 150_000n]]);
    assert.equal(store.collectableCharges("acc").length, 0);
  }
});

/** An account with two grants and one old fee that fits neither of them (a big sale's share, or a settlement at a dear moment), and rounds of the collector a minute apart. */
const stuck = (left = 1_000_000n, sale = true) => {
  const s = setup();
  const owner = addr();
  for (const id of [1n, 2n]) (s.chain.addGrant(id, owner, { available: left }), s.store.addFeeGrant("acc", id, owner));
  if (sale) {
    const txHash = `0x${"f".repeat(64)}` as Hex; // 1.1988 of it our share of a sale without code
    s.store.insertCharge({ txHash, account: "acc", keyId: "k", payer: addr(), payTo: addr(), amount: "59940000" }, DEFAULT_SELL_FEE);
    s.store.setChargeFee(txHash, { gasUsed: 85_000n, gasPrice: 6_000_000n, l1Fee: 0n, ethUsd: 170_000_000_000n, priceSource: "fixed", fee: 1_200n });
    assert.equal(s.store.getCharge(txHash)!.fee, "1200000");
  } else s.charge("acc", 62_500n); // gas was dear that day
  s.advance(86_400_000 + 60_000);
  const minutes = async (n: number, each: (m: number) => void = () => {}) => {
    for (let m = 0; m < n; m++) (each(m), await s.collector.run(), s.advance(60_000));
  };
  return { ...s, minutes, amounts: () => s.chain.sent.map((x) => x.amount) };
};

test("collection: a fee that fits no grant doesn't get the others collected one by one: they wait for the threshold like everywhere", async () => {
  const s = stuck();
  await s.minutes(1440, (m) => m % 5 === 0 && s.charge("acc", 1_200n)); // 288 sales in a day
  assert.deepEqual(s.amounts(), [100_800n, 100_800n, 100_800n]); // 84 fees each time
  assert.equal(s.store.debt("acc").computed, 1_200_000n + 288n * 1_200n - 302_400n);
  assert.ok(s.chain.reads < 1440 / 5, `${s.chain.reads} grant reads`);
});

test("collection: …or until the oldest fee that fits is a day old, then all of them at once; dust waits", async () => {
  const s = stuck();
  s.charge("acc", 5_000n);
  await s.minutes(720);
  s.charge("acc", 5_000n);
  await s.minutes(719);
  assert.deepEqual(s.amounts(), []);
  await s.minutes(62);
  assert.deepEqual(s.amounts(), [10_000n]);
  // Fees of tiny Circle payments: less than the smallest ordinary fee isn't worth a transaction, however old
  s.charge("acc", 900n);
  await s.minutes(3 * 1440);
  assert.equal(s.amounts().length, 1);
  s.charge("acc", 100n);
  await s.minutes(62);
  assert.deepEqual(s.amounts(), [10_000n, 1_000n]);
});

test("collection: …or before a stuck fee and they together use up the debt cap or the grants, so no payment is refused meanwhile", async () => {
  for (const left of [60_000n, 50_000n]) {
    const s = stuck(left, false);
    let refused = 0;
    let day = 0;
    for (let m = 0; m < 3 * 1440; m++) {
      if (Math.floor(m / 1440) > day) { day++; for (const g of s.chain.grants.values()) g.available = left; }
      if (m % 60 === 0) {
        const r = await s.credit.reserve("acc");
        if (r.ok) (s.charge("acc", 1_200n), r.release());
        else refused++;
      }
      await s.collector.run();
      s.advance(60_000);
    }
    assert.equal(refused, 0, `${left}`);
    const sent = s.amounts();
    assert.ok(sent.length <= 6 && sent.every((a) => a >= 9_000n), `${left}: ${sent}`); // 72 fees in three days
  }
});

test("collection: a grant smaller than the threshold is still used up as soon as the debt is due, as before", async () => {
  const s = setup();
  const owner = addr();
  s.chain.addGrant(1n, owner, { available: 50_000n });
  s.store.addFeeGrant("acc", 1n, owner);
  for (let i = 0; i < 90; i++) s.charge("acc", 1_200n);
  await s.collector.run();
  assert.deepEqual(s.chain.sent.map((x) => x.amount), [49_200n]);
});

test("collection: grants that can't cover anything are read again after 5, 15 and 60 minutes, not every minute; a new grant or room seen by a settlement ends the wait", async () => {
  const minutes = async (s: ReturnType<typeof setup>, n: number) => {
    const at: number[] = [];
    for (let m = 1; m <= n; m++) {
      s.advance(60_000);
      const before = s.chain.reads;
      await s.collector.run();
      if (s.chain.reads > before) at.push(m);
    }
    return at;
  };
  const broke = () => {
    const s = setup();
    const owner = addr();
    s.chain.addGrant(1n, owner, { available: 0n });
    s.store.addFeeGrant("acc", 1n, owner);
    s.charge("acc", 200_000n);
    return { ...s, owner };
  };
  const a = broke();
  assert.deepEqual(await minutes(a, 200), [1, 6, 21, 81, 141]); // it was 200 reads
  // Room again, nobody tells us: at the next look, and only once
  a.chain.grants.get(1n)!.available = 1_000_000n;
  assert.deepEqual(await minutes(a, 60), [1]);
  assert.deepEqual(a.chain.sent.map((x) => x.amount), [200_000n]);
  // After a collection the waits start from the beginning, and an account that can pay is never held back
  a.charge("acc", 200_000n);
  assert.deepEqual(await minutes(a, 1), [1]);
  assert.equal(a.chain.sent.length, 2);
  a.chain.grants.get(1n)!.available = 0n;
  a.charge("acc", 200_000n);
  assert.deepEqual(await minutes(a, 30), [1, 6, 21]);

  const b = broke();
  await minutes(b, 25);
  b.chain.addGrant(2n, b.owner, { available: 1_000_000n });
  b.store.addFeeGrant("acc", 2n, b.owner);
  assert.deepEqual(await minutes(b, 1), [1]);
  assert.deepEqual(b.chain.sent.map((x) => [x.grantId, x.amount]), [[2n, 200_000n]]);

  const c = broke();
  await minutes(c, 25);
  c.chain.grants.get(1n)!.available = 1_000_000n;
  await c.credit.capacities("acc"); // what every /settle of the account does
  assert.deepEqual(await minutes(c, 1), [1]);
  assert.equal(c.chain.sent.length, 1);
});
