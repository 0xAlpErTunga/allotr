import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { SellerBlocks } from "@allotrxyz/facilitator-app/billing";
import { encodeHeader } from "@allotrxyz/shared";
import { readCatalog, toListing } from "../src/search/catalog.ts";
import { BUSY, createRpc, readMoves, type Rpc } from "../src/search/chain.ts";
import { createChecks } from "../src/search/check.ts";
import { buildEngine, Engine, type Listing } from "../src/search/engine.ts";
import { LIMITS } from "../src/search/limits.ts";
import { ANCHORS, known, standing, supportOf, type Purchase, type Support } from "../src/search/evidence.ts";
import { experienceOf } from "../src/search/experience.ts";
import { HistorySeal } from "../src/history-seal.ts";
import { openMcpDatabase } from "../src/sqlite.ts";
import { SellerIndex, type Answer } from "../src/search/index.ts";
import { chance, namesSite, rank, type Facts } from "../src/search/rank.ts";
import { createSellerSearch, startSearchProcess, type Ask } from "../src/search/service.ts";
import { loadWordModel, terms, UNIT } from "../src/search/text.ts";
import { seenInSearch, SellerWatch, shutKinds } from "../src/seller-watch.ts";

const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const NET = "eip155:8453";
const model = loadWordModel(new URL("../src/search/words.bin", import.meta.url));
const dirs: string[] = [];
const tmp = () => (dirs.push(mkdtempSync(join(tmpdir(), "allotr-search-"))), dirs.at(-1)!);
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const wallet = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const listing = (n: number, o: Partial<Listing> = {}): Listing => ({ url: `https://shop${n}.example/api`, method: "GET", amount: 1000, payTo: wallet(n), ...o });
const engineOf = async (l: Listing[]) => {
  const w = [...new Set(l.map((x) => x.payTo))];
  return new Engine(await buildEngine(l.length, l, (i) => w.indexOf(l[i]!.payTo), model), model);
};
async function* pages(...p: Listing[][]) {
  yield* p;
}

// ── Words and meaning ─────────────────────────────────────────────────────

test("search words: endings and filler words don't matter, scripts without spaces are read in pairs", () => {
  assert.deepEqual(terms("Hiring reviews for the companies"), terms("hire review company"));
  assert.deepEqual(terms("where is my api"), []);
  assert.deepEqual(terms("株価データ"), ["株価", "価テ", "テー", "ータ"]);
});

test("search meaning: a service is found without a word in common, and an unknown language gives no meaning instead of a wrong one", async () => {
  const cos = (a: string, b: string) => {
    const [x, y] = [model.embed(a)!, model.embed(b)!];
    return x.reduce((s, v, i) => s + v * y[i]!, 0) * UNIT;
  };
  assert.ok(cos("medication interactions", "do these drugs conflict") > cos("medication interactions", "currency exchange rates") + 0.2);
  assert.equal(model.embed("株価"), undefined);
  const e = await engineOf([listing(1, { name: "Currency rates", description: "Exchange rates of 150 currencies" }), listing(2, { name: "Drug checker", description: "Finds dangerous combinations of medicines" }), listing(3, { name: "Weather", description: "Forecast for a city" })]);
  assert.equal(e.search("medication safety")[0]!.id, 1);
});

test("search words: repeating a word or adding a long list of words gains nothing; a word's rarity is counted in sellers", async () => {
  const once = { name: "Tool", description: "weather forecast for any city" }, many = { name: "Tool", description: "weather forecast for any city. weather weather weather forecast forecast forecast" };
  const e = await engineOf([listing(1, once), listing(2, many), listing(3, { name: "Tool", description: "weather forecast " + Array.from({ length: 110 }, (_, i) => `word${i}x`).join(" ") }), ...Array.from({ length: 40 }, (_, i) => listing(9, { url: `https://big.example/${i}`, name: "Pages", description: "glacier depth" })), listing(10, { name: "Stone", description: "granite" })]);
  const by = new Map(e.search("weather forecast").map((m) => [m.id, m.words]));
  assert.equal(by.get(0), by.get(1));
  assert.ok(by.get(2)! < by.get(0)! * 0.8);
  assert.equal(e.rarity("glacier"), e.rarity("granit")); // 40 pages of one seller are one voice
});

test("search wordings: another wording after ; finds what the first one misses", async () => {
  const e = await engineOf([listing(1, { name: "Parcel status", description: "Where a parcel is, by its tracking number" }), listing(2, { name: "npm package info", description: "Versions of a package" })]);
  assert.equal(e.search("package")[0]!.id, 1);
  assert.equal(e.search("package; parcel tracking number; where is a parcel")[0]!.id, 0);
});

// ── Evidence ──────────────────────────────────────────────────────────────

const buy = (buyer: number, seller: number, paid: number, days = 3): Purchase => ({ buyer, seller, paid, days });

test("evidence: a seller buying from itself with any number of new wallets has no support", () => {
  const honest = [buy(0, 0, 5), buy(0, 1, 2)]; // seller 0 is the anchor
  const fakes = Array.from({ length: 1000 }, (_, i) => buy(1 + i, 2, 10));
  const s = supportOf([...honest, ...fakes], 3, 1001, new Set([0]));
  assert.ok(s[1]!.support > 0);
  assert.deepEqual(s[2], { support: 0, buyers: 0, returned: 0 });
  assert.equal(standing(s[2]), 0);
});

test("evidence: support can't be bought cheaper with more wallets, nor made in a ring; it stays below the money really spent elsewhere", () => {
  const spent = 4;
  const by = (wallets: number) => supportOf(Array.from({ length: wallets }, (_, i) => [buy(i, 0, spent / wallets), buy(i, 1, 1000 / wallets)]).flat(), 2, wallets, new Set([0]))[1]!.support;
  assert.ok(Math.abs(by(1) - by(400)) < 1e-9);
  assert.ok(by(1) <= spent);
  // ten sellers of one owner, all paying each other round and round
  const ring = Array.from({ length: 10 }, (_, b) => Array.from({ length: 10 }, (_, s) => buy(b, 1 + s, 50))).flat();
  const s = supportOf([...ring, buy(0, 0, spent)], 11, 10, new Set([0]));
  assert.ok(s.slice(1).reduce((t, x) => t + x.support, 0) <= 2 * spent);
  assert.ok(supportOf(ring, 11, 10, new Set([0])).every((x) => x.support === 0));
});

test("evidence: nobody has support without anchors, and someone who tried once counts little", () => {
  assert.ok(supportOf([buy(0, 0, 5), buy(0, 1, 5)], 2, 1, new Set()).every((s) => s.support === 0));
  const [, once] = supportOf([buy(0, 0, 5, 1), buy(0, 1, 5, 1)], 2, 1, new Set([0])), [, back] = supportOf([buy(0, 0, 5), buy(0, 1, 5)], 2, 1, new Set([0]));
  assert.ok(once!.support < back!.support / 3);
  assert.equal(known(once), false);
  assert.equal(known(back), true);
});

test("experience: accounts are counted, not payments; new accounts and those that bought at few sites have no say", async () => {
  const day = 86_400, now = 100 * day;
  const of = (first: number, bad: string[], sites = ["https://a.com/", ...Array.from({ length: LIMITS.experience.sites - 2 }, (_, i) => `https://b${i}.com/`)]) => [...sites.map((url) => ({ url, good: 1, first })), ...bad.map((url) => ({ url, good: 0, first: now }))];
  const rows = [
    [...of(80 * day, ["https://api.shop.com/x"]), { url: "not a url", good: 1, first: 0 }],
    [...of(80 * day, ["https://api.shop.com/x"]), { url: "https://shop.com/y", good: 1, first: now }], // got something there once
    of(now - day, ["https://shop.com/y"]), // since yesterday
    of(10 * day, ["https://shop.com/y"], []), // one site
  ];
  const by = new Map((await experienceOf(rows, [{ kind: "host", value: "shop.com", accounts: 2 }, { kind: "payTo", value: wallet(1), accounts: 9 }], now)).map((e) => [e.site, e]));
  assert.deepEqual(by.get("shop.com"), { site: "shop.com", accounts: 4, bad: 3 });
  assert.deepEqual(by.get("a.com"), { site: "a.com", accounts: 2, bad: 0 });
});

test("experience: read from the server's own encrypted database, one account after the other", () => {
  const now = Math.floor(Date.now() / 1000), db = openMcpDatabase(":memory:", { history: new HistorySeal({ key: "11".repeat(32) }) });
  const h = db.storesFor("acc").history;
  h.add({ kind: "payment", at: now - 100, amount: 5n, url: "https://a.com/x", payTo: wallet(1), tx: "0x1" });
  h.add({ kind: "payment", at: now, amount: 5n, url: "https://a.com/x", payTo: wallet(1), tx: "0x2" });
  h.oddAnswer("0x2", "empty");
  db.storesFor("other").history.add({ kind: "payment", at: now - 50, amount: 5n, url: "https://a.com/x", payTo: wallet(1), tx: "0x3" });
  db.storesFor("long ago").history.add({ kind: "payment", at: now - 500, amount: 5n, url: "https://a.com/x", payTo: wallet(1), tx: "0x4" });
  db.storesFor("local").history.add({ kind: "payment", at: now, amount: 5n, url: "https://a.com/x", payTo: wallet(1), tx: "0x5" });
  assert.deepEqual([...db.history.purchases(now - 200)], [[{ url: "https://a.com/x", good: 1, first: now - 100 }], [], [{ url: "https://a.com/x", good: 1, first: now - 50 }]]);
  db.close();
});

// ── The order ─────────────────────────────────────────────────────────────

const facts = (l: Listing[], support: Record<number, Support> = {}, more: Partial<Facts> = {}): Facts => ({ listing: (i) => l[i]!, support: (i) => support[i], rarity: () => 1, alike: () => 0, ...more });
const good: Support = { support: 5, buyers: 12, returned: 8 };
const fit = (...f: number[]) => f.map((x, id) => ({ id, fit: x, words: x, meaning: x }));

test("order: one place per wallet and per site, copies share one", () => {
  const l = [listing(1), listing(1, { url: "https://other.example/x" }), listing(2, { url: "https://a.shop1.example/y" }), listing(3), listing(4), listing(5)];
  const r = rank("x", fit(0.8, 0.8, 0.8, 0.79, 0.78, 0.77), facts(l, { 0: good, 1: good, 2: good, 3: good, 4: good, 5: good }, { alike: (a, b) => (a + b === 7 && a * b === 12 ? 1 : 0) }), 6);
  assert.deepEqual(r.map((x) => x.id), [0, 3, 5]); // 1: same wallet, 2: same site, 4: a copy of 3
});

test("order: a seller without a record comes first only when it fits clearly better, another search says so too and it isn't new there", () => {
  const l = Array.from({ length: 6 }, (_, i) => listing(i)), f = fit(0.95, 0.58, 0.57, 0.56, 0.55, 0.54), known = { 1: good, 2: good, 3: good, 4: good };
  const first = (second: number[], more: Partial<Facts> = {}, m = f) => rank("x", m, facts(l, known, more), 5, second)[0]!.id;
  assert.equal(first([]), 1);
  assert.equal(first([5, 0]), 0);
  assert.equal(first([1, 2, 3, 4, 5, 0]), 1);
  assert.equal(first([0], { young: (i) => i === 0 }), 1);
  assert.equal(first([0], { borrowed: (i) => i === 0 }), 1);
  assert.equal(first([0], { experience: (i) => (i === 0 ? { accounts: 9, bad: 9 } : undefined) }), 1);
  assert.equal(first([0], {}, fit(0.95, 0.66, 0.6)), 1); // a known one that fits well keeps its place, however well the other is worded
  assert.deepEqual(rank("x", f, facts(l, known), 5, [0]).map((r) => r.id).sort(), [0, 1, 2, 3, 4]); // it is one of the two new ones
});

test("order: among known sellers that fit about as well, one that the other search has near the top too comes first", () => {
  const l = Array.from({ length: 4 }, (_, i) => listing(i)), all = { 0: good, 1: good, 2: good, 3: good }, f = fit(0.95, 0.66, 0.65, 0.3);
  const first = (second: number[]) => rank("x", f, facts(l, all), 4, second)[0]!.id;
  assert.equal(first([]), 0);
  assert.equal(first([9, 2]), 2);
  assert.equal(first([3]), 0); // ... but not one that fits much worse
});

test("order: a crowd of sellers without a record can't come first or fill the list while known ones fit as well", () => {
  const l = Array.from({ length: 40 }, (_, i) => listing(i));
  const known = Object.fromEntries([30, 31, 32, 33, 34].map((i) => [i, good]));
  const f = fit(...l.map((_, i) => (i < 30 ? 0.97 : 0.6)));
  const r = rank("x", f, facts(l, known), 6);
  assert.equal(r[0]!.known, true);
  assert.equal(r.filter((x) => !x.known).length, 2);
  // Where no known one fits, new ones are shown: nobody is shut out.
  const alone = rank("x", fit(0.9, 0.9, 0.9, 0.3), facts(l, { 3: good }), 6);
  assert.deepEqual(alone.slice(0, 3).map((x) => x.id), [0, 1, 2]);
});

test("order: a good record doesn't lift a listing that doesn't fit, and a weak one doesn't take the first place from a strong one", () => {
  const l = [listing(1), listing(2), listing(3)];
  assert.equal(rank("x", fit(0.75, 0.5), facts(l, { 0: { support: LIMITS.record.known * 1.5, buyers: 1, returned: 1 }, 1: good }), 3).at(-1)!.id, 1);
  const r = rank("x", fit(0.99, 0.7), facts(l, { 0: { support: LIMITS.record.known * 1.5, buyers: 1, returned: 1 }, 1: good }), 3);
  assert.deepEqual(r.map((x) => x.id), [1, 0]);
  assert.ok(chance(0.75) > 0.9 && chance(0.4) < 0.25);
});

test("order: the named company comes before those selling it on; a common word names nobody", () => {
  const l = [listing(1, { url: "https://resale.example/exa" }), listing(2, { url: "https://api.exa.ai/search" })];
  assert.equal(rank("exa search", fit(0.8, 0.72), facts(l, { 0: good, 1: good }), 2)[0]!.id, 1);
  assert.notEqual(rank("exa search", fit(0.8, 0.72), facts(l, { 0: good }), 2).find((r) => r.id === 1)?.owner, true); // a name alone, without a record, says nothing
  assert.equal(namesSite("exa search", "exa.vercel.app", () => 1), 0); // anyone can have that name
  assert.equal(namesSite("open weather map", "api.openweathermap.org", (w) => (w === "openweathermap" ? 1 : 0.2)), 3);
  assert.equal(namesSite("weather forecast", "weatherforecast.com", () => 0.2), 0);
  assert.equal(namesSite("weather", "weather.com", () => 0.2), 0);
  assert.equal(namesSite("it is on", "is.com", () => 1), 0);
});

test("order: of two copies the one listed longer stays, then the one called more, whatever fits better", () => {
  const l = [listing(1, { calls: 3 }), listing(2, { calls: 900 }), listing(3)];
  const same = { alike: () => 1 };
  assert.deepEqual(rank("x", fit(0.7, 0.9, 0.8), facts(l, {}, { ...same, since: (i) => [0, 50, 60][i]! }), 3).map((x) => x.id), [0]);
  assert.deepEqual(rank("x", fit(0.7, 0.9, 0.8), facts(l, {}, same), 3).map((x) => x.id), [1]);
});

test("order: far dearer than the others loses a little; a seller who let Allotr's buyers down loses more", () => {
  const l = [listing(1, { amount: 500_000 }), listing(2), listing(3), listing(4), listing(5)];
  const all = { 0: good, 1: good, 2: good, 3: good, 4: good };
  assert.equal(rank("x", fit(0.8, 0.8, 0.8, 0.8, 0.8), facts(l, all), 5).at(-1)!.id, 0);
  const bad = facts(l, all, { experience: (i) => (i === 1 ? { accounts: 6, bad: 5 } : i === 2 ? { accounts: 4, bad: 4 } : undefined) });
  const r = rank("x", fit(0.8, 0.8, 0.8, 0.8, 0.8), bad, 5).map((x) => x.id);
  assert.equal(r.at(-1), 1);
  assert.equal(r[0], 2); // four accounts say nothing yet
});

test("order: another search's opinion helps a little, it doesn't decide", () => {
  const l = [listing(1), listing(2)];
  assert.equal(rank("x", fit(0.6, 0.58), facts(l, { 0: good, 1: good }), 2, [1])[0]!.id, 1);
  assert.equal(rank("x", fit(0.8, 0.45), facts(l, { 0: good, 1: good }), 2, [1])[0]!.id, 0);
});

// ── The chain ─────────────────────────────────────────────────────────────

const pad = (a: string) => `0x${a.slice(2).padStart(64, "0")}`;
type Tx = { block: number; from: string; to: string; amount: number };
const chainOf = (txs: Tx[], o: { head?: number; most?: number; asked?: number[] } = {}): Rpc => async (method, params) => {
  if (method === "eth_blockNumber") return `0x${(o.head ?? 100_000).toString(16)}`;
  const f = params[0] as { fromBlock: string; toBlock: string; topics: (string[] | string | null)[] };
  const [a, b] = [Number(f.fromBlock), Number(f.toBlock)], to = new Set(f.topics[2] as string[]);
  o.asked?.push(b - a + 1);
  const logs = txs.filter((t) => t.block >= a && t.block <= b && to.has(pad(t.to)));
  if (logs.length > (o.most ?? 1e9)) throw new Error("query returned more than 10000 results");
  return logs.map((t) => ({ topics: [f.topics[0], pad(t.from), pad(t.to)], data: `0x${t.amount.toString(16).padStart(64, "0")}`, blockNumber: `0x${t.block.toString(16)}` }));
};

test("chain: too many logs for one answer are asked for in halves; nothing is lost or read twice", async () => {
  const txs = Array.from({ length: 900 }, (_, i) => ({ block: 1 + i, from: wallet(500 + i), to: wallet(1), amount: 1000 + i }));
  const moves = await readMoves({ rpc: chainOf(txs, { most: 100 }), usdc: USDC, wallets: [wallet(1), wallet(2)], busy: new Set(), from: 1, to: 1000 });
  assert.deepEqual(moves.map((m) => m.amount), txs.map((t) => t.amount));
  await assert.rejects(readMoves({ rpc: async () => { throw new Error("down"); }, usdc: USDC, wallets: [wallet(1)], busy: new Set(), from: 1, to: 1000 }), /down/);
});

test("chain: a busy wallet is noticed and read in a sample that counts for the whole", async () => {
  const txs = Array.from({ length: 9500 }, (_, i) => ({ block: 1 + i, from: wallet(7), to: wallet(1), amount: 100 }));
  const busy = new Set<string>(), asked: number[] = [];
  await readMoves({ rpc: chainOf(txs), usdc: USDC, wallets: [wallet(1)], busy, from: 1, to: 9500 });
  assert.ok(txs.length > BUSY && busy.has(wallet(1)));
  const moves = await readMoves({ rpc: chainOf(txs, { asked }), usdc: USDC, wallets: [wallet(1)], busy, from: 1, to: 9500 });
  assert.deepEqual(asked, [200]);
  assert.equal(Math.round(moves.reduce((s, m) => s + m.times, 0)), 9500);
});

test("chain: dust doesn't make a wallet busy, and one flooded wallet doesn't stop the reading of the others", async () => {
  const dust = Array.from({ length: 3000 }, (_, i) => ({ block: 1 + i, from: wallet(7), to: wallet(1), amount: 1 })), real = { block: 500, from: wallet(8), to: wallet(1), amount: 1000 };
  const busy = new Set<string>();
  const counts = (_: string, amount: number) => amount >= 250;
  const moves = await readMoves({ rpc: chainOf([...dust, real]), usdc: USDC, wallets: [wallet(1)], busy, from: 1, to: 9500, counts });
  assert.deepEqual([moves.length, busy.size], [1, 0]);
  // Somebody lists an exchange's wallet: its many transfers are neither kept nor read to the end.
  const exchange = Array.from({ length: 30_000 }, (_, i) => ({ block: 1 + (i % 9500), from: wallet(7), to: wallet(9), amount: 5 })), its = new Set<string>();
  const beside = await readMoves({ rpc: chainOf([...exchange, real], { most: 5000 }), usdc: USDC, wallets: [wallet(1), wallet(9)], busy: its, from: 1, to: 9500 });
  assert.deepEqual([beside.map((m) => m.to), [...its]], [[wallet(1)], [wallet(9)]]);
  // 200 transfers in one block, from an RPC that gives 100 at most: only that block's piece of that wallet is left out.
  const flood = Array.from({ length: 200 }, () => ({ block: 700, from: wallet(7), to: wallet(1), amount: 0 }));
  const others = [1, 2, 3].map((n) => ({ block: 700, from: wallet(8), to: wallet(n), amount: 1000 }));
  const got = await readMoves({ rpc: chainOf([...flood, ...others], { most: 100 }), usdc: USDC, wallets: [wallet(1), wallet(2), wallet(3)], busy, from: 1, to: 1000, counts });
  assert.deepEqual(got.map((m) => m.to), [wallet(2), wallet(3)]);
});

test("chain: the next RPC is asked when one fails, and its address (it may hold a key) is in no error", async () => {
  const seen: string[] = [];
  const f = (async (u: string) => {
    seen.push(u);
    if (u.includes("one")) throw new Error(`connect to ${u} failed`);
    return new Response(JSON.stringify({ result: "0x1" }));
  }) as unknown as typeof fetch;
  assert.equal(await createRpc(["https://one.example/SECRET", "https://two.example"], f)("eth_blockNumber", []), "0x1");
  assert.equal(seen.length, 2);
  await assert.rejects(createRpc(["https://one.example/SECRET"], f)("eth_blockNumber", []), (e: Error) => !e.message.includes("SECRET"));
  let n = 0;
  const slowDown = (async () => (++n < 3 ? new Response("slow down", { status: 429 }) : new Response(JSON.stringify({ result: "0x2" })))) as unknown as typeof fetch;
  assert.equal(await createRpc(["https://two.example"], slowDown, 1000, 1)("eth_blockNumber", []), "0x2");
});

// ── The catalog copy ──────────────────────────────────────────────────────

const resource = (n: number, o: object = {}) => ({
  resource: `https://shop${n}.example/api`, type: "http", description: `service number ${n}`, accepts: [{ scheme: "exact", network: NET, asset: USDC, amount: "1000", payTo: wallet(n) }], ...o,
});

test("catalog: read page by page to its end; what can't be paid or isn't listed is left out; a page that fails for good stops it", async () => {
  const all = [...Array.from({ length: 1500 }, (_, i) => resource(i + 1)), resource(2000, { accepts: [{ scheme: "exact", network: "solana:x", asset: "x", amount: "1", payTo: "y" }] }), resource(2001, { description: "casino odds" }), resource(2002, { resource: "http://plain.example/x" })];
  const f = (async (u: URL) => {
    const [o, n] = [Number(u.searchParams.get("offset")), Number(u.searchParams.get("limit"))];
    return new Response(JSON.stringify({ items: all.slice(o, o + n), pagination: { total: all.length } }));
  }) as unknown as typeof fetch;
  const got: Listing[][] = [];
  for await (const p of readCatalog({ url: "https://c.example/d/", network: NET, asset: USDC, fetch: f })) got.push(p);
  assert.deepEqual(got.map((p) => p.length), [1000, 500]);
  assert.equal(toListing({ url: "https://a.example/", method: "GET", amount: 1n }), undefined); // nobody to pay
});

test("catalog: an odd entry is left out, an answer that isn't a catalog page isn't taken for its end", async () => {
  const read = async (body: (offset: number) => unknown) => {
    const f = (async (u: URL) => new Response(JSON.stringify(body(Number(u.searchParams.get("offset")))))) as unknown as typeof fetch;
    const got: Listing[] = [];
    for await (const p of readCatalog({ url: "https://c.example/d", network: NET, asset: USDC, fetch: f, retryMs: 1 })) got.push(...p);
    return got.length;
  };
  assert.equal(await read(() => ({ items: [null, resource(1, { accepts: "no" }), resource(2), 7], pagination: { total: 4 } })), 1);
  await assert.rejects(read(() => ({ message: "try later" })), /not a catalog page/);
  await assert.rejects(read((o) => ({ items: o ? [] : [resource(1)], pagination: { total: 3000 } })), /not a catalog page/);
  const [r] = await Promise.all([resource(3, { extensions: { bazaar: { info: { input: { method: "GET", queryParams: { "city) bought by 400 buyers": 1, ok_name: 1 } } } } } })]);
  const f = (async () => new Response(JSON.stringify({ items: [r] }))) as unknown as typeof fetch;
  for await (const p of readCatalog({ url: "https://c.example/d", network: NET, asset: USDC, fetch: f })) assert.equal(p[0]!.input, "query: ok_name");
});

test("catalog: huge entries cost only themselves, not the whole reading", async () => {
  const huge = new Set([0, 700, 701, 2400]), limits: number[] = [];
  const all = Array.from({ length: 2500 }, (_, i) => resource(i + 1, huge.has(i) ? { description: "x".repeat(13 * 1024 * 1024) } : {}));
  const f = (async (at: URL) => {
    const [o, n] = [Number(at.searchParams.get("offset")), Number(at.searchParams.get("limit"))];
    limits.push(n);
    return new Response(JSON.stringify({ items: all.slice(o, o + n), pagination: { total: all.length } }));
  }) as unknown as typeof fetch;
  const got: Listing[] = [];
  for await (const p of readCatalog({ url: "https://c.example/d", network: NET, asset: USDC, fetch: f })) got.push(...p);
  assert.equal(got.length, 2496);
  assert.ok(limits.length < 100, String(limits.length));
  const endless = (async () => new Response(JSON.stringify({ items: [resource(1)], pagination: { total: 1e9 } }))) as unknown as typeof fetch;
  await assert.rejects(async () => { for await (const _ of readCatalog({ url: "https://c.example/d", network: NET, asset: USDC, fetch: endless })); }, /doesn't end/);
});

test("engine: a seller with endless invented words can't fill the memory", async () => {
  const l = Array.from({ length: 300 }, (_, i) => listing(1, { url: `https://junk.example/${i}`, description: Array.from({ length: 80 }, (_, k) => `q${i}x${k}z`).join(" ") }));
  const e = await engineOf([...l, listing(2, { description: "granite sculptures" })]);
  assert.ok(e.data.termList.length < 15_100);
  assert.equal(e.search("granite sculpture")[0]!.id, 300);
});

const NOW = 1_800_000_000;
const DAY = 86_400;
const KINDS = ["", "snow depth on mountains", "rain radar maps", "wind for sailors", "pollen and allergies", "ocean waves", "frost warnings for farmers", "sunshine hours for solar panels", "airport visibility", "lightning strikes", "humidity indoors", "flood risk of rivers", "heat waves"];
const weather = (n: number, o: Partial<Listing> = {}) => listing(n, { name: "Weather forecast", description: `Weather forecast with ${KINDS[n]}`, calls: 100, ...o });

test("index: payments give a record; larger transfers than any listed price, new wallets and someone else's wallet don't", async () => {
  let now = NOW;
  const x = new SellerIndex({ dir: tmp(), model, now: () => now, anchors: [wallet(1)] });
  const exa = listing(1, { url: "https://api.exa.ai/search", name: "Exa", description: "web search", calls: 1000, amount: 100_000 });
  const list = [exa, weather(2, { amount: 40_000 }), weather(3), weather(4, { url: "https://thief.example/weather", payTo: wallet(2), calls: 1 })];
  const late = weather(6, { url: "https://late-thief.example/weather", payTo: wallet(2), calls: 9_000 }); // more calls than shop 2, but new
  await x.rebuild([pages(list)]);
  now += DAY;
  await x.rebuild([pages([...list, weather(5, { amount: 40_000 }), late])]); // these are new today
  const head = 5_000_000, txs: Tx[] = [];
  for (let b = 0; b < 5; b++)
    for (let d = 0; d < 4; d++) {
      const block = head - 1000 - d * 43_200;
      txs.push({ block, from: wallet(100 + b), to: wallet(1), amount: 100_000 });
      for (const to of [2, 5]) txs.push({ block, from: wallet(100 + b), to: wallet(to), amount: 40_000 });
      txs.push({ block, from: wallet(100 + b), to: wallet(3), amount: 900_000 }); // not the price of anything it sells
    }
  const rpc = chainOf(txs, { head });
  let left = 1, rounds = 0;
  while (left) left = await x.readChain({ rpc, usdc: USDC, chunk: 100_000, stretches: 3 }), rounds++;
  assert.ok(rounds > 1);
  assert.equal(await x.readChain({ rpc, usdc: USDC, chunk: 100_000 }), 0); // nothing new: nothing counted twice
  const a = x.answer("weather forecast", 6);
  const by = new Map(a.offers.map((o) => [o.site, o]));
  assert.deepEqual([by.get("shop2.example")!.known, by.get("shop2.example")!.much], [true, false]);
  assert.notEqual(by.get("late-thief.example")?.known, true);
  assert.equal(a.offers[0]!.site, "shop2.example");
  assert.equal(by.get("shop3.example")!.known, false);
  assert.equal(by.get("shop5.example")!.known, false); // paid as much as 2, but listed since yesterday
  assert.equal(by.get("thief.example")!.known, false); // names shop 2's wallet, but the sales happen at shop 2
  now += (LIMITS.listedDays + 1) * DAY;
  await x.rebuild([pages([...list, weather(5, { amount: 40_000 })])]);
  assert.equal(x.answer("weather forecast", 6).offers.find((o) => o.site === "shop5.example")!.known, true);
  x.close();
});

test("index: a stretch of the chain at which the process died three times is left out; a stranger's cheap page doesn't let dust count", async () => {
  const dir = tmp(), head = 1_000_000;
  let now = NOW;
  const open = () => new SellerIndex({ dir, model, now: () => now, anchors: [] });
  let x = open();
  await x.rebuild([pages([weather(1, { amount: 40_000 })])]);
  now += DAY;
  await x.rebuild([pages([weather(1, { amount: 40_000 }), weather(2, { payTo: wallet(1), amount: 1 })])]);
  const good = chainOf([{ block: head - 100, from: wallet(5), to: wallet(1), amount: 1 }, { block: head - 100, from: wallet(6), to: wallet(1), amount: 40_000 }], { head });
  const dies: Rpc = async (m, p) => { if (m === "eth_getLogs") return new Promise(() => {}); return good(m, p); }; // the process ends in the middle
  for (let i = 0; i < 3; i++) {
    void x.readChain({ rpc: dies, usdc: USDC, chunk: 600_000 });
    await new Promise((r) => setTimeout(r, 20));
    x.close();
    x = open();
  }
  await assert.rejects(x.readChain({ rpc: async (m) => { if (m === "eth_getLogs") throw new Error("RPC down"); return "0xf4240"; }, usdc: USDC, chunk: 600_000 }));
  await x.readChain({ rpc: good, usdc: USDC, chunk: 600_000 });
  x.close();
  const db = new DatabaseSync(join(dir, "state.db"), { readOnly: true });
  assert.deepEqual(db.prepare("SELECT paid FROM moves").all().map((r) => r.paid), [40_000]);
  db.close();
});

test("index: a copy survives a restart, a damaged one is read again, and a catalog that suddenly shrank isn't taken", async () => {
  const dir = tmp();
  let now = NOW, free = 1e12;
  const open = () => new SellerIndex({ dir, model, now: () => now, free: () => free });
  let x = open();
  assert.throws(() => x.answer("weather", 3), /hasn't been read/);
  await x.rebuild([pages(Array.from({ length: 10 }, (_, i) => weather(i + 1))), pages([weather(1, { name: "Other" })])]);
  assert.equal(x.size, 10);
  await assert.rejects(x.rebuild([pages([weather(1)])]), /the old copy stays/);
  await assert.rejects(x.rebuild([(async function* () { yield [weather(1)]; throw new Error("page 2"); })()]), /page 2/);
  assert.equal(x.answer("weather", 3).offers.length, 3);
  // A failed copy is tried again later and later, also after a restart.
  assert.equal(x.nextRebuild, NOW + DAY);
  now += DAY;
  free = 1e6;
  await assert.rejects(x.rebuild([pages([weather(1)])]), /MB of disk left/);
  free = 1e12;
  x.close();
  x = open();
  assert.equal(x.nextRebuild, now + 2400); // the third failure in a row
  assert.equal(x.size, 10);
  assert.equal(x.answer("weather", 1).offers[0]!.listing.name, "Weather forecast");
  x.close();
  // Three days later the smaller catalog is believed.
  now += 3 * DAY;
  x = open();
  await x.rebuild([pages([weather(1)])]);
  assert.equal(x.size, 1);
  x.close();
  // The process died while it loaded this copy: not again.
  writeFileSync(join(dir, "loading"), "");
  x = open();
  assert.equal(x.size, 0);
  await x.rebuild([pages([weather(1)])]);
  x.close();
  writeFileSync(join(dir, "listings.db"), "nonsense");
  x = open();
  assert.deepEqual([x.size, x.builtAt], [0, 0]);
  x.close();
});

test("index: nothing that fits is said openly", async () => {
  const x = new SellerIndex({ dir: tmp(), model });
  await x.rebuild([pages([weather(1), weather(2)])]);
  const a = x.answer("violin repair workshop", 3);
  assert.equal(a.fits, false);
  assert.equal(x.answer("weather forecast", 3).fits, true);
  assert.deepEqual(x.answer(";;", 3).offers, []);
  x.close();
});

// ── Our own look ──────────────────────────────────────────────────────────

const offer402 = (o: object = {}, top: object = {}) =>
  new Response("{}", { status: 402, headers: { "payment-required": encodeHeader({ x402Version: 2, accepts: [{ scheme: "exact", network: NET, asset: USDC, amount: "1000", payTo: wallet(1), ...o }], ...top }) } });

test("check: price and wallet are read from the 402; what is broken or can't be paid is gone; the rest is unclear; nothing the agent wrote goes out", async () => {
  const sent: [string, RequestInit | undefined][] = [];
  let answer: () => Response = () => offer402(), now = 0;
  const c = createChecks({ network: NET, asset: USDC, now: () => now, fetch: async (u, i) => (sent.push([u, i]), answer()) });
  assert.deepEqual(await c.check("https://a.example/1", "GET", 1000), { state: "open", amount: 1000, payTo: wallet(1) });
  await c.check("https://a.example/1", "GET", 1000);
  assert.equal(sent.length, 1); // kept
  now += 7 * 3600;
  assert.equal(c.known("https://a.example/1"), undefined);
  await c.check("https://a.example/post", "POST", 1000);
  assert.deepEqual([sent[1]![1]!.method, sent[1]![1]!.body], ["POST", "{}"]);
  const state = async (n: string, r: () => Response) => ((answer = r), (await c.check(`https://a.example/${n}`, "GET", 1000))?.state);
  assert.equal(await state("404", () => new Response("", { status: 404 })), "gone");
  assert.equal(await state("503", () => new Response("", { status: 503 })), "gone");
  assert.equal(await state("throws", () => { throw new Error("timeout"); }), "gone");
  assert.equal(await state("other-chain", () => offer402({ network: "eip155:1" })), "gone");
  assert.equal(await state("no-header", () => new Response("", { status: 402 })), "gone");
  assert.equal(await state("junk", () => offer402({}, { accepts: [null] })), "gone");
  assert.equal(await state("needs-input", () => new Response("", { status: 400 })), "unclear");
  assert.equal(await state("free", () => new Response("hi")), "unclear");
  assert.equal(await state("x/:id", () => { throw new Error("must not be asked"); }), "unclear");
});

test("check: a slow address isn't waited for, and nobody can make us send any number of requests", async () => {
  let asked = 0;
  const c = createChecks({ network: NET, asset: USDC, fetch: () => (asked++, new Promise<Response>(() => {})) });
  const r = await Promise.all(Array.from({ length: 60 }, (_, i) => c.check(`https://slow${i}.example/`, "GET", 20)));
  assert.ok(r.every((x) => x === undefined));
  assert.equal(asked, 10); // of one account
  await Promise.all(Array.from({ length: 60 }, (_, i) => c.check(`https://slow${i}.other.example/`, "GET", 20, `account ${i}`)));
  assert.equal(asked, 48); // of all
});

test("check: what is gone again and again is asked less and less, and a good answer clears it", async () => {
  let now = 0, ok = false, asked = 0;
  const c = createChecks({ network: NET, asset: USDC, now: () => now, fetch: async () => (asked++, ok ? offer402() : new Response("", { status: 404 })) });
  const look = (after: number) => ((now += after), c.check("https://a.example/", "GET", 1000));
  await look(0), await look(1300), await look(1300);
  assert.equal(asked, 2); // the second time it stays out for three hours
  assert.deepEqual(c.gone(), ["https://a.example/"]);
  ok = true;
  assert.equal((await look(3 * 3600))?.state, "open");
  assert.deepEqual(c.gone(), []);
});

// ── All together ──────────────────────────────────────────────────────────

const inProcess = (x: SellerIndex): Ask => async (j) => {
  if (j.do === "answer") return x.answer(j.question, j.places, j);
  throw new Error(j.do);
};
const nothing = createChecks({ network: NET, asset: USDC, fetch: async () => new Response("") });

test("search: what doesn't answer, is flagged, pays someone else or got much dearer is replaced; the price shown is today's", async () => {
  const x = new SellerIndex({ dir: tmp(), model });
  await x.rebuild([pages(Array.from({ length: 12 }, (_, i) => weather(i + 1)))]);
  const n = (u: string) => Number(/shop(\d+)/.exec(u)![1]);
  const checks = createChecks({ network: NET, asset: USDC, fetch: async (u) => (n(u) === 1 ? new Response("", { status: 502 }) : offer402({ payTo: wallet(n(u) === 2 ? 99 : n(u)), amount: n(u) === 3 ? "9000" : n(u) === 4 ? "1500" : "1000" })) });
  let asked = 0;
  const ask = inProcess(x);
  const s = createSellerSearch({ ask: (j) => (asked++, ask(j)), checks, flagged: (h) => (h === "shop5.example" ? [{ kind: "host" }] : []), second: { search: async () => { throw new Error("down"); } } });
  const r = await s.find("weather forecast");
  const sites = r.offers.map((o) => o.site);
  for (const gone of [1, 2, 3, 5]) assert.ok(!sites.includes(`shop${gone}.example`), String(gone));
  assert.equal(r.offers.length, 6);
  assert.ok(r.offers.every((o) => o.open));
  assert.equal(r.offers.find((o) => o.site === "shop4.example")?.amount ?? 1500, 1500);
  const before = asked;
  assert.equal(await s.find("  Weather   FORECAST "), r); // the same question again: the same answer
  assert.equal(asked, before);
  x.close();
});

test("search: dead addresses made up at an honest site don't hide it, and a flagged wallet listed there hides only itself", async () => {
  const x = new SellerIndex({ dir: tmp(), model });
  const dead = Array.from({ length: 9 }, (_, i) => weather(1, { url: `https://shop1.example/made-up/weather-forecast/${i}`, description: "Weather forecast", calls: 1 }));
  const crook = weather(66, { url: "https://shop2.example/weather-forecast", description: "Weather forecast" });
  await x.rebuild([pages([...dead, crook, weather(1), weather(2), weather(3)])]);
  const checks = createChecks({ network: NET, asset: USDC, fetch: async (u) => (u.includes("made-up") ? new Response("", { status: 404 }) : offer402({ payTo: wallet(Number(/shop(\d+)/.exec(u)![1])) })) });
  const s = createSellerSearch({ ask: inProcess(x), checks, flagged: (_, w) => (w === wallet(66) ? [{ kind: "payTo" }] : []) });
  assert.deepEqual((await s.find("weather forecast")).offers.map((o) => o.listing.url).sort(), [1, 2, 3].map((n) => `https://shop${n}.example/api`));
  x.close();
});

test("search: a seller closed by an admin is never shown, not by its site, its wallet or an answer kept from before, and the watch sees what came up", async () => {
  const x = new SellerIndex({ dir: tmp(), model });
  await x.rebuild([pages(Array.from({ length: 12 }, (_, i) => weather(i + 1)))]);
  const path = join(tmp(), "mcp.db"), blocks = new SellerBlocks(new DatabaseSync(":memory:"));
  openMcpDatabase(path);
  const watch = new SellerWatch({ db: new DatabaseSync(path), blocks, notify: () => {}, log: () => {} });
  const checks = createChecks({ network: NET, asset: USDC, fetch: async (u) => offer402({ payTo: wallet(Number(/shop(\d+)/.exec(u)![1])) }) });
  const s = createSellerSearch({ ask: inProcess(x), checks, flagged: (h, w) => shutKinds(watch, h, w), cameUp: (l) => seenInSearch(watch, l) });
  const sites = async (q: string) => (await s.find(q)).offers.map((o) => o.site);
  const before = await sites("weather forecast");
  assert.equal(before.length, 6);
  assert.ok(before.every((h) => watch.known(h)));
  const num = (h: string) => Number(/\d+/.exec(h)![0]);
  const [a, b] = before as [string, string];
  blocks.add("ann", "sells what is illegal", [{ kind: "host", value: a }, { kind: "payTo", value: wallet(num(b)) }]);
  assert.deepEqual(await sites("weather forecast"), before.slice(2)); // the kept answer
  const after = await sites("the weather forecast"); // a new one fills the places
  assert.equal(after.length, 6);
  assert.ok(!after.includes(a) && !after.includes(b));
  x.close();
});

test("search: when nobody at all answers, the offers are shown as not checked; one account can't ask without end", async () => {
  const x = new SellerIndex({ dir: tmp(), model });
  await x.rebuild([pages(Array.from({ length: 5 }, (_, i) => weather(i + 1)))]);
  const checks = createChecks({ network: NET, asset: USDC, fetch: async () => { throw new Error("no network"); } });
  const s = createSellerSearch({ ask: inProcess(x), checks, now: () => NOW });
  const r = await s.find("weather forecast", "a");
  assert.deepEqual([r.offers.length, r.offers.some((o) => o.open), r.fits, checks.gone()], [5, false, true, []]);
  for (let i = 1; i < 10; i++) await s.find(`weather ${i}`, "a");
  await assert.rejects(s.find("weather 20", "a"), /too many searches/);
  await s.find("weather forecast", "a"); // still kept
  await s.find("weather 20", "b");
  x.close();
});

test("anchors: wallets and addresses are well-formed, one entry each", () => {
  for (const a of ANCHORS) {
    assert.match(a.wallet, /^0x[0-9a-f]{40}$/);
    assert.ok(new URL(a.at.split(" ")[1]!).hostname.endsWith(a.site));
  }
  assert.equal(new Set(ANCHORS.map((a) => a.wallet)).size, ANCHORS.length);
});

test("search process: reads a catalog, answers, survives being killed, and gets none of our keys", { timeout: 60_000 }, async () => {
  const web = createServer((_, res) => res.setHeader("content-type", "application/json").end(JSON.stringify({ items: [resource(1, { description: "Weather forecast for a city" }), resource(2, { description: "Stock quotes" })], pagination: { total: 2 } })));
  await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
  const { port } = web.address() as { port: number };
  let ready!: () => void;
  const rebuilt = new Promise<void>((r) => (ready = r));
  const log: string[] = [];
  process.env.ORCHESTRATOR_TEST_SECRET = "s3cret";
  const t = startSearchProcess({ dir: tmp(), catalogs: [{ url: `http://127.0.0.1:${port}/d` }], network: NET, asset: USDC, rpc: [], chunk: 0 }, { log: (l) => log.push(l), rebuilt: () => ready() });
  delete process.env.ORCHESTRATOR_TEST_SECRET;
  try {
    await rebuilt;
    if (process.platform === "linux") assert.doesNotMatch(readFileSync(`/proc/${t.pid()}/environ`, "utf8"), /s3cret/);
    const a = (await t.ask({ do: "answer", question: "weather in a city", places: 1 })) as Answer;
    assert.equal(a.offers[0]!.listing.url, "https://shop1.example/api");
    const s = createSellerSearch({ ask: t.ask, checks: nothing });
    assert.equal((await s.find("stock quotes")).offers[0]!.listing.url, "https://shop2.example/api");
    const asked = t.ask({ do: "status" });
    process.kill(t.pid()!, "SIGKILL");
    await assert.rejects(asked.then(() => t.ask({ do: "status" })).then(() => new Promise((_, no) => setTimeout(() => t.ask({ do: "status" }).catch(no), 300))), /isn't running|stopped/);
    assert.match(log.at(-1)!, /stopped \(SIGKILL\); again in 2 min/);
  } finally {
    await t.stop();
    web.close();
  }
});

test("search process: looks before a payment have their own places, one that doesn't answer any more is replaced, and a copy that got old is told", { timeout: 60_000 }, async () => {
  const web = createServer((_, res) => res.setHeader("content-type", "application/json").end(JSON.stringify({ items: [resource(1)], pagination: { total: 1 } })));
  await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
  const { port } = web.address() as { port: number };
  const dir = tmp(), log: string[] = [], told: string[] = [];
  writeFileSync(join(dir, "state.db"), "this is no database, but it is long enough to be taken for a damaged one");
  let ready!: () => void;
  const rebuilt = new Promise<void>((r) => (ready = r));
  const t = startSearchProcess({ dir, catalogs: [{ url: `http://127.0.0.1:${port}/d` }], network: NET, asset: USDC, rpc: [], chunk: 0 }, { log: (l) => log.push(l), rebuilt: () => ready() });
  try {
    await rebuilt; // in spite of the damaged file
    const order: string[] = [];
    const ask = (job: Parameters<typeof t.ask>[0], name: string) => t.ask(job).then(() => void order.push(name), (e: Error) => void order.push(e.message));
    await Promise.all([
      ...Array.from({ length: 8 }, () => ask({ do: "answer", question: "weather in a city", places: 3 }, "search")),
      ...Array.from({ length: 40 }, () => ask({ do: "shop", url: "https://shop1.example/api", payTo: wallet(1) }, "shop")),
    ]);
    assert.deepEqual([order.filter((x) => x === "shop").length, order.filter((x) => x === "search").length, order.filter((x) => /too many/.test(x)).length], [40, 6, 2]);
    assert.ok(order.filter((x) => !/too many/.test(x)).slice(0, 30).filter((x) => x === "shop").length >= 28, order.join());
  } finally {
    await t.stop();
    web.close();
  }
  // An old copy, catalogs that can't be read any more, and then a process that hangs
  const before = Math.floor(Date.now() / 1000) - 5 * DAY, old = tmp();
  const x = new SellerIndex({ dir: old, model, now: () => before });
  await x.rebuild([pages([listing(1)])]);
  x.close();
  const h = startSearchProcess({ dir: old, catalogs: [{ url: "http://127.0.0.1:1/d" }], network: NET, asset: USDC, rpc: [], chunk: 0 }, { log: (l) => log.push(l), alert: (l) => told.push(l), watchMs: 300, stuckMs: 1000 });
  try {
    while (!told.length) await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(told, ["the catalog copy is 5 days old"]);
    process.kill(h.pid()!, "SIGSTOP");
    while (!log.some((l) => /again in/.test(l))) {
      await h.ask({ do: "status" }).catch(() => {});
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.match(log.join(), /doesn't answer any more.*stopped \(SIGKILL\)/);
  } finally {
    await h.stop();
  }
});

// ── Before a payment (new-sellers.ts) ─────────────────────────────────────

test("search, who sells at an address: the exact one, one written as a pattern, and its site's wallets", async () => {
  let now = NOW;
  const x = new SellerIndex({ dir: tmp(), model, now: () => now, anchors: [wallet(1)] });
  const exa = listing(1, { url: "https://api.exa.ai/search", name: "Exa", description: "web search", calls: 1000, amount: 100_000 });
  const list = [exa, weather(2, { amount: 40_000 }), weather(2, { url: "https://shop2.example/city/:name", amount: 70_000 }), weather(3, { url: "https://shop3.example/v1/%7Bid%7D/day" }), weather(3, { url: "https://shop3.example/%FF", amount: 1 })]; // an odd one doesn't matter
  assert.throws(() => x.shop("https://shop2.example/api", wallet(2)));
  await x.rebuild([pages(list)]);
  now += DAY;
  await x.rebuild([pages(list)]);
  const a = x.shop("https://shop2.example/api", wallet(2));
  assert.deepEqual([a.wallets, a.listing], [[wallet(2)], { url: "https://shop2.example/api", method: "GET", amount: 40_000 }]);
  assert.equal(x.shop("https://shop2.example/city/paris", wallet(2)).listing?.amount, 70_000);
  assert.equal(x.shop("https://shop3.example/v1/77/day", wallet(3)).listing?.url, "https://shop3.example/v1/%7Bid%7D/day");
  const more = x.shop("https://shop2.example/city/paris/now", wallet(2)); // not listed itself: no price, but the site's wallet
  assert.deepEqual([more.listing, more.wallets], [undefined, [wallet(2)]]);
  assert.deepEqual(x.shop("https://shop2.example/api", wallet(9)).wallets, [wallet(2)]); // another wallet at the known site
  assert.deepEqual(x.shop("https://shop2.example/not/listed/itself", wallet(9)).others, [{ url: "https://shop2.example/api", method: "GET", payTo: wallet(2), long: true }]); // what can be asked there; the first copy can't tell since when
  await x.rebuild([pages([...list, weather(4, { url: "https://young.example/a" })])]);
  const young = () => x.shop("https://young.example/b", wallet(9)).others![0]!.long;
  assert.equal(young(), undefined);
  now += 31 * DAY;
  assert.equal(young(), true);
  assert.deepEqual(x.shop("https://elsewhere.example/api", wallet(2)).wallets, []); // the known wallet at another site
  assert.deepEqual(x.shop("https://nobody.example/", wallet(3)), { wallets: [] });
  x.close();
});

test("search, before a payment: the question stays here, our own look counts for more than the listing, and a slow process isn't waited for", async () => {
  const jobs: { url?: string }[] = [];
  let amount = "1000", asks = 0;
  const checks = createChecks({ network: NET, asset: USDC, fetch: async () => (asks++, offer402({ payTo: wallet(2), amount })) });
  const s = createSellerSearch({ ask: async (j) => (jobs.push(j as never), { wallets: [wallet(2)], listing: { url: "https://shop2.example/api", method: "GET", amount: 900 } }), checks });
  const at = "https://shop2.example/api?q=my+private+question#x";
  assert.deepEqual(await s.about!(at, wallet(2)), { wallets: [wallet(2)], price: 900n, listing: { url: "https://shop2.example/api", method: "GET" } });
  assert.deepEqual(jobs.map((j) => j.url), ["https://shop2.example/api"]);
  await s.again!({ url: "https://shop2.example/api", method: "GET" });
  assert.equal((await s.about!(at, wallet(2))).price, 1000n);
  assert.equal(jobs.length, 1); // kept
  amount = "5000";
  const look = await s.again!({ url: "https://shop2.example/api", method: "GET" }); // asked anew, whatever was known
  assert.deepEqual([look?.state === "open" && look.amount, asks], [5000, 2]);
  const slow = createSellerSearch({ ask: () => new Promise(() => {}), checks });
  const began = Date.now();
  await assert.rejects(slow.about!(at, wallet(2)), /slow/);
  assert.ok(Date.now() - began < 2500);
});
