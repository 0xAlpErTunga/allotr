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
