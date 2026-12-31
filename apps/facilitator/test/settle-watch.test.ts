import { test } from "node:test";
import assert from "node:assert/strict";
import { alertText, ERR } from "@allotrxyz/shared";
import { readFileSync } from "node:fs";
import { ALL_BUSY, createSettleWatch, watchSettlements } from "../src/settle-watch.ts";

test("failing payments: three of our own failures in a row alert once an hour; a buyer's failure and a success don't", async () => {
  let t = 0, answer: () => unknown = () => ({ success: true });
  const lines: string[] = [];
  const f = watchSettlements({ verify: 1, settle: async () => answer() } as never, createSettleWatch({ now: () => t, log: (l) => lines.push(l) }));
  assert.equal((f as unknown as { verify: number }).verify, 1);
  const settle = async (n: number, a: () => unknown) => { answer = a; for (let i = 0; i < n; i++) await f.settle({} as never).catch(() => {}); };
  const ours = () => ({ success: false, errorReason: ERR.unexpectedSettle });
  await settle(20, () => ({ success: false, errorReason: ERR.insufficientFunds }));
  await settle(2, ours);
  await settle(1, () => ({ success: true }));
  await settle(2, ours);
  assert.deepEqual(lines, []);
  await settle(1, () => { throw new Error("boom"); });
  assert.equal(lines.length, 1);
  assert.match(alertText(lines[0]!)!, /^URGENT payments are failing: 5 of 6 in the last hour, the last 3 in a row \(unexpected_settle_error, internal_error\)$/);
  await settle(30, ours);
  assert.equal(lines.length, 1);
  t += 3_600_000;
  await settle(2, ours); // the old ones no longer count
  assert.equal(lines.length, 1);
  await settle(1, ours);
  assert.equal(lines.length, 2);
});

test("failing payments: half of many alert too, and an exception still reaches the caller", async () => {
  const lines: string[] = [];
  const w = createSettleWatch({ now: () => 0, log: (l) => lines.push(l) });
  for (let i = 0; i < 9; i++) (w.record(undefined), w.record("x"));
  assert.equal(lines.length, 0);
  (w.record(undefined), w.record("x"));
  assert.equal(lines.length, 1);
  await assert.rejects(watchSettlements({ settle: async () => { throw new Error("boom"); } } as never, w).settle({} as never), /boom/);
});

test("failing payments: all sender wallets busy for a minute alerts; a burst, a refused buyer or one with too many payments doesn't", async () => {
  let t = 0, noneFree = true, message = `${ALL_BUSY}; nothing was sent`, ok = false;
  const lines: string[] = [];
  const f = watchSettlements({ settle: async () => (ok ? { success: true } : { success: false, errorReason: ERR.settlementInProgress, errorMessage: message }) } as never,
    createSettleWatch({ now: () => t, log: (l) => lines.push(l) }), () => noneFree);
  const settle = async (n: number) => { for (let i = 0; i < n; i++) await f.settle({} as never); };
  await settle(8); // a burst
  ok = true;
  await settle(20);
  ok = false;
  t = 120_000;
  message = "this buyer is refused today";
  await settle(20);
  message = `${ALL_BUSY}; nothing was sent`;
  noneFree = false; // the buyer's own limit
  await settle(20);
  noneFree = true;
  await settle(1);
  t += 30_000;
  await settle(1);
  assert.deepEqual(lines, []);
  t += 30_000;
  await settle(1);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /the last 3 in a row \(all sender wallets are busy\)/);
  // The words come from the sender wallets' own code
  assert.ok(readFileSync(new URL("../../../packages/facilitator/src/tills.ts", import.meta.url), "utf8").includes(`"${ALL_BUSY}`));
});
