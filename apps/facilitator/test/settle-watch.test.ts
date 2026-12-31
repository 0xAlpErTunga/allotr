import { test } from "node:test";
import assert from "node:assert/strict";
import { alertText, ERR } from "@allotrxyz/shared";
import { readFileSync } from "node:fs";
import { CIRCLE_SILENT } from "@allotrxyz/facilitator";
import { ALL_BUSY, createSettleWatch, watchSettlements } from "../src/settle-watch.ts";

test("failing payments: three of our own failures in a row alert once an hour; a buyer's failure and a success don't", async () => {
  let t = 0, answer: () => unknown = () => ({ success: true });
  const lines: string[] = [];
  const f = watchSettlements({ settle: async () => answer() } as never, createSettleWatch({ now: () => t, log: (l) => lines.push(l) }));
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

const CIRCLE = { paymentRequirements: { extra: { name: "GatewayWalletBatched" } } } as never;
const silent = { success: false, errorReason: ERR.settlementInProgress, errorMessage: `${CIRCLE_SILENT}; the payment may have gone through` };

test("Circle gives no answer: alerts on /settle and on /verify, in its own words; a repeat that has to wait and a buyer without balance don't", async () => {
  for (const by of ["settle", "verify"] as const) {
    const lines: string[] = [];
    let answer: unknown = { success: false, errorReason: ERR.settlementInProgress, errorMessage: "the payment may have gone through; Circle's answer isn't known yet" };
    const f = watchSettlements({ verify: async () => { throw new Error("timeout"); }, settle: async () => answer } as never,
      createSettleWatch({ log: () => assert.fail("not the ordinary payments") }), undefined, createSettleWatch({ what: "Circle Gateway payments", log: (l) => lines.push(l) }));
    for (let i = 0; i < 20; i++) await f.settle(CIRCLE);
    answer = { success: false, errorReason: ERR.insufficientFunds };
    for (let i = 0; i < 20; i++) await f.settle(CIRCLE);
    assert.deepEqual(lines, []);
    answer = silent;
    for (let i = 0; i < 3; i++) await (by === "settle" ? f.settle(CIRCLE) : assert.rejects(f.verify(CIRCLE), /timeout/));
    assert.equal(lines.length, 1);
    assert.match(alertText(lines[0]!)!, /^URGENT Circle Gateway payments are failing: 3 of 3 in the last hour, the last 3 in a row \(Circle gives no answer\)$/);
  }
});

test("payments through Circle that work don't hide ordinary ones that fail, and the other way round", async () => {
  const ordinary: string[] = [], circle: string[] = [];
  let down: "chain" | "circle" = "chain";
  const f = watchSettlements({ settle: async (r: unknown) => (r === CIRCLE ? (down === "circle" ? silent : { success: true }) : down === "chain" ? { success: false, errorReason: ERR.unexpectedSettle } : { success: true }) } as never,
    createSettleWatch({ log: (l) => ordinary.push(l) }), undefined, createSettleWatch({ what: "Circle Gateway payments", log: (l) => circle.push(l) }));
  const round = async () => { for (let i = 0; i < 3; i++) { await f.settle({} as never); for (let k = 0; k < 5; k++) await f.settle(CIRCLE); } };
  await round();
  assert.deepEqual([ordinary.length, circle.length], [1, 0]);
  down = "circle";
  await round();
  assert.deepEqual([ordinary.length, circle.length], [1, 1]);
});

test("the watch hands on everything it is asked with: whose payment it is decides if a new buyer can be served", async () => {
  const seen: unknown[] = [];
  const f = watchSettlements({ verify: async (...a: unknown[]) => void seen.push(["verify", ...a]), settle: async (...a: unknown[]) => (seen.push(["settle", ...a]), { success: true }) } as never);
  for (const req of [{}, CIRCLE] as never[]) {
    await f.verify(req, { owner: "acct" });
    await f.settle(req, { owner: "acct" });
  }
  assert.deepEqual(seen, [["verify", {}, { owner: "acct" }], ["settle", {}, { owner: "acct" }], ["verify", CIRCLE, { owner: "acct" }], ["settle", CIRCLE, { owner: "acct" }]]);
});
