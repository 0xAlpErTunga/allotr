// What a top-up → refund cycle costs the relay in gas, in USDC units.

import { test } from "node:test";
import assert from "node:assert/strict";
import { gasCostMicroUsdc } from "@allotrxyz/facilitator-app/billing";
import { createRefundCost } from "../src/refund-cost.ts";

const ETH = 1_640n * 10n ** 8n; // USD, 8 decimals
const world = (gwei: number) => {
  let reads = 0, clock = 0, price = BigInt(gwei * 1e9), down = false;
  const cost = createRefundCost({
    gasPrice: async () => { reads++; if (down) throw new Error("rpc down"); return price; },
    usdc: async (wei) => gasCostMicroUsdc(wei, ETH), now: () => clock,
  });
  return { cost, reads: () => reads, tick: (ms: number) => (clock += ms), set: (g: number) => (price = BigInt(g * 1e9)), down: (x: boolean) => (down = x) };
};

test("one top-up and its refund: about 0.003 USDC at Base's usual gas price, in step with the price after that", async () => {
  const w = world(0.006);
  const c = (await w.cost())!;
  assert.equal(c({ topUps: 1, grants: 1 }), 2_933n); // 298,000 gas × 0.006 gwei × 1,640 USD
  assert.equal(c({ topUps: 3, grants: 2 }), 6_200n);
  w.set(0.06);
  assert.equal((await w.cost())!({ topUps: 1, grants: 1 }), 2_933n); // the price read a moment ago still holds
  w.tick(10_000);
  assert.equal((await w.cost())!({ topUps: 1, grants: 1 }), 29_324n);
  assert.equal(w.reads(), 2);
});

test("prices that can't be read: null, and read again after a while", async () => {
  const w = world(0.006);
  w.down(true);
  assert.equal(await w.cost(), null);
  w.down(false);
  w.tick(10_000);
  assert.ok(await w.cost());
});
