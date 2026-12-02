// Rate limiter: sliding window, keys with only expired hits are dropped.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRateLimiter } from "../src/rate-limit.ts";

test("rate limiter: limit per key within the window; expired keys are pruned", () => {
  let t = 1_000;
  const r = createRateLimiter(() => t, { window: 3600, sweepEvery: 600 });
  assert.equal(r.limited("a", 2), false);
  assert.equal(r.limited("a", 2), false);
  assert.equal(r.limited("a", 2), true);
  assert.equal(r.over("b", 1), false); // over() doesn't count
  r.hit("b");
  assert.equal(r.over("b", 1), true);
  for (let i = 0; i < 100; i++) r.hit(`junk:${i}`);
  assert.equal(r.size(), 102);
  t += 3601; // all hits expired; the next access sweeps every key
  assert.equal(r.over("a", 2), false);
  assert.equal(r.size(), 0);
});
