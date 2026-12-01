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
