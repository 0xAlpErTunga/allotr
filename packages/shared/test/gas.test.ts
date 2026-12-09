// Gas monitor: warns once when it drops below the threshold, reports recovery; an RPC error isn't counted as "low".

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseEther } from "viem";
import { createGasMonitor } from "../src/gas.ts";

function setup(balances: (bigint | Error)[]) {
  const lines: string[] = [];
  let i = 0;
  const m = createGasMonitor({
    address: "0xabc",
    min: parseEther("0.001"),
    label: "test",
    log: (l) => lines.push(l),
    read: async () => {
      const b = balances[Math.min(i++, balances.length - 1)];
      if (b instanceof Error) throw b;
      return b;
    },
  });
  return { m, lines };
}

test("one warning when it drops below the threshold, one info line when it recovers", async () => {
  const { m, lines } = setup([parseEther("0.005"), parseEther("0.0005"), parseEther("0.0004"), parseEther("0.002")]);
  assert.equal((await m.check()).low, false);
  const s = await m.check();
  assert.equal(s.low, true);
  assert.equal(s.balance, "0.0005");
  await m.check(); // still low: no new warning
  assert.equal(lines.length, 1);
  assert.match(lines[0], /gas balance low/);
  assert.equal((await m.check()).low, false);
  assert.equal(lines.length, 2);
  assert.match(lines[1], /sufficient again/);
});

test("a read error keeps the last known balance and doesn't count as low", async () => {
  const { m } = setup([parseEther("0.01"), new Error("rpc down\ndetails")]);
  await m.check();
  const s = await m.check();
  assert.equal(s.low, false);
  assert.equal(s.balance, "0.01");
  assert.equal(s.error, "rpc down");
});

test("never read: balance null, not low", async () => {
  const { m } = setup([new Error("x")]);
  const s = await m.start();
  m.stop();
  assert.equal(s.balance, null);
  assert.equal(s.low, false);
  assert.equal(s.checkedAt, null);
});

test("gas price gate: defers above the limit, logs only on changes, caches reads, lets work through when the price can't be read", async () => {
  const { createGasPriceGate } = await import("../src/gas.ts");
  let price: bigint | Error = 50_000_000n; // 0.05 gwei
  let reads = 0;
  let t = 0;
  const logs: string[] = [];
  const gate = createGasPriceGate({
    read: async () => (reads++, price instanceof Error ? Promise.reject(price) : price),
    max: 100_000_000n, label: "test", log: (l) => logs.push(l), now: () => t, cacheMs: 1000,
  });
  assert.equal(await gate.defer(), false);
  price = 500_000_000n;
  assert.equal(await gate.defer(), false); // cached read
  assert.equal(reads, 1);
  t += 1000;
  assert.equal(await gate.defer(), true);
  t += 1000;
  assert.equal(await gate.defer(), true);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /0\.5 gwei is above 0\.1/);
  price = new Error("rpc down");
  t += 1000;
  assert.equal(await gate.defer(), false); // unknown → not deferred
  assert.equal(logs.length, 2);
  const off = createGasPriceGate({ read: async () => 10n ** 18n, max: 0n, label: "off" });
  assert.equal(await off.defer(), false);
});
