// Usage fee ledger: spent = transfers leaving the agent (excluding those to owners and the fees it paid),
// by continuous scanning; owed = floor(bps% × spent) − paid.

import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Address, Hex } from "viem";
import { MemoryUsageStore, usageFeeLedger, usageFeeOwed, usageFeeOwedRated, type AgentTransfer, type TopUpFee, type UsageLogs } from "../src/index.ts";

const addr = () => privateKeyToAccount(generatePrivateKey()).address;

function world(o: { chunk?: bigint; fail?: () => boolean; confirmations?: bigint; rateOf?: (agent: Address) => number | undefined; gateway?: { wallet: Address; heldFor(a: Address): Promise<bigint> } } = {}) {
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
  const relayer = addr();
  const senders = new Map<string, Address>(); // tx → who sent it (the facilitator of some seller unless said otherwise)
  const asked: Hex[] = [];
  logs.senderOf = async (tx) => {
    if (o.fail?.()) throw new Error("RPC down");
    asked.push(tx);
    return senders.get(tx);
  };
  const ledger = usageFeeLedger({ store, logs, bps: 25, recipient, relayers: [relayer], chunk: o.chunk ?? 200n, confirmations: o.confirmations ?? 0n, ...(o.rateOf && { rateOf: o.rateOf }), ...(o.gateway && { gateway: o.gateway }) });
  const hash = () => `0x${(++txn).toString(16).padStart(64, "0")}` as Hex;
  return {
    ledger, store, calls, recipient, relayer, asked,
    head: () => block,
    mine: (n = 1n) => (block += n),
    send: (from: Address, to: Address, value: bigint, sender: Address = addr()) => {
      const tx = hash();
      transfers.push({ from, to, value, block: block + 1n, tx });
      senders.set(tx, sender);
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
  await w.ledger.recordTopUp(agent, owner, 0n); // the relay topped up: the owner is learned
  w.send(agent, seller, 600_000n);
  w.send(agent, owner, 300_000n); // the user bypassed the relay and refunded themselves
  w.mine(5n);
  await w.ledger.tick();
  assert.deepEqual(await w.ledger.owed(agent), { spent: 600_000n, paid: 0n, owed: 1_500n });
  const feeTx = w.send(agent, w.recipient, 1_500n); // the debt was deducted at the refund
  await w.ledger.recordRefund(agent, owner, 1_500n, feeTx);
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
  await w.ledger.recordTopUp(agent, owner, 0n);
  w.send(agent, seller, 4_000_000n); // debt 10 000
  w.mine(2n);
  await w.ledger.tick();
  assert.equal((await w.ledger.owed(agent)).owed, 10_000n);
  // A top-up paid 4 000 and a refund fee of 1 000 went out, both sent by the relay, which crashed before recording them.
  w.topUpFee(agent, 4_000n);
  w.send(agent, w.recipient, 1_000n, w.relayer);
  // Another top-up the relay recorded at once, then the scan sees it too.
  const recorded = w.topUpFee(agent, 2_000n);
  await w.ledger.recordTopUp(agent, owner, 2_000n, recorded);
  assert.equal((await w.ledger.owed(agent)).paid, 2_000n);
  w.mine(3n);
  await w.ledger.tick();
  assert.deepEqual(await w.ledger.owed(agent), { spent: 4_000_000n, paid: 7_000n, owed: 3_000n });
  await assert.rejects(w.ledger.recordTopUp(agent, owner, 5n), /transaction hash/);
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
  await w.ledger.recordTopUp(agent, owner, 0n);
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
  await w.ledger.recordTopUp(agent, owner, 0n, w.hash());
  await w.spend(agent, seller, 1_000_000n); // 1 USDC → debt 0.0025
  assert.deepEqual(await w.ledger.owed(agent), { spent: 1_000_000n, paid: 0n, owed: 2_500n, surcharge: 7_500n, cycleShort: 10_000n });

  // The refund pays 0.01: 0.0025 usage + 0.0075 refund minimum; the cycle closes.
  await w.ledger.recordRefund(agent, owner, 10_000n, w.hash(), 7_500n);
  assert.deepEqual(await w.ledger.owed(agent), { spent: 1_000_000n, paid: 2_500n, owed: 0n, surcharge: 0n, cycleShort: 0n });

  // The surcharge never lowers a later usage debt.
  await w.ledger.recordTopUp(agent, owner, 0n, w.hash());
  await w.spend(agent, seller, 4_000_000n); // +0.01 debt this cycle: no surcharge
  assert.deepEqual(await w.ledger.owed(agent), { spent: 5_000_000n, paid: 2_500n, owed: 10_000n, surcharge: 0n, cycleShort: 10_000n });
  await w.ledger.recordRefund(agent, owner, 10_000n, w.hash());

  // Fees paid at top-ups during the cycle count toward the minimum.
  const t = w.hash();
  await w.ledger.recordTopUp(agent, owner, 4_000n, t);
  assert.equal((await w.ledger.owed(agent)).surcharge, 6_000n);
  // A second refund without a top-up in between pays no minimum.
  await w.ledger.recordRefund(agent, owner, 6_000n, w.hash(), 6_000n);
  assert.equal((await w.ledger.owed(agent)).surcharge, 0n);
  await w.ledger.recordRefund(agent, owner, 0n);
  assert.equal((await w.ledger.owed(agent)).surcharge, 0n);
});

test("refund minimum: when a cycle's gas costs more than the minimum, the refund pays that; every top-up and every grant's refund counts", async () => {
  const w = minWorld(); // minimum 10_000
  const agent = addr(), owner = addr(), seller = addr();
  await w.ledger.tick();
  const cost = ({ topUps, grants }: { topUps: number; grants: number }) => BigInt(topUps * 7_000 + (grants + 1) * 1_000);
  await w.ledger.owed(agent, cost);
  assert.equal((await w.ledger.owed(agent, cost)).surcharge, 0n); // no top-up yet: nothing to pay back
  const topUp = (grant: bigint, fee = 0n) => w.ledger.recordTopUp(agent, owner, fee, w.hash(), undefined, grant);
  await topUp(1n);
  assert.equal((await w.ledger.owed(agent, cost)).surcharge, 10_000n); // 9000: the minimum covers it
  await topUp(1n);
  assert.equal((await w.ledger.owed(agent, cost)).surcharge, 16_000n);
  await topUp(2n);
  assert.equal((await w.ledger.owed(agent, cost)).surcharge, 24_000n);
  assert.equal((await w.ledger.owed(agent)).surcharge, 10_000n); // prices unknown: the minimum
  // Usage fees count toward it, paid (at a top-up) or owed
  await topUp(2n, 5_000n); // 31000 + the usage fee of 2 USDC below
  await w.spend(agent, seller, 4_000_000n); // 10_000 due, 5_000 of it paid
  const q = await w.ledger.owed(agent, cost);
  assert.deepEqual([q.owed, q.surcharge, q.cycleShort], [5_000n, 21_000n, 26_000n]);
  // The refund closes the cycle; the next one starts from its own top-ups
  await w.ledger.recordRefund(agent, owner, 26_000n, w.hash(), 21_000n);
  assert.equal((await w.ledger.owed(agent, cost)).surcharge, 0n);
  await topUp(1n);
  assert.equal((await w.ledger.owed(agent, cost)).surcharge, 10_000n);

  // Deposits at Circle count too, with one withdrawal for all of them; outside a cycle nothing does
  await w.ledger.recordGatewayDeposit(agent, owner);
  assert.equal((await w.ledger.owed(agent, cost)).surcharge, 23_000n); // top-up, deposit, withdrawal; one grant
  await w.ledger.recordGatewayDeposit(agent, owner);
  assert.equal((await w.ledger.owed(agent, cost)).surcharge, 30_000n);
  await w.ledger.recordRefund(agent, owner, 30_000n, w.hash(), 30_000n);
  await w.ledger.recordGatewayDeposit(agent, owner);
  assert.equal((await w.ledger.owed(agent, cost)).surcharge, 0n);
  await topUp(1n);
  assert.equal((await w.ledger.owed(agent, cost)).surcharge, 10_000n);

  // A cycle opened before top-ups were counted is taken as one top-up
  const old = addr();
  w.store.set(old, { since: 0n, feesPaid: 0n, fees: {}, owners: [owner], out: {}, cycleOpen: true });
  assert.equal((await w.ledger.owed(old, (c) => cost(c) * 2n)).surcharge, 18_000n);
  await w.ledger.recordTopUp(old, owner, 0n, w.hash(), undefined, 1n);
  assert.equal((await w.ledger.owed(old, cost)).surcharge, 17_000n);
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

test("a payment to a seller at the fee recipient's address is spending, not a fee; only a transfer the relay recorded or sent is a fee", async () => {
  const w = world();
  const agent = addr(), owner = addr(), seller = addr();
  await w.ledger.tick();
  await w.ledger.recordTopUp(agent, owner, 0n);
  // The demo API is paid at the treasury address: settled by a facilitator, not by the relay.
  w.send(agent, w.recipient, 1_000_000n);
  w.send(agent, seller, 1_000_000n);
  w.mine(5n);
  await w.ledger.tick();
  assert.deepEqual(await w.ledger.owed(agent), { spent: 2_000_000n, paid: 0n, owed: 5_000n });
  assert.equal(w.asked.length, 1); // the sender is asked only for the transfer to the fee recipient
  // The debt is paid at a refund: recorded by the relay (no sender lookup needed), then seen by the scan.
  const feeTx = w.send(agent, w.recipient, 5_000n, w.relayer);
  await w.ledger.recordRefund(agent, owner, 5_000n, feeTx);
  w.mine(5n);
  await w.ledger.tick();
  assert.deepEqual(await w.ledger.owed(agent), { spent: 2_000_000n, paid: 5_000n, owed: 0n });
  assert.equal(w.asked.length, 1);
  // Money back to an owner who is also the fee recipient stays a refund, whoever sent it.
  const treasuryAgent = addr();
  await w.ledger.recordTopUp(treasuryAgent, w.recipient, 0n);
  w.send(treasuryAgent, w.recipient, 700_000n);
  w.mine(5n);
  await w.ledger.tick();
  assert.deepEqual(await w.ledger.owed(treasuryAgent), { spent: 0n, paid: 0n, owed: 0n });
});

test("a record that already holds a seller payment booked as a fee stays as it is: no debt, and later spending is charged normally", async () => {
  const w = world();
  const agent = addr(), owner = addr(), seller = addr();
  await w.ledger.tick();
  // As the scan used to write it: the payment under the recipient's key (not spent) and as a fee of its transaction.
  w.store.set(agent, { since: w.head(), feesPaid: 0n, fees: { [`0x${"ab".repeat(32)}`]: 1_000n }, owners: [owner], out: { [w.recipient.toLowerCase()]: 1_000n } });
  assert.deepEqual(await w.ledger.owed(agent), { spent: 0n, paid: 1_000n, owed: 0n });
  w.send(agent, seller, 1_000_000n);
  w.send(agent, w.recipient, 1_000n); // the same kind of payment now counts as spending
  w.mine(5n);
  await w.ledger.tick();
  assert.deepEqual(await w.ledger.owed(agent), { spent: 1_001_000n, paid: 1_000n, owed: 1_502n });
});

test("a failed sender lookup fails the round: the transfer is counted on the retry, once", async () => {
  let down = false;
  const w = world({ fail: () => down });
  const agent = addr(), owner = addr();
  await w.ledger.tick();
  await w.ledger.recordTopUp(agent, owner, 0n);
  w.send(agent, w.recipient, 400_000n, w.relayer);
  w.mine(5n);
  down = true;
  await assert.rejects(w.ledger.tick(), /RPC down/);
  down = false;
  await w.ledger.tick();
  assert.deepEqual(await w.ledger.owed(agent), { spent: 0n, paid: 400_000n, owed: 0n });
});

test("a record created by the relay's first top-up starts at that block (or the head), never at 0: nothing earlier is charged", async () => {
  const w = world();
  const agent = addr(), other = addr(), owner = addr(), seller = addr();
  await w.ledger.tick();
  await w.ledger.owed(other); // another agent keeps the scan's cursor behind
  w.send(agent, seller, 5_000_000n); // before the agent's first top-up: after the cursor, not tracked
  w.mine(2n);
  await w.ledger.recordTopUp(agent, owner, 0n);
  assert.equal(w.store.get(agent)!.since, w.head());
  w.send(agent, seller, 1_000_000n);
  w.mine(2n);
  await w.ledger.tick();
  assert.equal((await w.ledger.owed(agent)).spent, 1_000_000n);
  // With the top-up's block given, the record starts there.
  const late = addr();
  await w.ledger.recordTopUp(late, owner, 0n, undefined, 7n);
  assert.equal(w.store.get(late)!.since, 7n);
});

test("track: an agent whose first top-up is still pending is followed from the head; the scan finds the fee and the spending itself", async () => {
  const w = world();
  const agent = addr(), owner = addr(), seller = addr();
  await w.ledger.tick();
  w.send(agent, seller, 5_000_000n); // earlier: never charged
  w.mine(2n);
  await w.ledger.track(agent, owner);
  const r = w.store.get(agent)!;
  assert.deepEqual([r.since, r.owners, r.fees, r.cycleOpen], [w.head(), [owner], {}, undefined]);
  w.topUpFee(agent, 0n); // the pending top-up lands
  w.send(agent, seller, 2_000_000n);
  w.send(agent, owner, 300_000n); // back to the learned owner: a refund, not spending
  w.mine(5n);
  await w.ledger.tick();
  assert.deepEqual(await w.ledger.owed(agent), { spent: 2_000_000n, paid: 0n, owed: 5_000n });
});

test("Circle Gateway: a deposit isn't spending; what left the balance there is, except what came back to the wallet", async () => {
  let held = 0n, down = false, reads = 0;
  const wallet = addr();
  const w = world({ gateway: { wallet, heldFor: async () => (reads++, down ? Promise.reject(new Error("RPC down")) : held) } });
  const agent = addr(), other = addr(), seller = addr();
  await w.ledger.tick();
  await w.ledger.owed(agent);
  await w.ledger.owed(other);
  w.send(agent, seller, 100_000n);
  w.send(other, seller, 100_000n);
  w.mine();
  await w.ledger.tick();
  assert.equal((await w.ledger.owed(other)).spent, 100_000n);
  assert.equal(reads, 0); // only read for agents with a deposit

  w.send(agent, wallet, 1_000_000n);
  held = 1_000_000n;
  w.mine();
  await w.ledger.tick();
  assert.equal((await w.ledger.owed(agent)).spent, 100_000n);
  held = 700_000n; // 0.30 paid to sellers, booked by Circle
  assert.equal((await w.ledger.owed(agent)).spent, 400_000n);
  w.ledger.recordGatewayBack(agent, 690_000n); // 0.69 back in the wallet, 0.01 Circle's fee
  assert.equal((await w.ledger.owed(agent)).spent, 100_000n); // not burned at Circle yet: never below what's certain
  held = 0n;
  assert.equal((await w.ledger.owed(agent)).spent, 410_000n);
  assert.equal((await w.ledger.owed(agent)).owed, 1_025n);
  held = 5_000_000n; // someone else deposited for this agent
  assert.equal((await w.ledger.owed(agent)).spent, 100_000n);
  down = true;
  await assert.rejects(w.ledger.owed(agent), /RPC down/); // the relay then asks for no fee this time
  w.ledger.recordGatewayBack(addr(), 5n); // unknown agent: nothing
});

test("Circle Gateway with a plan rate: the deposit is off the rate it was made at", async () => {
  const wallet = addr();
  let held = 1_000_000n;
  const w = world({ rateOf: () => 10, gateway: { wallet, heldFor: async () => held } });
  const agent = addr();
  await w.ledger.tick();
  await w.ledger.owed(agent);
  w.send(agent, wallet, 1_000_000n);
  w.mine();
  await w.ledger.tick();
  assert.equal((await w.ledger.owed(agent)).owed, 0n);
  held = 0n;
  assert.equal((await w.ledger.owed(agent)).owed, 1_000n); // 0.10% of 1 USDC
});
