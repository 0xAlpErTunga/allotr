import assert from "node:assert/strict";
import { test } from "node:test";
import { Turns } from "../src/turns.ts";

test("what a shop got fades, and new and known buyers count apart", () => {
  let now = 0;
  const t = new Turns(() => now);
  assert.equal(t.had("a", true), 0);
  for (let i = 0; i < 10; i++) t.got("a", true);
  t.got("b", true);
  assert.ok(t.had("a", true) > t.had("b", true));
  assert.equal(t.had("a", false), 0);
  now = 10 * 60_000;
  assert.ok(t.had("a", true) < 0.1);
  t.got("b", true);
  assert.ok(t.had("a", true) < t.had("b", true));
});

test("a payment without a shop isn't counted, and a clock that goes back changes nothing", () => {
  let now = 1_000_000;
  const t = new Turns(() => now);
  t.got(undefined, true);
  assert.equal(t.had(undefined, true), 0);
  t.got("a", true);
  now = 0;
  assert.equal(t.had("a", true), 1);
});
