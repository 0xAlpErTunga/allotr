// The loss budget: what fails at one shop isn't missing at another, and all shops together lose no more than they may.

import { test } from "node:test";
import assert from "node:assert/strict";
import { LossBudget, paidBefore, type LossHistory, type Place } from "../src/loss-budget.ts";

const HOUR = 3_600_000;
const COST = 1_000n; // one failure
const DAY_WEI = 100_000n; // 50 failures for the seeds, 50 for the pot, of which one shop gets 25

function setup(history: LossHistory = [], o: Partial<ConstructorParameters<typeof LossBudget>[0]> = {}) {
  let t = 0;
  const budget = new LossBudget({ perDayWei: DAY_WEI, failureWei: COST, earnWei: 200n, now: () => t, ...o }, history);
  /** Lets payments fail at this shop until there's no room; how many. */
  const drain = (owner: string) => {
    let n = 0;
    for (let p: Place | null; (p = budget.take(owner)); n++) (p.failed(), budget.spend(owner, COST));
    return n;
  };
  return { budget, drain, later: (ms: number) => void (t += ms) };
}

test("failures at one shop stop at its seed and half of the pot; the others don't notice", () => {
  const { budget, drain } = setup();
  budget.earn("b");
  assert.equal(drain("a"), 3 + 25);
  assert.equal(budget.room("a"), false);
  for (const owner of ["b", "c", "never seen"]) assert.equal(budget.room(owner), true);
  assert.equal(drain("b"), 3 + 25);
  // The pot is empty now: a shop still has its own.
  assert.equal(drain("c"), 3);
});

test("what a shop earned is its own, whatever fails elsewhere", () => {
  const { budget, drain } = setup();
  for (let i = 0; i < 50; i++) budget.earn("good"); // ten failures' worth
  for (let i = 0; i < 40; i++) drain(`bad ${i}`);
  assert.equal(budget.room("new"), false); // failures at forty shops used up what there was for shops without earnings
  assert.equal(drain("good"), 10 + 3);
});

test("a shop that was shut opens again by itself, not at midnight", () => {
  const { budget, drain, later } = setup();
  drain("a");
  later(HOUR); // pot: 25/24 failures an hour for one shop, seed: 3/24
  assert.equal(drain("a"), 1);
  later(6 * HOUR);
  const n = drain("a");
  assert.ok(n >= 6 && n <= 8, String(n));
  later(100 * HOUR);
  assert.equal(drain("a"), 28); // full again, not more
});

test("a place on its way counts as failed until it is known; it is given back once", () => {
  const { budget } = setup();
  const places = Array.from({ length: 28 }, () => budget.take("a")!);
  assert.equal(budget.take("a"), null);
  places[0]!.back();
  places[0]!.back();
  places[0]!.failed();
  assert.ok(budget.take("a"));
  assert.equal(budget.take("a"), null);
  places[1]!.failed();
  assert.equal(budget.take("a"), null); // failed, its cost not told yet
  places[1]!.back(); // nobody told it
  places[1]!.back();
  assert.ok(budget.take("a"));
  assert.equal(budget.take("a"), null);
  for (const p of places.slice(2)) p.back();
  assert.deepEqual(budget.status("a"), { failureWei: "1000", pot: 50, seeds: 47, own: 3 });
});

test("how much is left, as a part of what a shop without earnings can have", () => {
  const { budget, drain } = setup();
  assert.equal(budget.left("a"), 1);
  for (let i = 0; i < 14; i++) budget.spend("a", COST);
  assert.equal(budget.left("a"), 0.5);
  drain("a");
  assert.equal(budget.left("a"), 0);
  for (let i = 0; i < 1_000; i++) budget.earn("a");
  assert.equal(budget.left("a"), 1);
});

test("a failure told by somebody else before its place is given back counts once, also with nothing left", () => {
  const { budget } = setup();
  let lost = 0;
  for (const owner of ["a", "b", "c", "d"]) for (let i = 0; i < 100; i++) {
    const p = budget.take(owner);
    if (!p) continue;
    budget.spend(owner, COST);
    p.back();
    lost++;
  }
  assert.ok(lost <= 50 + 4 * 3, String(lost));
});

test("a dearer failure is reckoned with at once, a cheaper one slowly", () => {
  const { budget, later } = setup();
  budget.spend("a", 3_000n);
  assert.equal(budget.status().failureWei, "3000");
  budget.spend("a", 1_000n);
  assert.equal(budget.status().failureWei, "2750");
  // Gas was so dear for a moment that one failure is more than there is: nobody new gets in, but not for good.
  budget.spend("a", 10n * DAY_WEI);
  assert.equal(budget.room("b"), false);
  later(3 * HOUR);
  assert.equal(budget.status().failureWei, "1000");
  assert.equal(budget.room("b"), true);
});

test("our own services add nothing, and a shop can't save up without end", () => {
  const { budget, drain } = setup([], { earns: (o) => o !== "internal" });
  for (let i = 0; i < 100; i++) budget.earn("internal");
  assert.equal(drain("internal"), 28);
  for (let i = 0; i < 20_000; i++) budget.earn("big");
  assert.equal(drain("big"), 2_000 + 25);
});

test("a buyer who paid before and lets payments fail takes nothing meant for new buyers", () => {
  const { budget, drain } = setup();
  for (let i = 0; i < 10; i++) budget.earn("a"); // two failures' worth
  for (let i = 0; i < 1_000; i++) budget.spend("a", COST, true);
  assert.deepEqual([[0, 1], [1, 1], [1, 2], [1, 3], [5, 6], [5, 7]].map(([paid, reverted]) => paidBefore({ paid: paid!, reverted: reverted! })), [false, true, true, false, true, false]);
  assert.deepEqual(budget.status("a"), { failureWei: "1000", pot: 50, seeds: 47, own: 3 });
  assert.equal(drain("a"), 28);
});

test("a restart neither fills the budget again nor takes a shop's earnings", () => {
  const { budget, drain } = setup([
    { owner: "failing", paid: 0, lostWei: 28n * COST, latelyWei: 28n * COST },
    { owner: "good", paid: 100, lostWei: 5n * COST, latelyWei: 0n },
    { owner: "long ago", paid: 0, lostWei: 500n * COST, latelyWei: COST },
  ]);
  assert.equal(budget.room("failing"), false);
  assert.equal(budget.status().pot, 50 - 25 - 1);
  assert.equal(drain("good"), 20 + 3 - 5 + 24);
});

test("whatever is tried in whatever order: in any 24 hours at most two days' allowance and what was earned is lost", () => {
  let seed = 7;
  const random = (n: number) => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) % n;
  for (let round = 0; round < 60; round++) {
    const { budget, later } = setup();
    let t = 0;
    let earned = 0n;
    const lost: { at: number; wei: bigint }[] = [];
    const open: { p: Place; owner: string }[] = [];
    const shops = 1 + random(60);
    const quiet = 1 + random(400);
    const late: Place[] = [];
    for (let i = 0; i < 3_000; i++) {
      if (random(3) === 0) late.shift()?.back();
      const owner = String(random(shops));
      const what = random(10);
      if (what === 0) (budget.earn(owner), (earned += 200n));
      else if (what < 6) {
        const p = open.length < 15 ? budget.take(owner) : null;
        if (p) open.push({ p, owner });
      } else if (what < 9 && open.length) {
        const { p, owner } = open.splice(random(open.length), 1)[0]!;
        // As the facilitator does it: told by the receipt first, the place given back a little later.
        if (random(4)) (budget.spend(owner, COST), late.push(p), lost.push({ at: t, wei: COST }));
        else p.back();
      } else {
        const ms = random(quiet * 1_000);
        (later(ms), (t += ms));
      }
    }
    for (let from = 0, to = 0, sum = 0n; to < lost.length; to++) {
      sum += lost[to]!.wei;
      while (lost[to]!.at - lost[from]!.at >= 24 * HOUR) sum -= lost[from++]!.wei;
      assert.ok(sum <= 2n * DAY_WEI + earned, `round ${round}: ${sum}`);
    }
  }
});

test("asking whether there is room, for however many shops, uses up nobody's seed", () => {
  const b = new LossBudget({ perDayWei: 400n, failureWei: 1n, earnWei: 1n, now: () => 0 });
  const before = b.status();
  for (let i = 0; i < 1_000; i++) assert.equal(b.room(`s${i}`), true), b.left(`s${i}`);
  assert.deepEqual(b.status(), before);
  assert.equal(b.status("new").own, 3);
  b.take("new")!.back();
  assert.equal(b.status().seeds, before.seeds - 3);
});
