// SQLite store for the usage record: the record, outflows and cursor survive reopening.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openUsageStore } from "../src/usage-store.ts";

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
