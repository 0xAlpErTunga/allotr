// Usage fee ledger: spent = transfers leaving the agent (excluding those to owners and to the fee recipient),
// by continuous scanning; owed = floor(bps% × spent) − paid.

import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Address } from "viem";
import { MemoryUsageStore, usageFeeLedger, usageFeeOwed, type AgentTransfer, type UsageLogs } from "../src/index.ts";

const addr = () => privateKeyToAccount(generatePrivateKey()).address;

function world(o: { chunk?: bigint; fail?: () => boolean } = {}) {
  let block = 1_000n;
  const transfers: AgentTransfer[] = [];
  const calls: [bigint, bigint, number][] = [];
  const logs: UsageLogs = {
    latestBlock: async () => block,
    transfersFrom: async (agents, f, t) => {
      if (o.fail?.()) throw new Error("RPC down");
      calls.push([f, t, agents.length]);
      const set = new Set(agents.map((a) => a.toLowerCase()));
      return transfers.filter((x) => set.has(x.from.toLowerCase()) && x.block >= f && x.block <= t);
    },
  };
  const store = new MemoryUsageStore();
  const recipient = addr();
  const ledger = usageFeeLedger({ store, logs, bps: 25, recipient, chunk: o.chunk ?? 200n });
  return {
    ledger, store, calls, recipient,
    mine: (n = 1n) => (block += n),
    send: (from: Address, to: Address, value: bigint) => transfers.push({ from, to, value, block: block + 1n }),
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
  w.send(agent, w.recipient, 1_000n);
  w.mine(5n);
  await w.ledger.tick();
  assert.deepEqual(await w.ledger.owed(agent), { spent: 600_000n, paid: 0n, owed: 1_500n });
  w.ledger.recordRefund(agent, owner, 1_500n); // the debt was deducted at the refund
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
