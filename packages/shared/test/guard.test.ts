// The stop switch: a small file every service reads by itself (guard.ts).

import { test } from "node:test";
import assert from "node:assert/strict";
import { chownSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GUARD_AREAS, changeGuard, guardReader, isGuardArea, readGuard } from "../src/guard.ts";

const file = () => join(mkdtempSync(join(tmpdir(), "guard-")), "guard.json");
const stop = { at: 1, by: "engine", why: "x" };

test("no file and no path mean nothing is stopped; a stop is seen by a reader that was there before", () => {
  const path = file();
  assert.deepEqual(readGuard(path).stops, {});
  assert.equal(guardReader(undefined).stopped("purchases"), undefined);
  const r = guardReader(path, { everyMs: 0 });
  r.assertOpen("purchases");
  changeGuard(path, () => ({ stops: { purchases: stop } }));
  assert.deepEqual(r.stopped("purchases"), stop);
  assert.equal(r.stopped("funding"), undefined);
  assert.throws(() => r.assertOpen("purchases"), (e: { code?: string; status?: number }) => e.code === "paused" && e.status === 503);
  changeGuard(path, () => ({ stops: {} }));
  r.assertOpen("purchases");
});

test("the file is only for us to read, and nothing half-written stays beside it", () => {
  const path = file();
  changeGuard(path, () => ({ stops: { selling: stop } }));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(path, "..")), ["guard.json"]);
});

test("a file that breaks changes nothing: what was stopped stays stopped, what was open stays open, and it is said once", () => {
  const path = file(), said: string[] = [];
  const r = guardReader(path, { everyMs: 0, log: (l) => said.push(l) });
  changeGuard(path, () => ({ stops: { payments: stop } }));
  assert.ok(r.stopped("payments"));
  for (const broken of ["{ half", "null", "[]", '{"stops":7}']) {
    writeFileSync(path, broken);
    assert.ok(r.stopped("payments"), broken);
    assert.equal(r.stopped("selling"), undefined);
  }
  assert.equal(said.length, 1);
  assert.match(said[0]!, /!!! URGENT/);
  // and the next stop writes a whole one again
  changeGuard(path, ({ stops }) => ({ stops: { ...stops, selling: stop } }));
  assert.ok(r.stopped("selling"));
});

test("the file is looked at at most once per interval", () => {
  const path = file(), clock = { t: 0 };
  const r = guardReader(path, { everyMs: 1_000, now: () => clock.t });
  assert.equal(r.stopped("accounts"), undefined);
  changeGuard(path, () => ({ stops: { accounts: stop } }));
  clock.t = 999;
  assert.equal(r.stopped("accounts"), undefined);
  clock.t = 1_000;
  assert.ok(r.stopped("accounts"));
});

test("areas nobody knows are dropped", () => {
  const path = file();
  writeFileSync(path, JSON.stringify({ stops: { everything: stop, funding: { at: "x" } } }));
  assert.deepEqual(readGuard(path).stops, { funding: { at: 0, by: "?", why: "" } });
  assert.equal(isGuardArea("everything"), false);
  assert.ok(GUARD_AREAS.every(isGuardArea));
  assert.ok(!readFileSync(path, "utf8").includes("undefined"));
});

test("a file that can't be read right after a start: everything counts as stopped, and only what is named is opened", () => {
  const path = file(), said: string[] = [];
  writeFileSync(path, "{ half");
  const r = guardReader(path, { everyMs: 0, log: (l) => said.push(l) });
  assert.ok(GUARD_AREAS.every((a) => r.stopped(a)));
  assert.match(said[0]!, /counts as stopped/);
  changeGuard(path, ({ stops }) => ({ stops: Object.fromEntries(Object.entries(stops).filter(([a]) => a !== "selling")) }));
  assert.equal(r.stopped("selling"), undefined);
  assert.ok(r.stopped("purchases"));
});

test("written by root, the file belongs to whoever has the directory: a service that isn't root has to read it", { skip: process.getuid?.() !== 0 && "needs root" }, () => {
  const path = file();
  chownSync(join(path, ".."), 1000, 1000);
  changeGuard(path, () => ({ stops: { selling: stop } }));
  assert.deepEqual([statSync(path).uid, statSync(path).gid], [1000, 1000]);
});

test("a stop can hold in this process alone, and the file has the last word again afterwards", () => {
  const path = file(), r = guardReader(path, { everyMs: 60_000 });
  assert.equal(r.stopped("purchases"), undefined);
  r.force({ stops: { purchases: stop } });
  assert.ok(r.stopped("purchases"));
  changeGuard(path, () => ({ stops: { funding: stop } }));
  r.force(undefined);
  assert.equal(r.stopped("purchases"), undefined);
  assert.ok(r.stopped("funding")); // looked at now, not a minute later
});
