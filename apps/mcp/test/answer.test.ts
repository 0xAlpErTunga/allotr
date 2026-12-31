import test from "node:test";
import assert from "node:assert/strict";
import { oddAnswer } from "../src/answer.ts";

test("a paid answer without content or with only an error is pointed out; anything else isn't", () => {
  const j = "application/json";
  for (const [want, status, type, body] of [
    ["empty", 200, j, "{}"], ["empty", 200, j, "[]"], ["empty", 200, j, "null"], ["empty", 200, null, "  "], ["empty", 500, j, ""],
    ["error_only", 200, "text/plain", '{"error":"no such city"}'], ["error_only", 500, "text/html", "<h1>oops</h1>"],
  ] as const) assert.equal(oddAnswer(status, type, body), want, body);
  for (const [type, body] of [[j, '{"temp":0}'], [j, "false"], [j, '{"error":null,"price":3}'], ["text/plain", "hello"], [j, '{"cut'], ["image/png", "\u0089PNG"], [j, '{"count":0,"results":[]}']] as const)
    assert.equal(oddAnswer(200, type, body), undefined, body);
});
