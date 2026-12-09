// Usage fee ledger: spent = transfers leaving the agent (excluding those to owners and to the fee recipient),
// by continuous scanning; owed = floor(bps% × spent) − paid.

import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Address, Hex } from "viem";
import { MemoryUsageStore, usageFeeLedger, usageFeeOwed, usageFeeOwedRated, type AgentTransfer, type TopUpFee, type UsageLogs } from "../src/index.ts";

const addr = () => privateKeyToAccount(generatePrivateKey()).address;

function world(o: { chunk?: bigint; fail?: () => boolean; confirmations?: bigint; rateOf?: (agent: Address) => number | undefined } = {}) {
  let block = 1_000n;
  let txn = 0;
  const transfers: AgentTransfer[] = [];
  const topUps: TopUpFee[] = [];
  const calls: [bigint, bigint, number][] = [];
  const logs: UsageLogs = {
    latestBlock: async () => block,
    transfersFrom: async (agents, f, t) => {
      if (o.fail?.()) throw new Error("RPC down");
      calls.push([f, t, agents.length]);
      const set = new Set(agents.map((a) => a.toLowerCase()));
      return transfers.filter((x) => set.has(x.from.toLowerCase()) && x.block >= f && x.block <= t);
    },
    topUpFees: async (agents, _recipient, f, t) => {
      const set = new Set(agents.map((a) => a.toLowerCase()));
      return topUps.filter((x) => set.has(x.agent.toLowerCase()) && x.block >= f && x.block <= t);
    },
  };
  const store = new MemoryUsageStore();
  const recipient = addr();
  const ledger = usageFeeLedger({ store, logs, bps: 25, recipient, chunk: o.chunk ?? 200n, confirmations: o.confirmations ?? 0n, ...(o.rateOf && { rateOf: o.rateOf }) });
  const hash = () => `0x${(++txn).toString(16).padStart(64, "0")}` as Hex;
  return {
    ledger, store, calls, recipient,
    mine: (n = 1n) => (block += n),
    send: (from: Address, to: Address, value: bigint) => {
      const tx = hash();
      transfers.push({ from, to, value, block: block + 1n, tx });
      return tx;
    },
    topUpFee: (agent: Address, fee: bigint) => {
      const tx = hash();
      topUps.push({ agent, fee, block: block + 1n, tx });
      return tx;
    },
  };
}

test("usageFeeOwed: rounds down, subtracts what was paid, never negative", () => {
  assert.equal(usageFeeOwed(1_000_000n, 0n, 25), 2_500n);
  assert.equal(usageFeeOwed(399n, 0n, 25), 0n);
  assert.equal(usageFeeOwed(1_000_000n, 1_000n, 25), 1_500n);
  assert.equal(usageFeeOwed(1_000_000n, 9_000n, 25), 0n);
});

test("only payments to sellers are charged; refunds (even sent without the relay) and transfers to the fee recipient aren't counted", async () => {
  const w = world();
  const agent = addr(), owner = addr(), seller = addr();
  await w.ledger.tick(); // first start: the cursor is the current block
  assert.equal((await w.ledger.owed(agent)).owed, 0n); // start tracking
  w.ledger.recordTopUp(agent, owner, 0n); // the relay topped up: the owner is learned
  w.send(agent, seller, 600_000n);
  w.send(agent, owner, 300_000n); // the user bypassed the relay and refunded themselves
  w.mine(5n);
  await w.ledger.tick();
  assert.deepEqual(await w.ledger.owed(agent), { spent: 600_000n, paid: 0n, owed: 1_500n });
  const feeTx = w.send(agent, w.recipient, 1_500n); // the debt was deducted at the refund
  w.ledger.recordRefund(agent, owner, 1_500n, feeTx);
  assert.deepEqual(await w.ledger.owed(agent), { spent: 600_000n, paid: 1_500n, owed: 0n });
  w.mine(5n);
  await w.ledger.tick(); // the scan finds the same fee transfer: not counted twice
  assert.deepEqual(await w.ledger.owed(agent), { spent: 600_000n, paid: 1_500n, owed: 0n });
});

test("transfers before first sight aren't counted (no retroactive debt)", async () => {
  const w = world();
  const agent = addr(), seller = addr();
  await w.ledger.tick();
  w.send(agent, seller, 5_000_000n); // not tracked yet
  w.mine(2n);
  await w.ledger.owed(agent); // tracking starts at this block
  w.send(agent, seller, 1_000_000n);
  w.mine(2n);
  await w.ledger.tick();
  assert.equal((await w.ledger.owed(agent)).spent, 1_000_000n);
});

test("the scan catches up in 200-block ranges; on an error the cursor doesn't move and nothing is double counted", async () => {
  let down = false;
  const w = world({ chunk: 200n, fail: () => down });
  const agent = addr(), seller = addr();
  await w.ledger.tick();
  await w.ledger.owed(agent);
  w.send(agent, seller, 400_000n);
  w.mine(450n);
  down = true;
  await assert.rejects(w.ledger.tick(), /RPC down/);
  down = false;
  assert.equal(await w.ledger.tick(), 3); // 450 blocks = 3 ranges
  assert.deepEqual(w.calls.map((c) => c[1] - c[0] + 1n), [200n, 200n, 50n]);
  await w.ledger.tick();
  assert.equal((await w.ledger.owed(agent)).spent, 400_000n);
});

test("fees the relay didn't record are found on-chain (top-up FeePaid, refund transfer); one the relay did record isn't counted twice", async () => {
  const w = world();
  const agent = addr(), owner = addr(), seller = addr();
  await w.ledger.tick();
  w.ledger.recordTopUp(agent, owner, 0n);
  w.send(agent, seller, 4_000_000n); // debt 10 000
  w.mine(2n);
  await w.ledger.tick();
  assert.equal((await w.ledger.owed(agent)).owed, 10_000n);
  // A top-up paid 4 000 but the relay crashed before recording it; a refund fee of 1 000 went out without the relay.
  w.topUpFee(agent, 4_000n);
  w.send(agent, w.recipient, 1_000n);
  // Another top-up the relay recorded at once, then the scan sees it too.
  const recorded = w.topUpFee(agent, 2_000n);
  w.ledger.recordTopUp(agent, owner, 2_000n, recorded);
  assert.equal((await w.ledger.owed(agent)).paid, 2_000n);
  w.mine(3n);
  await w.ledger.tick();
  assert.deepEqual(await w.ledger.owed(agent), { spent: 4_000_000n, paid: 7_000n, owed: 3_000n });
  assert.throws(() => w.ledger.recordTopUp(agent, owner, 5n), /transaction hash/);
});

test("confirmation depth: the scan stops short of the head and catches up later", async () => {
  const w = world({ confirmations: 3n });
  const agent = addr(), seller = addr();
  await w.ledger.tick();
  await w.ledger.owed(agent);
  w.send(agent, seller, 1_000_000n);
  w.mine(2n); // transfer is 1 block deep: not counted yet
  await w.ledger.tick();
  assert.equal((await w.ledger.owed(agent)).spent, 0n);
  w.mine(3n);
  await w.ledger.tick();
  assert.equal((await w.ledger.owed(agent)).spent, 1_000_000n);
});

test("usageFeeOwedRated: one rounding over every rate", () => {
  assert.equal(usageFeeOwedRated([{ spent: 1_000_000n, bps: 25 }, { spent: 1_000_000n, bps: 10 }], 0n), 3_500n);
  assert.equal(usageFeeOwedRated([{ spent: 300n, bps: 25 }, { spent: 300n, bps: 10 }], 0n), 1n); // 0.75 + 0.3 → 1, not 0 + 0
  assert.equal(usageFeeOwedRated([{ spent: 1_000_000n, bps: 10 }], 2_000n), 0n);
});

test("plan rates: spending is charged at the rate of when the scan saw it; changing plans never re-prices the past", async () => {
  let pro = false;
  const w = world({ rateOf: () => (pro ? 10 : undefined) });
  const agent = addr(), owner = addr(), seller = addr();
  await w.ledger.tick();
  await w.ledger.owed(agent);
  w.ledger.recordTopUp(agent, owner, 0n);
  assert.equal(w.ledger.rateFor(agent), 25);

  w.send(agent, seller, 1_000_000n); // free plan: 0.25%
  w.mine(5n);
  await w.ledger.tick();
  assert.deepEqual(await w.ledger.owed(agent), { spent: 1_000_000n, paid: 0n, owed: 2_500n });

  pro = true; // subscribed: past spending stays at 0.25%, new spending is 0.10%
  assert.equal(w.ledger.rateFor(agent), 10);
  assert.deepEqual(await w.ledger.owed(agent), { spent: 1_000_000n, paid: 0n, owed: 2_500n });
  w.send(agent, seller, 1_000_000n);
  w.send(agent, owner, 500_000n); // a refund at the Pro rate isn't spending either
  w.mine(5n);
  await w.ledger.tick();
  assert.deepEqual(await w.ledger.owed(agent), { spent: 2_000_000n, paid: 0n, owed: 3_500n });

  pro = false; // Pro ended: the Pro-time spending isn't charged again at 0.25%
  assert.deepEqual(await w.ledger.owed(agent), { spent: 2_000_000n, paid: 0n, owed: 3_500n });
  w.send(agent, seller, 1_000_000n);
  w.mine(5n);
  await w.ledger.tick();
  assert.deepEqual(await w.ledger.owed(agent), { spent: 3_000_000n, paid: 0n, owed: 6_000n });
  assert.deepEqual(w.store.get(agent)!.outRated, { "10": { [seller.toLowerCase()]: 1_000_000n, [owner.toLowerCase()]: 500_000n } });
});

test("plan rates: a rate equal to the base one is stored as base spending", async () => {
  const w = world({ rateOf: () => 25 });
  const agent = addr(), seller = addr();
  await w.ledger.tick();
  await w.ledger.owed(agent);
  w.send(agent, seller, 1_000n);
  w.mine(5n);
  await w.ledger.tick();
  assert.equal(w.store.get(agent)!.outRated, undefined);
  assert.equal((await w.ledger.owed(agent)).spent, 1_000n);
});

function minWorld() {
  const store = new MemoryUsageStore();
  let block = 1_000n;
  const transfers: AgentTransfer[] = [];
  let txn = 0;
  const logs: UsageLogs = {
    latestBlock: async () => block,
    transfersFrom: async (agents, f, t) => {
      const set = new Set(agents.map((a) => a.toLowerCase()));
      return transfers.filter((x) => set.has(x.from.toLowerCase()) && x.block >= f && x.block <= t);
    },
  };
  const recipient = addr();
  const ledger = usageFeeLedger({ store, logs, bps: 25, recipient, confirmations: 0n, refundMin: 10_000n });
  const hash = () => `0x${(++txn).toString(16).padStart(64, "0")}` as Hex;
  return {
    ledger, store, recipient, hash,
    spend: async (from: Address, to: Address, value: bigint) => {
      transfers.push({ from, to, value, block: block + 1n, tx: hash() });
      block += 5n;
      await ledger.tick();
    },
  };
}

test("refund minimum: a top-up → refund cycle that paid less than the minimum pays the difference; spending 4 USDC means none", async () => {
  const w = minWorld();
  const agent = addr(), owner = addr(), seller = addr();
  await w.ledger.tick();
  await w.ledger.owed(agent);
  assert.equal((await w.ledger.owed(agent)).surcharge, 0n); // no top-up yet: no cycle
  w.ledger.recordTopUp(agent, owner, 0n, w.hash());
  await w.spend(agent, seller, 1_000_000n); // 1 USDC → debt 0.0025
  assert.deepEqual(await w.ledger.owed(agent), { spent: 1_000_000n, paid: 0n, owed: 2_500n, surcharge: 7_500n, cycleShort: 10_000n });

  // The refund pays 0.01: 0.0025 usage + 0.0075 refund minimum; the cycle closes.
  w.ledger.recordRefund(agent, owner, 10_000n, w.hash(), 7_500n);
  assert.deepEqual(await w.ledger.owed(agent), { spent: 1_000_000n, paid: 2_500n, owed: 0n, surcharge: 0n, cycleShort: 0n });

  // The surcharge never lowers a later usage debt.
  w.ledger.recordTopUp(agent, owner, 0n, w.hash());
  await w.spend(agent, seller, 4_000_000n); // +0.01 debt this cycle: no surcharge
  assert.deepEqual(await w.ledger.owed(agent), { spent: 5_000_000n, paid: 2_500n, owed: 10_000n, surcharge: 0n, cycleShort: 10_000n });
  w.ledger.recordRefund(agent, owner, 10_000n, w.hash());

  // Fees paid at top-ups during the cycle count toward the minimum.
  const t = w.hash();
  w.ledger.recordTopUp(agent, owner, 4_000n, t);
  assert.equal((await w.ledger.owed(agent)).surcharge, 6_000n);
  // A second refund without a top-up in between pays no minimum.
  w.ledger.recordRefund(agent, owner, 6_000n, w.hash(), 6_000n);
  assert.equal((await w.ledger.owed(agent)).surcharge, 0n);
  w.ledger.recordRefund(agent, owner, 0n);
  assert.equal((await w.ledger.owed(agent)).surcharge, 0n);
});

test("zero-value transfers are neither spending nor fees (they can't overwrite a real fee in the same transaction)", async () => {
  const w = world();
  const agent = addr(), seller = addr();
  await w.ledger.tick();
  await w.ledger.owed(agent); // start tracking
  w.send(agent, seller, 0n);
  w.send(agent, w.recipient, 0n);
  w.send(agent, seller, 400_000n);
  w.mine(5n);
  await w.ledger.tick();
  assert.deepEqual(await w.ledger.owed(agent), { spent: 400_000n, paid: 0n, owed: 1_000n });
});
