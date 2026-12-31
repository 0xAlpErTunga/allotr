import { test } from "node:test";
import assert from "node:assert/strict";
import { alertText, createAlertLog, tapConsoleAlerts } from "../src/alerts.ts";

test("only lines that start with the marker are alerts", () => {
  assert.equal(alertText("!!! sweep failed"), "sweep failed");
  assert.equal(alertText("  [Allotr] !!! charge #4: outcome unknown"), "charge #4: outcome unknown");
  assert.equal(alertText("[facilitator/collect] !!! c1 receipt never arrived"), "c1 receipt never arrived");
  assert.equal(alertText("GET /search?q=!!! 404"), null); // outside text that merely contains the marker
  assert.equal(alertText("reconciliation done"), null);
  assert.equal(alertText("!!!"), null);
});

test("the log keeps the newest lines, numbered, shortened and without RPC URLs", () => {
  let t = 1000;
  const log = createAlertLog({ keep: 2, maxChars: 40, now: () => t++ });
  assert.equal(log.record("nothing special"), false);
  assert.equal(log.record("!!! one"), true);
  log.record("!!! two\n  URL: https://rpc.example/v2/secret-key\nmore");
  log.record(`!!! ${"x".repeat(100)}`);
  const s = log.status();
  assert.equal(s.seq, 3);
  assert.deepEqual(s.recent.map((e) => e.seq), [2, 3]);
  assert.equal(s.recent[0]!.line, "two more");
  assert.equal(s.recent[0]!.at, 1001);
  assert.equal(s.recent[1]!.line.length, 40);
});

test("tapping the console records alerts and still prints everything", () => {
  const printed: unknown[][] = [];
  const target = { log: (...a: unknown[]) => void printed.push(a), warn: (...a: unknown[]) => void printed.push(a), error: (...a: unknown[]) => void printed.push(a) };
  const log = createAlertLog();
  const undo = tapConsoleAlerts(log, target);
  target.log("  [budget] !!! top-up: outcome unknown");
  target.error("[facilitator] unexpected error:", new Error("x"));
  target.warn({ not: "a string" });
  assert.equal(printed.length, 3);
  assert.deepEqual(log.status().recent.map((e) => e.line), ["top-up: outcome unknown"]);
  undo();
  target.log("!!! after undo");
  assert.equal(log.status().seq, 1);
});

test("a service that the start script ended because it hung says so to the admins when it's back", () => {
  const target = { log: () => {}, warn: () => {}, error: () => {} };
  process.env.STACK_NOTE = "relay ran but no longer answered; it was ended and started again";
  try {
    const log = createAlertLog();
    tapConsoleAlerts(log, target)();
    assert.deepEqual(log.status().recent.map((e) => e.line), [process.env.STACK_NOTE]);
  } finally {
    delete process.env.STACK_NOTE;
  }
});
