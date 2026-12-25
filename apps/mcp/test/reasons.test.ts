// The panel translates the English sentences our services write by recognizing their wording (packages/shared/src/reasons.ts).
// Here the real producers write them: changing the wording without its pattern would bring English back into the panel.

import { test } from "node:test";
import assert from "node:assert/strict";
import { ERR, parseReason, type ReasonCode } from "@allotrxyz/shared";
import { SafeFetchError, createSafeFetch, safeUrlProblem } from "@allotrxyz/shared/net";
import { spendControllerAbi } from "@allotrxyz/spend-controller";
import { webhookUrlProblem } from "@allotrxyz/facilitator-app/billing";
import { infoProblem } from "../../facilitator/src/discovery/index.ts";
import { AnomalyMonitor } from "../src/anomaly.ts";
import { readFileSync } from "node:fs";

const code = (text: string | null | undefined): ReasonCode | string | null => {
  const p = text ? parseReason(text) : null;
  return p ? ("code" in p ? p.code : `api:${p.error}`) : null;
};

test("reasons: every alert of the anomaly monitor is known", () => {
  const m = new AnomalyMonitor({ now: () => 1000, burst: { count: 1, windowSec: 60 }, repeat: { count: 1, windowSec: 600 }, duplicate: { count: 2, windowSec: 600 }, share: { count: 1, windowSec: 600 }, unpaid: { count: 1, windowSec: 600 } });
  const u = "https://shop.example/a?b=1";
  m.content("a", u, "h");
  const got = {
    burst: m.attempt("a"), repeat: m.paid("a", u), duplicate: m.content("a", `${u}2`, "h"), share: m.shareRejected("a"), unpaid: m.unpaid("a", u), seller: m.seller("a", u, 1),
    budget: m.milestone("a", 60_000n, 100_000n, "3 payments, 2 different URLs, most https://shop.example/a (2×)"), plain: m.milestone("b", 60_000n, 100_000n),
  };
  assert.deepEqual(Object.fromEntries(Object.entries(got).map(([k, a]) => [k, code(a?.message)])), {
    burst: "alert_burst", repeat: "alert_repeat", duplicate: "alert_duplicate", share: "alert_over_share", unpaid: "alert_unpaid", seller: "alert_seller",
    budget: "alert_share_detail", plain: "alert_share",
  });
});

test("reasons: every custom error of the contract is known", () => {
  const names = spendControllerAbi.filter((x) => x.type === "error").map((x) => x.name);
  const ours = names.filter((n) => !/^(SafeERC20|InvalidShortString|StringTooLong|ReentrancyGuard|SafeCast)/.test(n));
  assert.ok(ours.length >= 13);
  for (const n of ours) assert.ok(code(n), n);
});

test("reasons: every x402 error code the facilitator stores for a refused settlement is known", () => {
  // Not stored as refusals: the payment may still go through
  const open: string[] = [ERR.settlementPending, ERR.settlementInProgress];
  for (const c of Object.values(ERR)) if (!open.includes(c)) assert.ok(code(c)?.startsWith("settle_"), c);
});

test("reasons: address and connection problems are known", async () => {
  for (const u of ["x", "http://a.example/", "https://u:p@a.example/", "https://a.example/#x", "https://localhost/", `https://a.example/${"x".repeat(600)}`])
    assert.ok(code(webhookUrlProblem(u)), `${u}: ${webhookUrlProblem(u)}`);
  for (const u of ["x", "http://a.example/", "https://u:p@a.example/", "https://127.0.0.1/"]) assert.ok(code(safeUrlProblem(u)), u);
  const e = await createSafeFetch({ timeoutMs: 2000 })("https://localhost/").catch((x: Error) => x);
  assert.ok(e instanceof SafeFetchError && code(e.message), String(e));
});

// The sentences built inside larger functions: their wording is read from the source, variables filled with a sample.
const literals = (file: string, pick: RegExp) =>
  [...readFileSync(new URL(file, import.meta.url), "utf8").matchAll(pick)].map((m) => m[1]!.replace(/\$\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g, "12").replace(/\\(.)/g, "$1"));

test("reasons: why a payment waits for approval is known", () => {
  const src = readFileSync(new URL("../src/tools.ts", import.meta.url), "utf8");
  const has = (part: string) => assert.ok(src.includes(part), `tools.ts no longer writes: ${part}`);
  has("`${key} paused due to unusual behavior (${paused.message})`");
  has("exceeds ${thresholdPct}% of task #${taskId}'s budget (");
  has("`would exceed ${sharePct}% of ${key}'s share (user setting; ${summary(taskId, agent)}). ` +");
  has("`If approved, it may spend the rest of its share in this task without approval`");
  has("payments, ${st.byUrl.size} different URLs, most ${top} (${n}×)`");
  has('"no payments yet"');
  has("(user setting: paying a suspended/flagged seller needs approval)`");
  const known: [string, string][] = [
    ["a single payment (0.05 USDC) exceeds 25% of task #3's budget (0.02 USDC)", "ask_threshold"],
    ["would exceed 50% of #3/a's share (user setting; no payments yet). If approved, it may spend the rest of its share in this task without approval", "ask_share"],
    ["#3/a paused due to unusual behavior (3 payments trying to exceed the share were rejected within 10 min)", "ask_paused"],
    ["bad.example is suspended in the verified seller directory (user setting: paying a suspended/flagged seller needs approval)", "ask_suspended"],
  ];
  for (const [text, want] of known) assert.equal(code(text), want);
  const returned = literals("../src/tools.ts", /return `(verified seller mode[^`]*)`/g);
  assert.equal(returned.length, 2);
  for (const t of returned) assert.ok(code(t), t);
});

test("reasons: why an endpoint isn't in the catalog is known", () => {
  const all = literals("../../facilitator/src/discovery/index.ts", /problem(?::| =) (?:`|"|')((?:[^`"'\\]|(?<=\w)'(?=\w)|\$ref[^']*)*)(?:`|"|')/g);
  // resourceKey() answers the seller's server, not the panel; the $ref rule is run below
  const elsewhere = /^\$ref must|resource URL|https resources|public host name|the payment has no/;
  const shown = all.filter((t) => t && !elsewhere.test(t));
  assert.ok(shown.length >= 15, `${shown.length}`);
  for (const t of shown) assert.ok(code(t.replace("12 isn't supported", "$dynamicRef isn't supported")), t);
  // The schema checks, by running them
  const info = { input: { type: "http" } };
  const problems = [infoProblem(1, 2), infoProblem(info, { $ref: "https://a.example/s" }), infoProblem(info, { type: "nope" }), infoProblem(info, { type: "array" })];
  assert.deepEqual(problems.map(code), ["list_no_info", "list_schema_rules", "list_schema", "list_info"]);
});

test("reasons: webhook delivery and directory problems are known", () => {
  const hooks = literals("../../facilitator/src/billing/webhooks.ts", /error: (?:`|")([^`"]+)(?:`|")/g);
  assert.ok(hooks.length >= 6);
  for (const t of hooks) assert.ok(code(t), t);
  const dir = literals("../src/directory.ts", /problem = "([^"]+)"/g);
  assert.equal(dir.length, 2);
  for (const t of dir) assert.ok(code(`verification: ${t}`) === "dir_check" && code(t), t);
});
