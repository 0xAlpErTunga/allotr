// The panel's day, week and month views: payments per slice of time and per service, on both stores; the borders of the slices.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryHistoryStore, type HistoryStore } from "../src/store.ts";
import { openSqliteStores } from "../src/sqlite.ts";
import { readEdges } from "../src/server.ts";

const DAY = 86_400;
const D0 = 1_797_811_200 - (1_797_811_200 % DAY); // a midnight

function fill(h: HistoryStore) {
  const pay = (at: number, amount: bigint, url: string, agent?: string) => h.add({ kind: "payment", at, amount, url, taskId: 1, ...(agent ? { agent } : {}) });
  pay(D0 - 1, 5n, "https://old.example/x", "a"); // before the first slice
  pay(D0, 10n, "https://a.example/one?q=1", "a");
  pay(D0 + DAY - 1, 20n, "https://a.example/two", "a");
  pay(D0 + DAY, 40n, "https://a.example/two", "b"); // the border belongs to the later day
  pay(D0 + DAY + 60, 30n, "https://b.example/", "b");
  pay(D0 + DAY + 61, 1n, "not a url");
  h.add({ kind: "topup", at: D0 + 5, amount: 999n }); // money moved to the agent wallet isn't spending
  pay(D0 + 2 * DAY, 7n, "https://a.example/one", "a"); // after the last slice
}

test("spending per slice and per service: the same on both stores; borders, unknown sites and other kinds", () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-spending-"));
  const db = openSqliteStores(join(dir, "x.db"), "me");
  try {
    for (const h of [new MemoryHistoryStore(), db.history]) {
      fill(h);
      const r = h.spending({ edges: [D0, D0 + DAY, D0 + 2 * DAY] });
      assert.deepEqual(r.slices, [{ paid: 30n, count: 2 }, { paid: 71n, count: 3 }]);
      assert.deepEqual(r.by, [
        { host: "a.example", agent: "b", paid: 40n, count: 1, last: D0 + DAY },
        { host: "a.example", agent: "a", paid: 30n, count: 2, last: D0 + DAY - 1 },
        { host: "b.example", agent: "b", paid: 30n, count: 1, last: D0 + DAY + 60 },
        { host: "", paid: 1n, count: 1, last: D0 + DAY + 61 },
      ]);
      // One day picked: the slices stay, the services are that day's
      const day = h.spending({ edges: [D0, D0 + DAY, D0 + 2 * DAY], from: D0, until: D0 + DAY });
      assert.deepEqual(day.slices, r.slices);
      assert.deepEqual(day.by.map((x) => [x.host, x.paid]), [["a.example", 30n]]);
      // Uneven slices (a period before the one shown counts as one slice)
      assert.deepEqual(h.spending({ edges: [D0 - DAY, D0 + DAY, D0 + 3 * DAY] }).slices.map((x) => x.paid), [35n, 78n]);
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("slice borders: whole quarter hours, rising, 2 to 100 of them, at most 100 days", () => {
  assert.deepEqual(readEdges(`${D0},${D0 + 900}`), [D0, D0 + 900]);
  assert.deepEqual(readEdges(`${D0 + 20_700},${D0 + DAY + 20_700}`)?.length, 2); // Nepal, 5 h 45 min
  for (const bad of [undefined, "", "0", `${D0}`, `${D0},${D0}`, `${D0 + 900},${D0}`, `${D0},${D0 + 60}`, `${D0},x`, `${D0},${D0 + 101 * DAY}`,
    Array.from({ length: 101 }, (_, i) => D0 + i * 900).join(",")])
    assert.equal(readEdges(bad), null, String(bad));
});
