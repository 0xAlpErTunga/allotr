// SQLite store for the usage record: the record, outflows and cursor survive reopening.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openUsageStore, planRates } from "../src/usage-store.ts";

test("the usage record survives reopening; scanned outflows add up; fees are kept once per transaction", () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-usage-"));
  try {
    const path = join(dir, "sub", "budget.db");
    const a = "0x00000000000000000000000000000000000000aA";
    const seller = "0x00000000000000000000000000000000000000Bb";
    const owner = "0x00000000000000000000000000000000000000Cc";
    const s1 = openUsageStore(path);
    assert.equal(s1.get(a), undefined);
    assert.equal(s1.cursor(), undefined);
    s1.set(a, { since: 10n, feesPaid: 4n, fees: { "0xaa": 2n }, owners: [owner], out: {} });
    s1.applyScan(20n, [{ agent: a, to: seller, value: 10n ** 30n }, { agent: a, to: seller, value: 5n }], [
      { agent: a, tx: "0xAA", fee: 2n }, // the same fee the relay recorded: one row
      { agent: a, tx: "0xbb", fee: 3n },
      { agent: seller, tx: "0xcc", fee: 9n }, // not a tracked agent: ignored
    ]);
    s1.close();
    const s2 = openUsageStore(path);
    assert.equal(s2.cursor(), 20n);
    assert.deepEqual(s2.get("0x00000000000000000000000000000000000000AA"), {
      since: 10n, feesPaid: 4n, fees: { "0xaa": 2n, "0xbb": 3n }, owners: [owner], out: { [seller.toLowerCase()]: 10n ** 30n + 5n },
    });
    assert.equal(s2.get(seller), undefined);
    assert.deepEqual(s2.agents().map((x) => x.since), [10n]);
    s2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("spending at another rate is kept per rate and survives reopening", () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-usage-"));
  try {
    const path = join(dir, "budget.db");
    const a = "0x00000000000000000000000000000000000000aA";
    const seller = "0x00000000000000000000000000000000000000Bb";
    const s1 = openUsageStore(path);
    s1.set(a, { since: 1n, feesPaid: 0n, fees: {}, owners: [], out: {} });
    s1.applyScan(5n, [
      { agent: a, to: seller, value: 7n },
      { agent: a, to: seller, value: 3n, bps: 10 },
      { agent: a, to: seller, value: 4n, bps: 10 },
    ]);
    s1.close();
    const s2 = openUsageStore(path);
    const r = s2.get(a)!;
    assert.deepEqual(r.out, { [seller.toLowerCase()]: 7n });
    assert.deepEqual(r.outRated, { "10": { [seller.toLowerCase()]: 7n } });
    s2.set(a, r); // writing the record back doesn't double it
    assert.deepEqual(s2.get(a)!.outRated, { "10": { [seller.toLowerCase()]: 7n } });
    s2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("plan rates: Pro until a time, replaced as a whole, an older push is ignored, kept across a restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-usage-"));
  try {
    const path = join(dir, "budget.db");
    const a = "0x00000000000000000000000000000000000000aA";
    const b = "0x00000000000000000000000000000000000000Bb";
    let now = 1_000;
    const s1 = openUsageStore(path);
    const p1 = planRates({ store: s1, proBps: 10, now: () => now });
    assert.equal(p1.rateOf(a), undefined);
    assert.equal(p1.replace([{ agent: a, until: 2_000 }, { agent: b, until: 1_500 }], 100), true);
    assert.equal(p1.rateOf(a.toUpperCase().replace("0X", "0x") as `0x${string}`), 10);
    assert.equal(p1.count(), 2);
    now = 1_600; // b's Pro time is over
    assert.equal(p1.rateOf(b), undefined);
    assert.equal(p1.replace([], 50), false); // older than the last applied push
    assert.equal(p1.rateOf(a), 10);
    s1.close();
    const s2 = openUsageStore(path);
    const p2 = planRates({ store: s2, proBps: 10, now: () => now });
    assert.equal(p2.rateOf(a), 10); // survived the restart
    assert.equal(p2.replace([], 200), true); // a removes itself (canceled + expired)
    assert.equal(p2.rateOf(a), undefined);
    s2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the refund cycle and surcharges survive reopening (older databases get the columns)", () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-usage-"));
  try {
    const path = join(dir, "budget.db");
    const a = "0x00000000000000000000000000000000000000aA";
    const s1 = openUsageStore(path);
    s1.set(a, { since: 1n, feesPaid: 0n, fees: { "0xaa": 10n }, owners: [], out: {}, surcharges: { "0xaa": 7n }, cycleOpen: true, cycleBase: 3n });
    s1.close();
    const s2 = openUsageStore(path);
    assert.deepEqual(s2.get(a), { since: 1n, feesPaid: 0n, fees: { "0xaa": 10n }, owners: [], out: {}, surcharges: { "0xaa": 7n }, cycleOpen: true, cycleBase: 3n });
    s2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
