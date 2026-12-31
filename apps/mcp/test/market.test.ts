// Market page data (market.ts): verified directory sellers first, then x402 catalog results. No network: the catalog's fetch is fake.

import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress } from "viem";
import { createBazaar, mergeBazaars, type BazaarEntry, type BazaarSource } from "../src/bazaar.ts";
import { MemoryDirectoryStore, type SellerEntry } from "../src/directory.ts";
import { MARKET_KINDS, clean, createMarket, sellerKey } from "../src/market.ts";

const NET = "eip155:8453";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const SELLER_PAY_TO = getAddress("0x00000000000000000000000000000000000000a1");
const accept = (o: Record<string, unknown> = {}) => ({ scheme: "exact", network: NET, asset: USDC, amount: "1000", payTo: "0x00000000000000000000000000000000000000b2", ...o });

function catalog(byQuery: (q: string) => unknown[] | "fail", seen: URL[] = []) {
  return (async (input: string | URL) => {
    const u = new URL(String(input));
    seen.push(u);
    const r = byQuery(u.searchParams.get("query") ?? "");
    if (r === "fail") return new Response("{}", { status: 503 });
    return new Response(JSON.stringify({ x402Version: 2, resources: r, partialResults: false }), { status: 200 });
  }) as unknown as typeof fetch;
}

function directory() {
  const store = new MemoryDirectoryStore();
  const entry = (domain: string, o: Partial<SellerEntry> = {}): SellerEntry => ({
    domain, account: "acc", serviceName: "Demo\u202e API", description: "Jokes\u0007 and weather", payTo: [SELLER_PAY_TO],
    status: "verified", verifiedAt: 100, checkedAt: 100, failCount: 0, suspendedReason: null, ...o,
  });
  store.put(entry("demo.example"));
  store.put(entry("gone.example", { status: "suspended", account: "acc2" }));
  return store;
}

test("market: default view is one catalog search per topic; verified sellers first; seller text cleaned", async () => {
  const seen: URL[] = [];
  const bazaar = createBazaar({
    url: "https://bazaar.example/discovery", network: NET, asset: USDC,
    fetch: catalog((q) => [
      {
        resource: `https://${q.replace(/\s/g, "-")}.example/api`, type: "http", serviceName: `Svc ${q}\u0000`, description: "One\nline\u200b", tags: ["a", "A", "x".repeat(40), 5],
        accepts: [accept()], quality: { l30DaysUniquePayers: 42 },
        extensions: { bazaar: {
          info: { input: { type: "http", method: "GET", queryParams: { city: "Izmir", "bad name!": "x" } } },
          schema: { properties: { input: { properties: { queryParams: { properties: { city: { description: "City" }, units: { description: "c/f" } }, required: ["city"] } } } } },
        } },
      },
      { resource: "https://demo.example/api/joke", accepts: [accept({ payTo: SELLER_PAY_TO.toLowerCase() })] }, // a verified seller's own endpoint
      { resource: "https://demo.example/api/other", accepts: [accept()] }, // same host, unverified payTo → stays in the catalog
      { resource: "https://gone.example/x", accepts: [accept({ payTo: SELLER_PAY_TO })] }, // suspended domain → catalog
      { resource: "https://sepolia-only.example/x", accepts: [accept({ network: "eip155:84532" })] },
    ], seen),
  });
  const market = createMarket({ directory: directory(), bazaar });
  const r = await market("");
  assert.equal(r.query, "");
  assert.deepEqual(seen.map((u) => u.searchParams.get("query")), MARKET_KINDS.map((k) => k.query));
  assert.ok(seen.every((u) => Number(u.searchParams.get("limit")) <= 20)); // CDP refuses more than 20
  assert.equal(r.catalog.status, "ok");
  assert.deepEqual(r.catalog.groups.map((g) => g.kind), MARKET_KINDS.map((k) => k.kind));

  assert.equal(r.verified.length, 1);
  const v = r.verified[0]!;
  assert.deepEqual([v.domain, v.url, v.serviceName, v.description, v.payTo], ["demo.example", "https://demo.example", "Demo API", "Jokes and weather", [SELLER_PAY_TO]]);
  assert.deepEqual(v.services.map((s) => s.url), ["https://demo.example/api/joke"]);

  const first = r.catalog.groups[0]!.services;
  assert.deepEqual(first.map((s) => s.url), ["https://web-search.example/api", "https://demo.example/api/other", "https://gone.example/x"]);
  const s0 = first[0]!;
  assert.equal(s0.name, "Svc web search");
  assert.equal(s0.description, "One line");
  assert.equal(s0.price, "1000");
  assert.equal(s0.host, "web-search.example");
  assert.equal(s0.payers30d, 42);
  assert.deepEqual(s0.tags, ["a", "A", `${"x".repeat(31)}…`]); // case-sensitive dedupe is fine for display; non-strings dropped
  assert.deepEqual(s0.params, [
    { name: "city", in: "query", required: true, example: "Izmir", description: "City" },
    { name: "units", in: "query", required: false, description: "c/f" },
  ]);
  // the same URL found by two topic searches is listed once
  assert.equal(r.catalog.groups[1]!.services.some((s) => s.url === "https://demo.example/api/other"), false);
});

test("market: a query runs one search; the directory is searched by the query too", async () => {
  const seen: URL[] = [];
  const bazaar = createBazaar({ url: "https://bazaar.example/discovery", network: NET, asset: USDC, fetch: catalog(() => [{ resource: "https://w.example/now", accepts: [accept({ amount: "2500" })] }], seen) });
  const market = createMarket({ directory: directory(), bazaar });
  const r = await market("  forecast  ");
  assert.equal(r.query, "forecast");
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.searchParams.get("query"), "forecast");
  assert.deepEqual(r.catalog.groups, [{ kind: "results", query: "forecast", more: false, services: [{ url: "https://w.example/now", host: "w.example", method: "GET", price: "2500", tags: [], payTo: "0x00000000000000000000000000000000000000b2", params: [] }] }]);
  assert.deepEqual(r.verified, []); // "forecast" isn't in the demo seller's text
  assert.equal((await market("jokes")).verified.length, 1);
});

test("market: a seller logo is passed on only as a plain https address; a full topic group offers more", async () => {
  const icons = ["https://cdn.example/logo.png", "http://cdn.example/logo.png", "https://user:pw@cdn.example/l.png", "javascript:alert(1)", `https://cdn.example/${"a".repeat(300)}.png`, 7];
  const many = Array.from({ length: 20 }, (_, i) => ({ resource: `https://s${i}.example/x`, iconUrl: icons[i], accepts: [accept({ amount: "1000" })] }));
  const bazaar = createBazaar({ url: "https://bazaar.example/discovery", network: NET, asset: USDC, fetch: catalog(() => many) });
  const r = await createMarket({ bazaar })("");
  const g = r.catalog.groups[0]!;
  assert.equal(g.services.length, 12);
  assert.equal(g.more, true);
  assert.equal(g.query, MARKET_KINDS[0].query);
  assert.deepEqual(g.services.slice(0, 6).map((s) => s.icon), ["https://cdn.example/logo.png", undefined, undefined, undefined, undefined, undefined]);
  const own = await createMarket({ bazaar, logo: (url) => `/logo?${url.length}` })("");
  assert.equal(own.catalog.groups[0].services[0].icon, "/logo?28"); // the panel is given an address on this server
  // later groups repeat the same URLs: nothing new, nothing more to see
  const second = r.catalog.groups[1]!;
  assert.deepEqual([second.services.length, second.more], [8, false]);
  assert.equal(r.catalog.groups[2]!.services.length, 0);
});

test("market: at most two services of one seller in a topic; a search shows them all", async () => {
  const urls = ["https://a.shop.example/1", "https://b.shop.example/2", "https://shop.example/3", "https://x.one.workers.dev/1", "https://y.two.workers.dev/1", "https://z.two.workers.dev/2", "https://two.workers.dev/3"];
  const bazaar = createBazaar({ url: "https://bazaar.example/discovery", network: NET, asset: USDC, fetch: catalog((q) => (q === "news" || q === "find" ? urls.map((resource) => ({ resource, accepts: [accept()] })) : [])) });
  const market = createMarket({ bazaar });
  const news = (await market("")).catalog.groups.find((g) => g.kind === "news")!;
  assert.deepEqual(news.services.map((s) => s.url), [urls[0], urls[1], urls[3], urls[4], urls[5]]);
  assert.equal(news.more, true);
  assert.equal((await market("find")).catalog.groups[0]!.services.length, urls.length);
});

test("catalog: gambling, betting and adult services are left out, whatever is searched", async () => {
  const list = [
    { resource: "https://ok.example/scores", serviceName: "Scores", description: "Live football scores" },
    { resource: "https://api.example/polymarket/markets" },
    { resource: "https://data.example/x", description: "Live odds", tags: ["sports-betting"] },
    { resource: "https://img.example/x", description: "Adult content image generation" },
  ];
  const b = createBazaar({ url: "https://bazaar.example/discovery", network: NET, asset: USDC, fetch: catalog(() => list.map((r) => ({ ...r, accepts: [accept()] }))) });
  assert.deepEqual((await b.search("casino", 10)).map((e) => e.url), ["https://ok.example/scores"]);
});

test("market: catalog down → verified sellers still listed, catalog marked unavailable; no catalog → off", async () => {
  const logs: string[] = [];
  const down = createBazaar({ url: "https://bazaar.example/discovery", network: NET, asset: USDC, fetch: catalog(() => "fail") });
  const r = await createMarket({ directory: directory(), bazaar: down, log: (m) => logs.push(m) })("");
  assert.equal(r.verified.length, 1);
  assert.deepEqual(r.catalog, { status: "unavailable", groups: [] });
  assert.match(logs[0]!, /catalog search failed/);

  // one topic failing isn't "unavailable"
  const partial = createBazaar({ url: "https://bazaar.example/discovery", network: NET, asset: USDC, fetch: catalog((q) => (q === "news" ? "fail" : [])) });
  assert.equal((await createMarket({ bazaar: partial })("")).catalog.status, "ok");

  assert.deepEqual((await createMarket({ directory: directory() })("")).catalog, { status: "off", groups: [] });
});

test("clean: control, format and private-use characters go, whitespace collapses, long text is clipped", () => {
  assert.equal(clean("a\u0000b\u202ec\u200bd\ue000e\n\tf", 80), "a b c d e f");
  assert.equal(clean("x".repeat(10), 5), "xxxx…");
  assert.equal(clean(undefined, 5), "");
});

test("merged catalogs: the first one leads, the second fills the rest, duplicates show once, one outage doesn't hide the other", async () => {
  const entries = (host: string, n: number): BazaarEntry[] => Array.from({ length: n }, (_, i) => ({ url: `https://${host}/${i}`, method: "GET", amount: 1n }));
  const src = (list: BazaarEntry[] | Error): BazaarSource => ({ search: async (_q, limit) => { if (list instanceof Error) throw list; return list.slice(0, limit); } });
  const urls = async (a: BazaarSource, b: BazaarSource, limit: number) => (await mergeBazaars([a, b]).search("x", limit)).map((e) => e.url.replace("https://", ""));

  assert.deepEqual(await urls(src(entries("own", 1)), src(entries("cdp", 9)), 4), ["own/0", "cdp/0", "cdp/1", "cdp/2"]);
  assert.deepEqual(await urls(src(entries("own", 9)), src(entries("cdp", 9)), 4), ["own/0", "own/1", "cdp/0", "cdp/1"]); // at most half
  assert.deepEqual(await urls(src(entries("own", 9)), src(entries("cdp", 1)), 4), ["own/0", "own/1", "own/2", "cdp/0"]); // unless there's room
  const dup = { url: "https://own/0", method: "GET", amount: 999n };
  const merged = await mergeBazaars([src(entries("own", 1)), src([dup, ...entries("cdp", 1)])]).search("x", 10);
  assert.deepEqual(merged.map((e) => [e.url, e.amount]), [["https://own/0", 1n], ["https://cdp/0", 1n]]); // the earlier catalog's price

  const logs: string[] = [];
  const half = await mergeBazaars([src(new Error("Bazaar HTTP 404")), src(entries("cdp", 2))], (m) => logs.push(m)).search("x", 5);
  assert.equal(half.length, 2);
  assert.match(logs[0] ?? "", /HTTP 404/);
  await assert.rejects(mergeBazaars([src(new Error("one")), src(new Error("two"))]).search("x", 5), /one/);
});

test("catalog: a dynamic route says which parts of the path to fill in", async () => {
  const b = createBazaar({ url: "https://bazaar.example/discovery", network: NET, asset: USDC, fetch: catalog(() => [{
    resource: "https://api.example/users/:userId/posts", accepts: [{ scheme: "exact", network: NET, asset: USDC, amount: "5", payTo: "0x1111111111111111111111111111111111111111" }],
    extensions: { bazaar: { info: { input: { type: "http", method: "GET", queryParams: { page: 1 } } }, schema: {} } },
  }]) });
  assert.equal((await b.search("users", 5))[0]!.input, "path: userId; query: page");
});

test("market: each API sold without code is a seller of its own, not all of them one", () => {
  assert.equal(sellerKey("weather.allotrapis.com"), "weather.allotrapis.com");
  assert.notEqual(sellerKey("news.allotrapis.com"), sellerKey("weather.allotrapis.com"));
});
