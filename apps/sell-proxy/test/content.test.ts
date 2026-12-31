// What is an answer to pay for, and what isn't.

import { test } from "node:test";
import assert from "node:assert/strict";
import { hasContent, onlyAnError } from "../src/content.ts";

const kind = (v: unknown) => (!hasContent(v) ? "empty" : onlyAnError(v) ? "error" : "answer");

test("empty: nothing at any depth", () => {
  for (const v of [null, "", "  ", {}, [], [[], {}], { a: null, b: { c: [] } }, [null, ""]]) assert.equal(kind(v), "empty", JSON.stringify(v));
});

test("only an error: it says so, and there is nothing next to it", () => {
  for (const v of [
    { error: "x" }, { errors: ["x"] }, { Error: { message: "x", code: 7 } }, { success: false, message: "quota" }, { ok: false }, { status: "error", code: 7 }, { status: "fail" },
    { error: { message: "x" }, timestamp: "2026-01-01" }, { errors: [{ message: "x" }], data: null },
  ]) assert.equal(kind(v), "error", JSON.stringify(v));
});

test("in doubt it is an answer", () => {
  for (const v of [
    0, false, "no", [0], { found: false }, { results: [], count: 0 }, { status: "ok" }, { status: "failed", time: 5 }, { status: 404 }, { error: null, temp: 1 }, { error: false, rows: [1] }, { error: 0 },
    { success: true, message: "hi" }, { success: false, data: { left: 3 } }, { message: "hello" }, { value: 20.1, error: 0.5 }, [{ error: "x" }],
  ]) assert.equal(kind(v), "answer", JSON.stringify(v));
});

test("a deeply nested or very wide answer is no trouble", () => {
  let deep: unknown = [];
  for (let i = 0; i < 400_000; i++) deep = [deep];
  assert.equal(kind(deep), "empty");
  assert.equal(kind(Array(300_000).fill(null)), "empty");
  assert.equal(kind({ error: deep }), "empty");
});
