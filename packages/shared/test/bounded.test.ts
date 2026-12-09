// capMap: a hard cap on maps keyed by outside input.

import { test } from "node:test";
import assert from "node:assert/strict";
import { capMap } from "../src/bounded.ts";

test("capMap drops the oldest entries down to the cap; a smaller map is left alone", () => {
  const m = new Map<string, number>([["a", 1], ["b", 2], ["c", 3], ["d", 4]]);
  capMap(m, 10);
  assert.equal(m.size, 4);
  capMap(m, 2);
  assert.deepEqual([...m.keys()], ["c", "d"]);
});

test("capMap keeps the keys `keep` protects (global counters) and drops the oldest others", () => {
  const m = new Map<string, number>([["grant:*", 1], ["grant:0xa", 2], ["grant:0xb", 3], ["grant:0xc", 4]]);
  capMap(m, 2, (k) => !k.includes("0x"));
  assert.deepEqual([...m.keys()], ["grant:*", "grant:0xc"]);
});
