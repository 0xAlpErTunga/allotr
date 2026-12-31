import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEther } from "viem";
import { createGasRefill, SwapNotSent, type GasRefillOptions, type RefillChain } from "../src/gas-refill.ts";

const PRICE = 3000n * 10n ** 8n;

function setup(over: Partial<GasRefillOptions> = {}) {
  const s = {
    t: 1_800_000_000, gas: parseEther("0.002"), usdc: 100_000_000n, source: "chainlink" as "chainlink" | "fixed", kept: undefined as string | undefined,
    swaps: [] as [bigint, bigint][], lines: [] as string[], result: (): Promise<{ hash: `0x${string}`; ok: boolean }> => Promise.resolve({ hash: "0x1", ok: true }),
  };
  const chain: RefillChain = { gas: async () => s.gas, usdc: async () => s.usdc, swap: async (usdc, minWei) => { s.swaps.push([usdc, minWei]); return s.result(); } };
  const make = () => createGasRefill({
    chain, price: { get: async () => ({ price: PRICE, source: s.source, updatedAt: s.t }) }, belowWei: parseEther("0.005"), toWei: parseEther("0.01"), maxPerDay: 40_000_000n,
    spent: { get: () => s.kept, set: (v) => void (s.kept = v) }, now: () => s.t, log: (l) => void s.lines.push(l), ...over,
  });
  return { s, make, refill: make() };
}

test("low: swaps what is missing up to the target, for at least the Chainlink price less 1%", async () => {
  const { s, refill } = setup();
  assert.equal(await refill.run(), "filled");
  assert.deepEqual(s.swaps, [[24_000_000n, parseEther("0.00792")]]); // 0.008 ETH at $3000
  s.gas = parseEther("0.0099");
  assert.equal(await refill.run(), "waiting");
  s.t += 600;
  assert.equal(await refill.run(), "enough"); // above the level it starts at, though below the target
  assert.equal(s.swaps.length, 1);
});

test("a day's limit holds, over a restart too, and what is left of it is used", async () => {
  const { s, refill, make } = setup();
  await refill.run();
  s.t += 600;
  assert.equal(await make().run(), "filled");
  assert.equal(s.swaps[1]![0], 16_000_000n); // 40 a day
  s.t += 600;
  const third = make();
  assert.equal(await third.run(), "day_used_up");
  await third.run();
  assert.equal(s.lines.filter((l) => l.startsWith("!!!")).length, 1); // said once
  s.t += 86_400 - 1_200;
  assert.equal(await third.run(), "filled"); // the first one is a day old
  assert.equal(s.swaps[2]![0], 24_000_000n);
});

test("nothing is swapped without a fresh Chainlink price, or without collected fees", async () => {
  const { s, refill } = setup();
  s.source = "fixed";
  assert.equal(await refill.run(), "no_price");
  s.source = "chainlink";
  s.usdc = 499_999n;
  assert.equal(await refill.run(), "no_money");
  s.usdc = 3_000_000n;
  assert.equal(await refill.run(), "filled"); // no pause after a look that sent nothing
  assert.deepEqual(s.swaps.map(([u]) => u), [3_000_000n]);
});

test("a swap that reverted or wasn't sent doesn't count; one whose outcome nobody learned does; neither is repeated at once", async () => {
  const { s, refill } = setup();
  s.result = async () => ({ hash: "0x2", ok: false });
  assert.equal(await refill.run(), "failed");
  assert.deepEqual(JSON.parse(s.kept!), []);
  assert.equal(await refill.run(), "waiting");
  s.t += 600;
  s.result = () => Promise.reject(new SwapNotSent("the pool's price is too far from Chainlink's"));
  assert.equal(await refill.run(), "failed");
  assert.deepEqual(JSON.parse(s.kept!), []);
  s.t += 600;
  s.result = () => Promise.reject(new Error("timed out while waiting for the receipt"));
  assert.equal(await refill.run(), "failed");
  assert.deepEqual(JSON.parse(s.kept!), [[s.t, "24000000"]]);
  assert.match(refill.status().error!, /timed out/);
});

test("a damaged record of earlier swaps stops it instead of starting the day anew; two calls at once swap once", async () => {
  const { s, refill } = setup();
  s.kept = '{"x":1}';
  assert.equal(await refill.run(), "failed");
  assert.equal(s.swaps.length, 0);
  const b = setup();
  assert.deepEqual(await Promise.all([b.refill.run(), b.refill.run()]), ["filled", "filled"]);
  assert.equal(b.s.swaps.length, 1);
  assert.throws(() => setup({ toWei: 1n }), /target/);
});
