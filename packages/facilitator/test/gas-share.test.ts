// Who gets the gas when little of it is left.

import { test } from "node:test";
import assert from "node:assert/strict";
import { GasShare } from "../src/gas-share.ts";

const HOUR = 3_600_000;
/** `shops` that settle as fast as they may (300 a minute each) for `hours`, and one that sells `sales` an hour; what is left and how many of its sales were refused. */
function drain(o: { gas: number; shops: number; hours: number; sales: number }) {
  let t = 0;
  let left = o.gas;
  const g = new GasShare({ left: () => left, now: () => t });
  let refused = 0;
  const pay = (shop: string) => left > 0 && !g.over(shop) && (g.sent(shop), left--, true);
  for (let second = 0; second < o.hours * 3600; second++) {
    t = second * 1000;
    for (let i = 0; i < o.shops; i++) for (let k = 0; k < 5; k++) pay(`bad${i}`);
    if (second % Math.floor(3600 / o.sales) === 0 && !pay("honest")) refused++;
  }
  return { left, refused };
}

test("with enough gas, or when it isn't known how much there is, nobody is limited", () => {
  for (const left of [5_000, null]) {
    const g = new GasShare({ left: () => left });
    for (let i = 0; i < 10_000; i++) g.sent("a");
    assert.equal(g.over("a"), false);
  }
});

test("one very busy shop leaves gas for the others for a day", () => {
  const { left, refused } = drain({ gas: 7_000, shops: 1, hours: 24, sales: 15 });
  assert.ok(left > 1_000, String(left));
  assert.equal(refused, 0);
});

test("ten such shops: still hours, and a shop with ordinary sales isn't refused in them", () => {
  const { left, refused } = drain({ gas: 7_000, shops: 10, hours: 4, sales: 15 });
  assert.ok(left > 200, String(left));
  assert.equal(refused, 0);
});

test("the part is counted over the last hour: a shop that waited goes on", () => {
  let t = 0;
  const g = new GasShare({ left: () => 1_000, now: () => t });
  for (let i = 0; i < 49; i++) g.sent("a");
  assert.equal(g.over("a"), false);
  g.sent("a");
  assert.equal(g.over("a"), true);
  assert.equal(g.over("b"), false);
  t = HOUR - 1;
  assert.equal(g.over("a"), true);
  t = HOUR;
  assert.equal(g.over("a"), false);
});

/** New accounts by the hour, each with `each` payments; a new shop and an old one with a sale every 4 minutes. */
function comeAndGo(o: { gas: number; perHour: number; each: number; hours: number; rule: boolean }) {
  let t = 0;
  let left = o.gas;
  const g = new GasShare({ left: () => left, now: () => t, ...(o.rule && { established: (s: string) => s === "old" }) });
  const refused = { old: 0, new: 0 };
  const pay = (shop: string) => left > 0 && !g.over(shop) && (g.sent(shop), left--, true);
  const had = new Map<number, number>();
  for (let second = 0; second < o.hours * 3600; second++) {
    t = second * 1000;
    const last = Math.floor((second * o.perHour) / 3600);
    for (let i = Math.max(0, last - 200); i <= last; i++) for (let k = 0; k < 5; k++) if ((had.get(i) ?? 0) < o.each && pay(`bad${i}`)) had.set(i, (had.get(i) ?? 0) + 1);
    if (second % 240 === 0) for (const s of ["old", "new"] as const) if (!pay(s)) refused[s]++;
  }
  return { left, refused };
}

test("many new accounts that never paid a fee: a shop that paid before isn't refused", () => {
  const o = { gas: 7_000, perHour: 100, each: 130, hours: 12 };
  const without = comeAndGo({ ...o, rule: false }), rule = comeAndGo({ ...o, rule: true });
  assert.ok(without.left === 0 && without.refused.old > 100);
  assert.ok(rule.left > 1_500, String(rule.left));
  assert.equal(rule.refused.old, 0);
});

test("a shop that starts paying us is asked about again after a minute; nobody is asked about while there is enough gas", () => {
  let t = 0, left = 9_000, paid = false;
  const asked: string[] = [];
  const g = new GasShare({ left: () => left, now: () => t, established: (o) => (asked.push(o), paid) });
  assert.equal(g.over("a"), false);
  assert.deepEqual(asked, []);
  left = 400; // a twentieth is 20
  for (let i = 0; i < 20; i++) g.sent(`x${i}`);
  assert.equal(g.over("a"), true);
  paid = true;
  assert.equal(g.over("a"), true);
  t = 60_000;
  assert.equal(g.over("a"), false);
});
