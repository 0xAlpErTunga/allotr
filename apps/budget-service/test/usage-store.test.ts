// SQLite store for the usage record: the record, outflows and cursor survive reopening.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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

test("an empty scan round only moves the cursor in memory (written at most every 5 min, and on close); a round with outflows writes it", () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-usage-"));
  try {
    const path = join(dir, "budget.db");
    const a = "0x00000000000000000000000000000000000000aA";
    const s = openUsageStore(path);
    s.applyScan(100n, []); // the first cursor is written
    s.applyScan(200n, []); // held
    assert.equal(s.cursor(), 200n);
    const peek = openUsageStore(path); // what a restart after a crash would see
    assert.equal(peek.cursor(), 100n);
    peek.close();
    s.set(a, { since: 1n, feesPaid: 0n, fees: {}, owners: [], out: {} });
    s.applyScan(300n, [{ agent: a, to: "0x00000000000000000000000000000000000000Bb", value: 5n }]);
    const peek2 = openUsageStore(path);
    assert.equal(peek2.cursor(), 300n);
    peek2.close();
    s.applyScan(400n, []);
    s.close(); // flushes the held cursor
    const re = openUsageStore(path);
    assert.equal(re.cursor(), 400n);
    assert.equal(re.get(a)!.out["0x00000000000000000000000000000000000000bb"], 5n);
    re.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the relay's own grants survive reopening; grants from before the list count as its own; an older file opens", () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-usage-"));
  try {
    const path = join(dir, "budget.db");
    const owner = "0x00000000000000000000000000000000000000Cc";
    const s1 = openUsageStore(path);
    assert.equal(s1.ownGrants.started(), false);
    assert.equal(s1.ownGrants.failures(99n), 0); // the count isn't known yet: nobody is treated as a stranger
    s1.ownGrants.madeBefore(6n);
    s1.ownGrants.add(12n, owner);
    s1.ownGrants.failed(12n);
    s1.ownGrants.failed(3n);
    s1.close();
    const s2 = openUsageStore(path);
    assert.equal(s2.ownGrants.started(), true);
    assert.deepEqual([3n, 6n, 7n, 12n].map((id) => s2.ownGrants.failures(id)), [1, 0, undefined, 1]);
    assert.deepEqual([s2.ownGrants.knows("0x00000000000000000000000000000000000000cC"), s2.ownGrants.knows("0x00000000000000000000000000000000000000dd")], [true, false]);
    s2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the top-ups of a cycle survive reopening, and an older database gets the column in place", () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-usage-"));
  try {
    const path = join(dir, "budget.db");
    const a = "0x00000000000000000000000000000000000000aA";
    const s1 = openUsageStore(path);
    s1.set(a, { since: 1n, feesPaid: 0n, fees: {}, owners: [], out: {}, cycleOpen: true, cycleTopUps: { "7": 2, "9": 1 } });
    s1.close();
    const s2 = openUsageStore(path);
    assert.deepEqual(s2.get(a)!.cycleTopUps, { "7": 2, "9": 1 });
    s2.close();
    const raw = new DatabaseSync(path);
    raw.exec("ALTER TABLE usage_agents DROP COLUMN cycle_topups");
    raw.close();
    const s3 = openUsageStore(path);
    assert.equal(s3.get(a)!.cycleOpen, true);
    assert.equal(s3.get(a)!.cycleTopUps, undefined);
    s3.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
