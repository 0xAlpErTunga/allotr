// What a seller may list.

import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "@allotrxyz/shared";
import { listingDigest, minPrice, publishMessage, readListing, readPlace, readPrice, readSlug, readUpstreamPath, routeConfig, SELL_TERMS_URL, SELL_TERMS_VERSION, type Listing } from "../src/listing.ts";
import { readSecret } from "../src/leak.ts";

const PAY = "0x57b16fe9b9bf0bc47f85141ac37362fed2006996";
const good = {
  slug: "weather", name: "Weather", description: "Weather for many cities", payTo: PAY, place: { in: "header", name: "X-Api-Key" },
  routes: [{ path: "/weather", upstreamPath: "/v1/weather", price: "0.050", description: "Weather in a city", params: [{ name: "city", description: "", required: true, example: "paris" }] }],
};
const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return e instanceof ApiError ? e.code : `not a coded error: ${(e as Error).message}`;
  }
  return "accepted";
};
const withRoute = (r: object) => ({ ...good, routes: [{ ...good.routes[0], ...r }] });

test("one normal form, whatever the seller typed", () => {
  const l = readListing({ ...good, slug: " Weather ", name: "Weather  API" }, "api.x.example");
  assert.equal(l.slug, "weather");
  assert.equal(l.name, "Weather API");
  assert.equal(l.routes[0]!.price, "0.05");
  assert.equal(listingDigest(l), listingDigest(readListing(l, "api.x.example")));
  assert.match(publishMessage({ account: "a", address: "https://weather.sell.example", listing: l, deadline: 1n }).endpoints, /^GET \/weather: 0\.05 USDC$/);
});

test("rules for the answers are part of what is signed; a listing without them keeps the hash it always had", () => {
  const read = (rules: unknown) => readListing(withRoute({ rules }), "api.x.example");
  const plain = readListing(good, "api.x.example");
  assert.equal(listingDigest(plain), listingDigest(read([])));
  assert.equal("rules" in read([]).routes[0]!, false);
  const one = read([{ kind: "echo", at: "place.city", param: "city", extra: 1 }]);
  assert.deepEqual(one.routes[0]!.rules, [{ kind: "echo", at: "place.city", param: "city" }]);
  assert.notEqual(listingDigest(one), listingDigest(plain));
  assert.equal(listingDigest(one), listingDigest(readListing(one, "api.x.example")));
  assert.equal(code(() => read([{ kind: "echo", at: "city", param: "country" }])), "sell_route_rules");
  assert.equal(code(() => read("x")), "sell_route_rules");
});

test("the signed hash covers everything in the listing", () => {
  const base = readListing(good, "api.x.example");
  const others: Listing[] = [
    readListing(good, "api.y.example"),
    readListing(withRoute({ upstreamPath: "/v1/admin" }), "api.x.example"),
    readListing(withRoute({ price: "0.06" }), "api.x.example"),
    readListing(withRoute({ params: [] }), "api.x.example"),
    readListing({ ...good, place: { in: "header", name: "X-Other-Key" } }, "api.x.example"),
    readListing({ ...good, payTo: "0x00000000000000000000000000000000000000aa" }, "api.x.example"),
  ];
  assert.equal(new Set([base, ...others].map(listingDigest)).size, others.length + 1);
});

test("prices from 0.01 to 100 USDC", () => {
  for (const [v, want] of [["0.01", "0.01"], ["100", "100"], ["1.500000", "1.5"]] as const) assert.equal(readPrice(v), want);
  for (const v of ["0.009999", "100.000001", "0", "-1", "1e3", "0x10", "1,5", "NaN", "", 1, null]) assert.equal(code(() => readPrice(v)), "sell_price", String(v));
});

test("with Circle Gateway prices start at 0.002, and only those below 0.01 are offered through it", () => {
  assert.equal(readPrice("0.0020", minPrice(true)), "0.002");
  assert.throws(() => readPrice("0.001999", minPrice(true)), (e: ApiError) => e.code === "sell_price" && e.params.min === "0.002");
  assert.equal(code(() => readPrice("0.002", minPrice(false))), "sell_price");
  assert.equal(code(() => readListing(withRoute({ price: "0.005" }), "api.x.example")), "sell_price");
  const offered = (price: string, gateway?: boolean) => { const l = readListing(withRoute({ price }), "api.x.example", minPrice(true)); return routeConfig(l, l.routes[0]!, gateway).gateway ?? false; };
  assert.deepEqual([offered("0.009999", true), offered("0.01", true), offered("0.005")], [true, false, false]);
});

test("the key can't travel in a header that steers the connection, nor break out of one", () => {
  for (const name of ["Host", "cookie", "Transfer-Encoding", "Content-Length", "X-Forwarded-For", "X-Allotr-Sell", "Sec-Fetch-Site", "Proxy-Authorization", "PAYMENT-SIGNATURE", "X-PAYMENT-foo", "a b", "x\r\ny", ""])
    assert.equal(code(() => readPlace({ in: "header", name })), "sell_secret_name", name);
  assert.deepEqual(readPlace({ in: "header", name: "Authorization", scheme: "Bearer" }), { in: "header", name: "Authorization", scheme: "Bearer" });
  assert.deepEqual(readPlace({ in: "query", name: "api_key", scheme: "Bearer" }), { in: "query", name: "api_key" });
  assert.equal(code(() => readPlace({ in: "body", name: "key" })), "sell_secret_name");
  for (const s of ["", undefined, "sk-abc\r\nx-evil: 1", "sk-anahtarı-123", "a".repeat(600)]) assert.equal(code(() => readSecret(s)), "sell_secret", String(s).slice(0, 20));
  assert.equal(readSecret(" sk-123456789 "), "sk-123456789");
});

test("paths: exact and plain on both sides", () => {
  for (const p of ["weather", "/a/../b", "/a/./b", "//evil.example/x", "/a//b", "/a?x=1", "/a#b", "/a%2fb", "/a\\b", "/a&b", "/a b"]) assert.equal(code(() => readUpstreamPath(p)), "sell_upstream_path", p);
  for (const p of ["/", "/Weather", "/a/", "/a.b", "/a%20b", "/.well-known", "/a?b"]) assert.equal(code(() => readListing(withRoute({ path: p }), "api.x.example")), "sell_path", p);
  assert.equal(code(() => readListing({ ...good, routes: [good.routes[0], good.routes[0]] }, "h.example")), "sell_path_twice");
  assert.equal(code(() => readListing({ ...good, routes: [] }, "h.example")), "sell_routes");
  assert.equal(code(() => readListing({ ...good, routes: ["/a", "/b", "/c", "/d", "/e", "/f"].map((path) => ({ ...good.routes[0], path })) }, "h.example")), "sell_routes");
});

test("inputs: the buyer can't be given the seller's key parameter, names are unique", () => {
  const place = { in: "query", name: "api_key" };
  const p = (name: string) => ({ name, description: "", required: false, example: "" });
  assert.equal(code(() => readListing({ ...withRoute({ params: [p("API_KEY")] }), place }, "h.example")), "sell_param");
  assert.equal(code(() => readListing(withRoute({ params: [p("a"), p("A")] }), "h.example")), "sell_param");
  assert.equal(code(() => readListing(withRoute({ params: [{ ...p("a"), required: true }] }), "h.example")), "sell_param");
  assert.equal(code(() => readListing(withRoute({ params: Array.from({ length: 11 }, (_, i) => p(`p${i}`)) }), "h.example")), "sell_params");
});

test("names that look like ours, or that browsers and mail treat specially, are taken", () => {
  for (const s of ["app", "facilitator", "allotr-pay", "myallotr", "www", "mail", "wpad", "metamask"]) assert.equal(code(() => readSlug(s)), "sell_slug_taken", s);
  for (const s of ["ab", "-abc", "abc-", "a--b", "xn--80ak6aa92e", "a.b", "a_b", "ünlü", "a".repeat(41)]) assert.equal(code(() => readSlug(s)), "sell_slug", s);
});

test("gambling and adult content aren't sold, wherever the seller writes it", () => {
  assert.equal(code(() => readListing({ ...good, description: "Live betting odds for every match" }, "api.x.example")), "sell_restricted");
  assert.equal(code(() => readListing({ ...good, slug: "casino-games" }, "api.x.example")), "sell_restricted");
  assert.equal(code(() => readListing(withRoute({ upstreamPath: "/v1/casino" }), "api.x.example")), "sell_restricted");
});

test("invisible characters and texts that don't fit are refused", () => {
  assert.equal(code(() => readListing({ ...good, description: "Weather \u202e gnihtemos rof" }, "h.example")), "sell_description");
  assert.equal(code(() => readListing({ ...good, name: "Wеather" }, "h.example")), "sell_name"); // Cyrillic e
  assert.equal(code(() => readListing({ ...good, payTo: "0x12" }, "h.example")), "address_invalid");
  assert.equal(code(() => readListing(null, "h.example")), "sell_slug");
});

test("the seller signs the Seller Terms, by their date and address", () => {
  const { statement } = publishMessage({ account: "a", address: "https://weather.sell.example", listing: readListing(good, "api.weather.example"), deadline: 1n });
  assert.ok(statement.includes(SELL_TERMS_VERSION) && statement.includes(SELL_TERMS_URL));
});
