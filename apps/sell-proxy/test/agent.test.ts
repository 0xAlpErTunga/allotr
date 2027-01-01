// Buyers who don't pay in the end, buyers who hang up, and our own agents buying from a shop: what the seller's API is asked to do for it,
// what is charged, and what the user and the agent are told.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { parseUnits } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { BASE_SEPOLIA_USDC } from "@allotrxyz/client";
import { FacilitatorHttpError } from "@allotrxyz/server";
import { HEADERS, decodeHeader, type PaymentRequired } from "@allotrxyz/shared";
import { ApprovalQueue } from "../../mcp/src/approvals.ts";
import { AllocationBook } from "../../mcp/src/book.ts";
import { sellProxy } from "../../mcp/src/facilitator-proxy.ts";
import { createTools, type ToolDeps } from "../../mcp/src/tools.ts";
import { forwarded } from "../src/app.ts";
import { CALLER_HEADER, NOT_CHARGED_HEADER, callerNote } from "../src/caller.ts";
import type { Listing } from "../src/listing.ts";
import { ProxyStore } from "../src/store.ts";
import { CALLER_KEY, SECRET, SHOP, fixture, world, type World } from "./helpers.ts";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ASK = {
  method: "POST", path: "/ask", upstreamPath: "/v1/chat", price: "0.02", description: "Answers a question",
  params: [
    { name: "question", description: "", required: true, example: "How far is the moon?" },
    { name: "stop", description: "", required: false, example: '["x"]', type: "list" },
    { name: "model", description: "", required: true, fixed: true, example: "small-1" },
  ],
};
const listing = (route: object = ASK) => ({ routes: [route] }) as unknown as Partial<Listing>;
const run = (name: string, o: Parameters<typeof world>[0], fn: (w: World) => Promise<void>) =>
  test(name, async () => {
    const w = await world({ listing: listing(), upstream: async () => json({ answer: 42 }), ...o });
    try {
      await fn(w);
    } finally {
      await w.close();
    }
  });
const sales = (w: World) => w.store.month("seller", w.clock.t).calls;
const paying = async (w: World, body = '{"question":"x"}') => ({
  method: "POST", body, headers: { "content-type": "application/json", [HEADERS.paymentSignature]: await w.sign("/ask", { validBefore: String(w.clock.t + 86_400) }, undefined, { method: "POST" }) },
});

// ── Hanging up ─────────────────────────────────────────────────────────

test("a buyer who has hung up before the payment is asked for pays nothing, also after a wait for the facilitator", async () => {
  let hang!: (whole: boolean) => void, busy = true;
  const w = await world({
    listing: listing(), upstream: async () => json({ answer: 42 }),
    facilitator: (real) => ({ ...real, verify: (r) => real.verify(r), settle: async (r) => { if (busy) throw new FacilitatorHttpError("/settle", 429, "rate limited", 25); return real.settle(r); } }),
    settleRetry: { maxMs: 0, sleep: async () => { busy = false; hang(false); await wait(5); } },
  });
  try {
    const init = await paying(w);
    const res = await w.get("/ask", { ...init, done: new Promise<boolean>((r) => (hang = r)) });
    assert.equal(res.status, 503);
    assert.equal(w.hits.length, 1);
    assert.ok(w.untouched());
    assert.deepEqual(w.problems, []); // nothing the seller could do about it
    assert.equal((await w.get("/ask", init)).status, 200); // the payment is still good
    assert.equal(sales(w), 1);
  } finally {
    await w.close();
  }
});

run("the connection breaks while a paid answer is on its way: the same payment brings it once more, and is charged once", {}, async (w) => {
  const init = await paying(w);
  const broken = async (body = init.body) => {
    let hang!: (whole: boolean) => void;
    const r = await w.get("/ask", { ...init, body, done: new Promise<boolean>((ok) => (hang = ok)) });
    hang(false);
    await wait(5);
    return r.status;
  };
  assert.equal(await broken(), 200);
  assert.equal((await w.get("/ask", { ...init, body: '{"question":"another"}' })).status, 402);
  assert.equal((await w.get("/ask", init)).status, 200);
  assert.equal((await w.get("/ask", init)).status, 402); // delivered: that was it
  assert.equal(w.writer.sent.length, 1);
  assert.equal(sales(w), 1);
  assert.deepEqual(w.logs.filter((l) => l.startsWith("!!!")), []); // every buyer can hang up: no alarm
});

run("…but not again and again: the seller's API works for each of them", {}, async (w) => {
  const init = await paying(w);
  let n = 0;
  for (; n < 20; n++) {
    let hang!: (whole: boolean) => void;
    const r = await w.get("/ask", { ...init, done: new Promise<boolean>((ok) => (hang = ok)) });
    hang(false);
    await wait(2);
    if (r.status !== 200) break;
  }
  assert.equal(n, 2);
  assert.equal(w.writer.sent.length, 1);
});

test("over real connections, through the panel service: whoever leaves while the seller's API works isn't charged", async () => {
  let asked!: () => void, answer!: () => void;
  const working = new Promise<void>((r) => (asked = r)), ready = new Promise<void>((r) => (answer = r));
  const w = await world({ listing: listing(), upstream: async () => (asked(), await ready, json({ answer: 42 })) });
  const listen = async (fn: (q: IncomingMessage, r: ServerResponse) => void) => {
    const s = createServer(fn).listen(0, "127.0.0.1");
    await new Promise((r) => s.once("listening", r));
    return { s, url: `http://127.0.0.1:${(s.address() as AddressInfo).port}` };
  };
  const open: Server[] = [];
  try {
    const inner = await listen((q, r) => {
      const done = new Promise<boolean>((ok) => r.once("close", () => ok(r.writableFinished))); // as in main.ts
      void getRequestListener((req) => w.app.fetch(new Request(forwarded(req).url.replace("http:", "https:"), forwarded(req) as RequestInit), "203.0.113.9", done))(q, r);
    });
    const forward = sellProxy({ domain: "sell.example", target: inner.url, ours: {}, clientIp: () => "203.0.113.9" });
    const outer = await listen((q, r) => void getRequestListener((req) => {
      const headers = new Headers(req.headers);
      headers.set("host", "weather.sell.example");
      return forward(new Request(req.url, { method: req.method, headers, body: req.body, duplex: "half", signal: req.signal } as RequestInit))!;
    })(q, r));
    open.push(inner.s, outer.s);
    const init = await paying(w), leave = new AbortController();
    const call = fetch(`${outer.url}/ask`, { ...init, signal: leave.signal }).catch(() => "gone");
    await working;
    leave.abort();
    assert.equal(await call, "gone");
    await wait(50);
    answer();
    await wait(50);
    assert.equal(w.hits.length, 1);
    assert.ok(w.untouched());
    const res = await fetch(`${outer.url}/ask`, init);
    assert.deepEqual([res.status, await res.json()], [200, { answer: 42 }]);
    assert.equal(sales(w), 1);
  } finally {
    for (const s of open) (s.closeAllConnections(), s.close());
    await w.close();
  }
});

test("a payment that may still bring its answer stays on the list: minutes for an ordinary one, a week for one through Circle; told about once", () => {
  const dir = mkdtempSync(join(tmpdir(), "owed-")), path = join(dir, "s.db");
  try {
    // A database from before `until`
    const old = new DatabaseSync(path);
    old.exec("CREATE TABLE owed (payment TEXT PRIMARY KEY, api TEXT NOT NULL, asked TEXT NOT NULL, at INTEGER NOT NULL, sold INTEGER NOT NULL DEFAULT 0, tx TEXT, reported INTEGER NOT NULL DEFAULT 0); INSERT INTO owed (payment, api, asked, at) VALUES ('old', 'a/x', 'h', 1000)");
    old.close();
    const s = new ProxyStore(path), week = 7 * 86_400;
    s.owe({ payment: "chain", api: "a/x", asked: "h", at: 1000, until: 1180 });
    s.owe({ payment: "circle", api: "a/x", asked: "h", at: 1000, until: 1000 + week });
    assert.deepEqual(s.overdue(900, 1500), []);
    assert.deepEqual(s.overdue(1100, 1700).map((o) => o.payment).sort(), ["chain", "circle", "old"]);
    assert.deepEqual([s.owed("old"), s.owed("chain"), s.owed("circle")?.reported], [undefined, undefined, true]);
    assert.deepEqual(s.overdue(1100, 1700), []);
    assert.deepEqual(s.overdue(1000 + week, 1001 + week), []);
    assert.equal(s.owed("circle"), undefined);
    s.close();
  } finally {
    rmSync(dir, { recursive: true });
  }
});

// ── Work nobody pays for ───────────────────────────────────────────────

for (const [what, answer] of [["an error", () => json({}, 500)], ["something that isn't JSON", () => new Response("a,b", { headers: { "content-type": "text/csv" } })], ["a redirect", () => Response.redirect("https://x.example/", 302)]] as const)
  run(`one wallet can't have the seller's API work for free all day when it brings ${what}`, { upstream: async () => answer() }, async (w) => {
    const init = await paying(w); // one signature is enough for all of them
    for (let i = 0; i < 60; i++) {
      w.clock.t += 7;
      w.feed.now = { ...w.feed.now, version: `v${i}` };
      await w.config.refresh();
      await w.get("/ask", init);
    }
    assert.equal(w.hits.length, 30);
    assert.ok(w.untouched());
  });

run("many new wallets that never pay use up one allowance together; whoever bought before is served, and one who buys makes room", { limits: { asksPerIp: 10_000, freeToNew: 20 } }, async (w) => {
  const regular = fixture(), q = { question: "x" };
  const from = (n: number) => ({ ip: `198.51.100.${n}` }), valid = () => ({ validBefore: String(w.clock.t + 300) });
  assert.equal((await w.post("/ask", q, { who: regular })).status, 200);
  const works = w.seller.fetch;
  w.seller.fetch = async () => json({}, 500);
  const before = w.hits.length;
  let status = 0;
  for (let i = 0; i < 40; i++) status = (await w.post("/ask", q, { who: fixture(), ...from(i) })).status;
  assert.equal(status, 429);
  const given = w.hits.length - before;
  assert.ok(given >= 20 && given <= 31, String(given)); // the earlier sale made room for ten more
  assert.equal(w.problems.at(-1), "unpaid_calls");
  assert.equal(w.problems.filter((p) => p === "unpaid_calls").length, 1);
  w.seller.fetch = works;
  const turned = await w.post("/ask", q, { who: fixture(), ...from(200) });
  assert.equal(turned.status, 429);
  assert.equal(turned.headers.get(NOT_CHARGED_HEADER), "1");
  assert.equal((await w.post("/ask", q, { who: regular })).status, 200);
  w.clock.t += Number(turned.headers.get("retry-after")) + 1;
  assert.equal((await w.post("/ask", q, { who: fixture(), auth: valid(), ...from(201) })).status, 200);
  for (let i = 0; i < 5; i++) assert.equal((await w.post("/ask", q, { who: fixture(), auth: valid(), ...from(202 + i) })).status, 200);
});

run("one address can't use up that allowance alone, whatever wallets it has", { upstream: async () => json({}, 500), limits: { asksPerIp: 10_000 } }, async (w) => {
  for (let i = 0; i < 50; i++) await w.post("/ask", { question: "x" }, { who: fixture(), ip: "198.51.100.7" });
  assert.equal(w.hits.length, 30);
  w.seller.fetch = async () => json({ answer: 42 });
  assert.equal((await w.post("/ask", { question: "x" }, { who: fixture(), ip: "198.51.100.8" })).status, 200);
  // …nor the seller's allowance at the facilitator: the door stays shut for a minute
  for (let i = 0; i < 20; i++) await w.post("/ask", { question: "x" }, { who: fixture(), ip: "198.51.100.7" });
  const asked = w.asked.length;
  for (let i = 0; i < 20; i++) assert.equal((await w.post("/ask", { question: "x" }, { who: fixture(), ip: "198.51.100.7" })).status, 429);
  assert.equal(w.asked.length, asked);
});

run("strangers can't use up what our own accounts' agents may have", { limits: { asksPerIp: 10_000, freeToNew: 5 }, upstream: async () => json({}, 500) }, async (w) => {
  let last = 0;
  for (let i = 0; i < 8; i++) last = (await w.post("/ask", { question: "x" }, { who: fixture(), ip: `198.51.100.${i}` })).status;
  assert.equal(last, 429);
  w.seller.fetch = async () => json({ answer: 42 });
  const init = await paying(w);
  const note = { [CALLER_HEADER]: callerNote(CALLER_KEY, { account: "acc", host: new URL(SHOP).hostname, now: w.clock.t }) };
  assert.equal((await w.get("/ask", init)).status, 429);
  assert.equal((await w.get("/ask", { ...init, headers: { ...init.headers, ...note } })).status, 200);
});

test("a listing that shows the seller's own key isn't sold, and the seller is told why", async () => {
  const w = await world({ listing: listing({ ...ASK, description: `Use it with ${SECRET}` }) });
  try {
    const res = await w.get("/");
    assert.equal(res.status, 503);
    assert.equal((await res.text()).includes(SECRET), false);
    assert.deepEqual(w.problems, ["key_in_listing"]);
  } finally {
    await w.close();
  }
});

// ── Our own agents ─────────────────────────────────────────────────────

async function agent(w: World, budget: string) {
  const approvals = new ApprovalQueue({ now: () => w.clock.t });
  const entry = { domain: "weather.sell.example", serviceName: "Weather", description: "For tests", payTo: [w.listing.payTo], status: "verified" as const, verifiedAt: 1 };
  const other = { ...entry, domain: "api.other.example" };
  const tools = createTools({
    book: new AllocationBook({ maxTaskBudget: parseUnits("10", 6), now: () => w.clock.t }), approvals, apiBase: "http://localhost:4021",
    signer: privateKeyToAccount(generatePrivateKey()), policy: { assets: [BASE_SEPOLIA_USDC] }, now: () => w.clock.t, fetch: (async () => json({ endpoints: [] })) as typeof fetch,
    externalFetch: async (u: string | URL, i?: RequestInit) => w.app.fetch(new Request(String(u), i), "203.0.113.9"),
    isAuthorizationUsed: (a: `0x${string}`, p: `0x${string}`, n: `0x${string}`) => w.chain.authorizationState(a, p, n),
    sellerHeaders: (url: URL): Record<string, string> => (url.hostname === entry.domain ? { [CALLER_HEADER]: callerNote(CALLER_KEY, { account: "acc", host: url.hostname, now: w.clock.t }) } : {}),
    directory: { search: async () => [entry, other], lookup: async (d: string) => (d === entry.domain ? entry : undefined), flags: async () => [] },
  } as unknown as ToolDeps);
  await tools.start_task({ title: "t", budget_usdc: budget });
  await tools.allocate_budget({ agent: "r1", amount_usdc: budget });
  const ask = async (body?: string) => (await tools.paid_fetch({ agent: "r1", url: `${SHOP}/ask`, method: "POST", ...(body !== undefined ? { body } : {}) })).text;
  return { tools, approvals, ask };
}

run("an agent without the inputs hears what they are before it signs anything; a catalog still gets the price", {}, async (w) => {
  const { tools, ask } = await agent(w, "1");
  for (const body of [undefined, "{}", '{"q":"x"}']) {
    const text = await ask(body);
    assert.match(text, /HTTP 400 · free/);
    assert.match(text, /this endpoint takes \\"question\\" \(text, required\), \\"stop\\" \(list, optional\)/);
    assert.equal(text.includes("model"), false); // a fixed value is the seller's own business
  }
  assert.match((await tools.check_budget({})).text, /1 USDC/);
  const offer = await w.get("/ask", { method: "POST" });
  assert.equal(decodeHeader<PaymentRequired>(offer.headers.get(HEADERS.paymentRequired)!).accepts[0]!.amount, "20000");
  const list = (await tools.list_services({})).text;
  assert.match(list, /https:\/\/weather\.sell\.example \*  /);
  assert.match(list, /https:\/\/api\.other\.example  /);
  assert.match(list, /\* paid_fetch this address itself first \(free\)/);
  assert.match((await tools.paid_fetch({ agent: "r1", url: SHOP })).text, /HTTP 200 · free[^]*"question"/);
});

run("five different questions to one address aren't the same purchase; the same one five times is", {}, async (w) => {
  const { ask, tools } = await agent(w, "1");
  for (let i = 0; i < 5; i++) assert.equal((await ask(`{"question":"${i}"}`)).includes("was bought"), false);
  assert.match((await tools.check_budget({})).text, /5 payments, 5 different URLs, most \/ask \(1×\)/);
  let last = "";
  for (let i = 0; i < 4; i++) last = await ask('{"question":"0"}');
  assert.match(last, /the same URL was bought 5 times/);
});

run("an approval is for what the user has read: another body needs its own", {}, async (w) => {
  const { ask, approvals } = await agent(w, "0.05");
  assert.match(await ask('{"question":"harmless"}'), /APPROVAL REQUIRED \(#1\)/);
  assert.equal(approvals.pending()[0]!.body, '{"question":"harmless"}');
  approvals.decide(1, true);
  const other = await ask('{"question":"something else"}');
  assert.match(other, /APPROVAL REQUIRED \(#2\)/);
  assert.equal(other.includes("another address"), false);
  assert.equal(w.hits.length, 0);
  assert.match(await ask('{"question":"harmless"}'), /HTTP 200 · paid 0\.02 USDC/);
  assert.match(await ask(`{"question":"${"ş".repeat(900)}"}`), /APPROVAL REQUIRED \(#3\)/);
  assert.match(approvals.get(3)!.body!, /^\{"question":"ş{487} …$/);
});
