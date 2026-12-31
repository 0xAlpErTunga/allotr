// "Report a problem": only an own, real payment, once; one account counts once per site; the summary email from three accounts on;
// what stands next to the claim comes from our own records; nothing happens to the seller; admins only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { ApiError, apiErrorBody, type ApiErrorCode, type ApiErrorParams } from "@allotrxyz/shared";
import { openMcpDatabase } from "../src/sqlite.ts";
import { mountBuyerReports, REPORTABLE_SECONDS } from "../src/buyer-reports.ts";

const NOW = 1_800_000_000;

function setup(o: { answers?: string } = {}) {
  const clock = { now: NOW };
  const db = openMcpDatabase(":memory:", { now: () => clock.now });
  const mails: { subject: string; text: string }[] = [], tried: string[] = [];
  const reports = db.buyerReports({
    notify: (subject, text) => mails.push({ subject, text }),
    noCode: (h) => h.endsWith(".sell.example"), tryOut: async (url) => (tried.push(url), o.answers ?? "ok"),
  });
  let n = 0;
  /** A payment in the account's history; returns its number. */
  const pay = (account: string, url: string, amount = 5000n, at = clock.now - 60) => {
    const h = db.storesFor(account).history;
    h.add({ kind: "payment", at, amount, url, payTo: "0xabc", tx: `0x${++n}` });
    return { id: h.list({ limit: 1 })[0]!.id!, tx: `0x${n}`, h };
  };
  const report = async (account: string, id: unknown, reason: unknown = "wrong", text: unknown = "") => { const r = reports.add(account, id, reason, text); await r.done; return r.host; };
  return { db, clock, mails, tried, reports, pay, report };
}
const code = (c: ApiErrorCode) => (e: unknown) => e instanceof ApiError && e.code === c;

test("only an own payment, not too old, once; the seller and the amount come from the history", async () => {
  const w = setup();
  const p = w.pay("a", "https://Bad.example:8443/v1/rate?pair=eur", 7000n);
  await assert.rejects(w.report("b", p.id), code("report_unknown_payment")); // somebody else's
  await assert.rejects(w.report("a", 99), code("report_unknown_payment"));
  for (const [id, reason, text] of [["1", "wrong", ""], [p.id, "scam", ""], [p.id, "other", "x".repeat(501)]]) await assert.rejects(w.report("a", id, reason, text), code("bad_request"));
  const old = w.pay("a", "https://bad.example/", 1n, NOW - REPORTABLE_SECONDS - 1);
  await assert.rejects(w.report("a", old.id), code("report_unknown_payment"));
  w.db.storesFor("a").history.add({ kind: "topup", at: NOW, amount: 1n });
  await assert.rejects(w.report("a", w.db.storesFor("a").history.list({ limit: 1 })[0]!.id), code("report_unknown_payment"));

  assert.equal(await w.report("a", p.id, "wrong", " rate is\u0000 from\u202e 2019 "), "bad.example");
  await assert.rejects(w.report("a", p.id), code("report_twice"));
  assert.deepEqual(w.reports.mine("a"), [p.id]);
  assert.deepEqual(w.reports.mine("b"), []);
  const r = w.reports.list()[0]!.reports[0]!;
  assert.deepEqual([r.amount, r.url, r.text, r.payTo], ["7000", "https://Bad.example:8443/v1/rate?pair=eur", "rate is from 2019", "0xabc"]);
});

test("one account counts once; three accounts bring one email, the next only after an admin has looked", async () => {
  const w = setup();
  for (let i = 0; i < 4; i++) await w.report("a", w.pay("a", "https://bad.example/x").id);
  await w.report("b", w.pay("b", "https://bad.example/x").id, "empty");
  assert.equal(w.reports.list()[0]!.accounts, 2);
  assert.equal(w.mails.length, 0);
  await w.report("c", w.pay("c", "https://bad.example/x").id);
  assert.equal(w.mails.length, 1);
  assert.match(w.mails[0]!.subject, /3 buyers reported bad\.example/);
  assert.match(w.mails[0]!.text, /empty answer: 1, wrong data: 2/);
  await w.report("d", w.pay("d", "https://bad.example/x").id);
  assert.equal(w.mails.length, 1);

  w.clock.now += 100;
  w.reports.reviewed("bad.example", "admin");
  assert.equal(w.reports.list()[0]!.open, false);
  assert.throws(() => w.reports.reviewed("good.example", "admin"), code("not_found"));
  w.clock.now += 100;
  for (const a of ["a", "b"]) await w.report(a, w.pay(a, "https://bad.example/x").id);
  assert.deepEqual([w.reports.list()[0]!.open, w.reports.list()[0]!.accounts, w.mails.length], [true, 2, 1]);
  await w.report("c", w.pay("c", "https://bad.example/x").id);
  assert.equal(w.mails.length, 2);
});

test("illegal content is told at once: once a day per site, five a day in all, and we don't call it", async () => {
  const w = setup();
  await w.report("a", w.pay("a", "https://s1.sell.example/x").id, "illegal");
  await w.report("b", w.pay("b", "https://s1.sell.example/x").id, "illegal");
  assert.deepEqual(w.mails.map((m) => m.subject), ["Allotr: illegal content reported at s1.sell.example"]);
  assert.equal(w.tried.length, 0);
  for (let i = 2; i < 9; i++) await w.report("a", w.pay("a", `https://s${i}.example/x`).id, "illegal");
  assert.equal(w.mails.length, 5);
  w.clock.now += 86_401;
  await w.report("c", w.pay("c", "https://s1.sell.example/x").id, "illegal");
  assert.equal(w.mails.length, 6);
});

test("an API sold without code is called by us, once a day; the email says how it went", async () => {
  const w = setup({ answers: "empty" });
  for (const a of ["a", "b", "c"]) await w.report(a, w.pay(a, "https://weather.sell.example/v1?city=izmir").id, "empty");
  assert.deepEqual(w.tried, ["https://weather.sell.example/v1?city=izmir"]);
  const s = w.reports.list()[0]!;
  assert.deepEqual([s.noCode, s.tried], [true, { at: NOW, result: "empty" }]);
  assert.match(w.mails[0]!.text, /called the API ourselves with its example: it couldn't be delivered \(empty\)/);
  assert.match(w.mails[0]!.text, /Sellers tab/);
});

test("next to a claim: what the account paid there and elsewhere, and how many answers we saw arrive with nothing", async () => {
  const w = setup();
  const p = w.pay("a", "https://bad.example/x", 5000n);
  p.h.oddAnswer(p.tx, "empty");
  w.pay("a", "https://bad.example/y", 1000n);
  w.pay("a", "https://notbad.example/y", 9000n);
  w.pay("b", "https://bad.example/x");
  assert.equal(p.h.list({ limit: 10 }).find((r) => r.id === p.id)!.answer, "empty"); // shown beside the payment in the panel
  await w.report("a", p.id, "empty");
  const s = w.reports.list()[0]!;
  assert.deepEqual([s.payments, s.buyers, s.odd, s.oddBuyers], [3, 2, 1, 1]);
  assert.deepEqual([s.reports[0]!.answer, s.reports[0]!.paidHere, s.reports[0]!.paidElsewhere], ["empty", "6000", "9000"]);
});

test("at most 20 reports a day; a deleted account takes its reports along; a year later they are gone", async () => {
  const w = setup();
  const id = w.db.accounts.create({ id: "x", email: "x@example.com" }).id;
  for (let i = 0; i < 20; i++) await w.report(id, w.pay(id, "https://bad.example/x").id);
  await assert.rejects(w.report(id, w.pay(id, "https://bad.example/x").id), code("rate_limited"));
  await w.report("b", w.pay("b", "https://bad.example/x").id);
  w.db.deleteAccount(id);
  assert.deepEqual(w.reports.list()[0]!.reports.map((r) => r.account), ["b"]);
  w.clock.now += 366 * 86_400;
  w.reports.prune();
  assert.deepEqual(w.reports.list(), []);
});

test("HTTP: a session reports, only an admin reads and closes; everyone else gets a plain 404", async () => {
  const w = setup();
  const p = w.pay("a", "https://bad.example/x");
  const app = new Hono();
  mountBuyerReports(app, {
    session: (c, mutating) => { const account = c.req.header("x-account"); if (!account || (mutating && !c.req.header("x-csrf-token"))) throw new ApiError("sign_in_required", {}, 401); return { account }; },
    body: async (c) => (await c.req.json()) as Record<string, unknown>,
    fail: (c, e) => (e instanceof ApiError ? c.json(apiErrorBody(e), e.status as 400) : c.json({ error: "x" }, 500)),
    error: (co: ApiErrorCode, params?: ApiErrorParams, status?: number) => new ApiError(co, params, status), now: () => w.clock.now, isAdmin: (a) => a === "boss",
  }, w.reports);
  const req = async (account: string | undefined, path: string, body?: unknown) => {
    const r = await app.request(path, { method: body ? "POST" : "GET", headers: { ...(account ? { "x-account": account } : {}), "x-csrf-token": "1", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: (await r.json()) as any };
  };
  assert.equal((await req(undefined, "/api/purchases/report", { id: p.id, reason: "wrong" })).status, 401);
  assert.deepEqual((await req("a", "/api/purchases/report", { id: p.id, reason: "wrong" })).body, { ok: true, reported: [p.id] });
  assert.equal((await req("a", "/api/purchases/report", { id: p.id, reason: "wrong" })).body.code, "report_twice");
  assert.deepEqual((await req("b", "/api/purchases/reports")).body, { reported: [] });
  assert.equal((await req("a", "/api/admin/buyer-reports")).status, 404);
  assert.equal((await req("a", "/api/admin/buyer-reports/reviewed", { host: "bad.example" })).status, 404);
  assert.equal((await req("boss", "/api/admin/buyer-reports")).body.sites[0].host, "bad.example");
  assert.equal((await req("boss", "/api/admin/buyer-reports/reviewed", { host: "bad.example" })).body.sites[0].open, false);
  for (let i = 0; i < 40; i++) await req("a", "/api/purchases/report", { id: 1, reason: "nope" });
  assert.equal((await req("a", "/api/purchases/report", { id: 1, reason: "nope" })).status, 429);
});
