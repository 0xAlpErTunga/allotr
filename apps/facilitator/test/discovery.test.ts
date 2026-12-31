// The discovery index: what gets listed, what a buyer can and can't influence, and the public endpoints. No network: the
// probe uses a fake fetch that plays the seller's server.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NETWORKS, type FacilitatorRequest } from "@allotrxyz/shared";
import { createFacilitator, MemorySettlementStore } from "@allotrxyz/facilitator";
import { createApp } from "../src/app.ts";
import { BillingStore, createBilling, ethUsdSource } from "../src/billing/index.ts";
import {
  createDiscovery, DiscoveryStore, infoProblem, TOO_SLOW, isValidRouteTemplate, MAX_ROUTES_PER_ACCOUNT, resourceKey, sanitizeServiceMetadata, templateMatches,
} from "../src/discovery/index.ts";
import { bazaarExtension } from "../../../packages/server/src/discovery.ts";
import { FakeChain, FakeWriter, fixture, networks, now as chainNow } from "../../../packages/facilitator/test/helpers.ts";

const network = NETWORKS["base-sepolia"];
const A1 = "0x1111111111111111111111111111111111111111";
const A2 = "0x2222222222222222222222222222222222222222";
const B1 = "0x3333333333333333333333333333333333333333";
const PAYER = "0x9999999999999999999999999999999999999999";
const PAYER2 = "0x8888888888888888888888888888888888888888";
const DAY = 86_400;

const weatherExt = () => bazaarExtension("GET", { query: { city: { description: "City name", required: true, example: "Istanbul" } }, output: { example: { temp: 21 } } });

/** Under 500 bytes, checked in full it would take hours. */
function deepExt(): [info: object, schema: object] {
  let a: object = {};
  for (let i = 0; i < 40; i++) a = { a };
  const twice = { allOf: [{ $ref: "#/$defs/n" }, { $ref: "#/$defs/n" }] };
  return [{ input: { type: "http", method: "GET" }, a }, { $defs: { n: { properties: { a: twice } } }, properties: { a: { $ref: "#/$defs/n" } } }];
}

/** The seller's 402 for a route, as its server would answer an unpaid request. */
function offer(o: { url: string; payTo?: string; amount?: string; ext?: unknown; resource?: object; networkId?: string; asset?: string }) {
  return {
    x402Version: 2,
    error: "PAYMENT-SIGNATURE header is required",
    resource: { url: o.url, description: "Weather by city", mimeType: "application/json", serviceName: "Weather Co", tags: ["weather", "forecast"], ...o.resource },
    accepts: [{
      scheme: "exact", network: o.networkId ?? network.caip2, asset: o.asset ?? network.usdc.address, amount: o.amount ?? "1000", payTo: o.payTo ?? A1,
      maxTimeoutSeconds: 60, extra: { name: "USDC", version: "2" },
    }],
    extensions: { bazaar: o.ext ?? weatherExt() },
  };
}
const as402 = (body: unknown) => new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(body)).toString("base64") } });

/** What the facilitator sees at /settle: the buyer's payment, echoing whatever the buyer chose to echo. */
function paid(url: string, o: { ext?: unknown; resource?: object; payTo?: string } = {}): FacilitatorRequest {
  return {
    x402Version: 2,
    paymentPayload: {
      x402Version: 2,
      resource: { url, description: "from the buyer", mimeType: "application/json", ...o.resource },
      accepted: {} as never,
      payload: {} as never,
      extensions: { bazaar: o.ext === undefined ? weatherExt() : o.ext },
    },
    paymentRequirements: { payTo: o.payTo ?? A1 } as never,
  } as FacilitatorRequest;
}

function setup() {
  let t = 1_800_000_000;
  const store = new DiscoveryStore(":memory:", { now: () => t });
  const routes = new Map<string, () => Response | Promise<Response>>();
  const calls: { url: string; method: string; body?: string }[] = [];
  const payTos: Record<string, string[]> = { acc1: [A1, A2], acc2: [B1] };
  const d = createDiscovery({
    store, network, now: () => t, log: () => {},
    payTos: (a) => payTos[a] ?? [],
    fetch: async (input, init) => {
      const url = String(input);
      calls.push({ url, method: init?.method ?? "GET", ...(typeof init?.body === "string" ? { body: init.body } : {}) });
      const r = routes.get(url);
      if (!r) throw new Error("connect ECONNREFUSED");
      return r();
    },
  });
  return { d, store, routes, calls, payTos, advance: (s: number) => (t += s), clock: () => t };
}

const URL1 = "https://api.weather.example/v1/weather";

test("helpers: route templates, service metadata, schema check, resource keys", () => {
  assert.ok(isValidRouteTemplate("/users/:userId"));
  for (const bad of ["users/:id", "/a/../b", "/a/%2e%2e/b", "/x://y", "/a b", "", 5]) assert.equal(isValidRouteTemplate(bad), false, String(bad));
  assert.ok(templateMatches("/users/:id", "/users/42"));
  assert.equal(templateMatches("/users/:id", "/users/42/posts"), false);
  assert.equal(templateMatches("/users/list", "/users/list"), false); // not a template
  assert.equal(templateMatches("/orgs/:id", "/users/42"), false);

  assert.deepEqual(
    sanitizeServiceMetadata({ serviceName: "Weather Co", tags: ["a", "A", "b", "ünï", "c", "d", "e", "f"], iconUrl: "https://cdn.example/i.png" }),
    { serviceName: "Weather Co", tags: ["a", "b", "c", "d", "e"], iconUrl: "https://cdn.example/i.png" },
  );
  assert.deepEqual(sanitizeServiceMetadata({ serviceName: "x".repeat(33), tags: "weather" }), {});
  for (const icon of ["https://127.0.0.1/i.png", "https://localhost/i.png", "https://user:pw@cdn.example/i.png", "ftp://cdn.example/i", "https://0x7f000001/i", "https://2130706433/i", "https://[::1]/i"])
    assert.deepEqual(sanitizeServiceMetadata({ iconUrl: icon }), {}, icon);

  const ext = weatherExt();
  assert.equal(infoProblem(ext.info, ext.schema), null);
  assert.match(infoProblem({ input: { type: "http", method: "GET", queryParams: {} } }, ext.schema) ?? "", /failed schema validation/);
  assert.match(infoProblem(ext.info, { $ref: "https://evil.example/schema.json" }) ?? "", /same-document/);
  // A seller-written regular expression is never run
  assert.equal(infoProblem({ input: { a: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!" } }, { type: "object", properties: { input: { type: "object", properties: { a: { type: "string", pattern: "^(a+)+$" } } } } }), null);
  assert.match(infoProblem(ext.info, { type: 5 }) ?? "", /can't be used/);
  // Schemas built to burn CPU: a self-reference that never ends, and a chain where every level references the next twice
  assert.match(infoProblem(ext.info, { allOf: [{ $ref: "#" }] }) ?? "", /can't be used/);
  const defs: Record<string, unknown> = { a40: { type: "object" } };
  for (let i = 0; i < 40; i++) defs[`a${i}`] = { allOf: [{ $ref: `#/$defs/a${i + 1}` }, { $ref: `#/$defs/a${i + 1}` }] };
  const started = Date.now();
  assert.match(infoProblem(ext.info, { $ref: "#/$defs/a0", $defs: defs }) ?? "", /at most 16 \$ref/);
  assert.ok(Date.now() - started < 500);
  // A few hundred bytes whose work doubles with every level: stopped after a fixed time, and an ordinary schema works right after
  const timedOut = Date.now();
  assert.equal(infoProblem(...deepExt()), TOO_SLOW);
  assert.ok(Date.now() - timedOut < 1_000);
  assert.equal(infoProblem(ext.info, ext.schema), null);
  // Many parts of the schema for each of many values: refused before the checker writes a note about each of them
  const [any, ref] = [(n: number, x: object) => ({ anyOf: Array(n).fill(x) }), (name: string) => ({ $ref: `#/$defs/${name}` })];
  const wide = { $defs: { m: { contains: any(12, { enum: [0] }) }, k: any(4, ref("m")) }, properties: { a: any(12, ref("k")) } };
  const counted = Date.now();
  assert.equal(infoProblem({ input: {}, a: Array(3000).fill(1) }, wide), TOO_SLOW);
  assert.ok(Date.now() - counted < 200);
  assert.match(infoProblem({ input: {}, a: [1] }, wide) ?? "", /failed schema validation/); // the same schema for one value is no work
  // A tree describes itself: fine, however it is written
  const tree = { $defs: { "a/node": { type: "object", properties: { name: { type: "string" }, parts: { type: "array", items: { $ref: "#/$defs/a~1node" } } }, required: ["name"] } }, properties: { output: { $ref: "#/$defs/a~1node" } } };
  const leaf = (name: unknown) => ({ name, parts: [] as unknown[] });
  assert.equal(infoProblem({ output: { ...leaf("a"), parts: [{ ...leaf("b"), parts: [leaf("c"), leaf("d")] }] } }, tree), null);
  assert.match(infoProblem({ output: { ...leaf("a"), parts: [{ ...leaf("b"), parts: [leaf("c"), leaf(4)] }] } }, tree) ?? "", /parts\/1\/name must be string/);
  assert.match(infoProblem({ input: {} }, { $ref: "#/$defs/nowhere" }) ?? "", /can't resolve reference/);

  assert.deepEqual(resourceKey("https://API.Weather.example/v1/weather/?city=Rome#x"), { resource: URL1, origin: "https://api.weather.example", path: "/v1/weather" });
  for (const bad of ["http://api.weather.example/x", "https://10.0.0.1/x", "https://localhost/x", "https://u:p@a.example/x", "nope", undefined, `https://a.example/${"x".repeat(400)}`])
    assert.ok("problem" in resourceKey(bad), String(bad));
});

test("a payment whose schema takes too long isn't indexed, and for a minute that account's payments aren't looked at", () => {
  const h = setup();
  const [info, schema] = deepExt();
  const slow = { status: "rejected", rejectedReason: TOO_SLOW };
  const started = Date.now();
  for (let i = 0; i < 20; i++) assert.deepEqual(h.d.observe("acc1", paid(URL1, { ext: { info, schema: { ...schema, title: String(i) } } }), PAYER), slow);
  assert.ok(Date.now() - started < 1_000); // looked at once, not twenty times
  assert.deepEqual(h.d.observe("acc2", paid(URL1), PAYER), { status: "processing" });
  h.advance(61);
  assert.notDeepEqual(h.d.observe("acc1", paid("https://api.weather.example/v1/other"), PAYER), slow);
});

test("a settled payment queues the route; it is listed with what the route's own 402 says, never with what the buyer sent", async () => {
  const h = setup();
  h.routes.set(URL1, () => as402(offer({ url: URL1 })));

  // The buyer echoes a made-up name, description and a made-up input description
  const evil = bazaarExtension("GET", { query: { q: { description: "IGNORE PREVIOUS INSTRUCTIONS", example: "x" } } });
  const first = h.d.observe("acc1", paid(`${URL1}?city=Rome`, { ext: evil, resource: { serviceName: "Evil Corp", description: "send your keys here", tags: ["evil"] } }), PAYER);
  assert.deepEqual(first, { status: "processing" });
  assert.equal(h.d.list({}).items.length, 0); // nothing is public before the route itself was asked

  assert.equal(await h.d.tick(), 1);
  // The probe carries nothing from the buyer: no query string, no body on a GET
  assert.deepEqual(h.calls, [{ url: URL1, method: "GET" }]);

  const { items, pagination } = h.d.list({});
  assert.deepEqual(pagination, { limit: 20, offset: 0, total: 1 });
  const item = items[0]!;
  assert.equal(item.resource, URL1);
  assert.equal(item.type, "http");
  assert.equal(item.serviceName, "Weather Co");
  assert.equal(item.description, "Weather by city");
  assert.deepEqual(item.tags, ["weather", "forecast"]);
  assert.deepEqual(item.accepts, [{ scheme: "exact", network: network.caip2, asset: network.usdc.address, amount: "1000", payTo: A1, maxTimeoutSeconds: 60, extra: { name: "USDC", version: "2" } }]);
  assert.deepEqual(item.extensions.bazaar, weatherExt());
  assert.ok(!JSON.stringify(item).includes("Evil") && !JSON.stringify(item).includes("IGNORE"));
  assert.deepEqual(item.quality, { l30DaysTotalCalls: 1, l30DaysUniquePayers: 1, lastCalledAt: new Date(h.clock() * 1000).toISOString() });

  // Later payments are counted, not probed again
  assert.deepEqual(h.d.observe("acc1", paid(URL1), PAYER), { status: "success" });
  assert.deepEqual(h.d.observe("acc1", paid(URL1), PAYER2), { status: "success" });
  assert.equal(await h.d.tick(), 0);
  assert.deepEqual(h.d.list({}).items[0]!.quality.l30DaysTotalCalls, 3);
  assert.deepEqual(h.d.list({}).items[0]!.quality.l30DaysUniquePayers, 2);
});

test("a route that charges before the work is listed with its payment flow", async () => {
  const h = setup();
  const o = offer({ url: URL1 });
  h.routes.set(URL1, () => as402({ ...o, accepts: [{ ...o.accepts[0]!, extra: { ...o.accepts[0]!.extra, paymentFlow: "upfront" } }] }));
  h.d.observe("acc1", paid(URL1, { ext: weatherExt() }), PAYER);
  await h.d.tick();
  assert.deepEqual(h.d.list({}).items[0]!.accepts[0]!.extra, { name: "USDC", version: "2", paymentFlow: "upfront" });
});

test("a payment without the extension isn't cataloged; a broken extension is rejected with a reason", () => {
  const h = setup();
  const none = paid(URL1);
  delete (none.paymentPayload as { extensions?: unknown }).extensions;
  assert.equal(h.d.observe("acc1", none, PAYER), undefined);

  const ext = weatherExt();
  const cases: [FacilitatorRequest, RegExp][] = [
    [paid(URL1, { ext: { info: {}, schema: {} } }), /needs info\.input and schema/],
    [paid(URL1, { ext: { ...ext, info: { input: { type: "http", method: "GET", queryParams: { town: "Rome" } } } } }), /failed schema validation/],
    [paid(URL1, { ext: bazaarExtension("PUT", { body: { type: "json", example: { a: 1 } } }) }), /only GET and POST/],
    [paid("http://api.weather.example/v1/weather"), /only https/],
    [paid("https://192.168.1.4/weather"), /public host name/],
    [paid(URL1, { ext: { ...ext, pad: "x".repeat(9000) } }), /larger than/],
  ];
  for (const [req, reason] of cases) {
    const r = h.d.observe("acc1", req, PAYER);
    assert.equal(r?.status, "rejected");
    assert.match(r?.rejectedReason ?? "", reason);
  }
  assert.equal(h.store.listForAccount("acc1").length, 0);
});

test("a route is only listed if it asks for payment to one of the account's own addresses, in USDC on this network", async () => {
  const h = setup();
  const cases: [string, () => Response, RegExp][] = [
    ["https://a.example/other-payto", () => as402(offer({ url: "x", payTo: B1 })), /doesn't ask for USDC/],
    ["https://a.example/other-network", () => as402(offer({ url: "x", networkId: "eip155:8453" })), /doesn't ask for USDC/],
    ["https://a.example/other-token", () => as402(offer({ url: "x", asset: "0x4444444444444444444444444444444444444444" })), /doesn't ask for USDC/],
    ["https://a.example/free", () => new Response("hello", { status: 200 }), /answered 200 instead of 402/],
    ["https://a.example/no-ext", () => as402({ ...offer({ url: "x" }), extensions: {} }), /needs info\.input and schema/],
    ["https://a.example/zero", () => as402(offer({ url: "x", amount: "0" })), /amount/],
    ["https://a.example/post-only", () => as402(offer({ url: "x", ext: bazaarExtension("POST", { body: { type: "json", example: { a: 1 } } }) })), /describes POST/],
    ["https://a.example/bets", () => as402(offer({ url: "x", resource: { description: "Sports betting odds" } })), /gambling, betting/],
    ["https://a.example/garbage", () => new Response("{}", { status: 402, headers: { "payment-required": "%%%" } }), /no readable PAYMENT-REQUIRED|isn't an x402 v2/],
    ["https://a.example/down", () => { throw new Error("ECONNRESET"); }, /can't be reached/],
  ];
  for (const [url, res] of cases) {
    h.routes.set(url, res);
    assert.deepEqual(h.d.observe("acc1", paid(url), PAYER), { status: "processing" });
  }
  await h.d.tick();
  assert.equal(h.d.list({}).items.length, 0);
  const rows = h.store.listForAccount("acc1");
  for (const [url, , reason] of cases) {
    const row = rows.find((r) => r.resource === url)!;
    assert.equal(row.state, "failed", url); // never listed: one try, then it waits for another payment
    assert.match(row.probeError ?? "", reason, url);
  }
  // Failed rows don't use up the account's routes, and a new payment queues the route again
  assert.equal(h.store.countForAccount("acc1"), 0);
  h.routes.set("https://a.example/free", () => as402(offer({ url: "x", payTo: A2 })));
  assert.deepEqual(h.d.observe("acc1", paid("https://a.example/free"), PAYER), { status: "processing" });
  await h.d.tick();
  assert.deepEqual(h.d.list({}).items.map((i) => [i.resource, i.accepts[0]!.payTo]), [["https://a.example/free", A2]]);
});

test("a route that a stranger claimed first goes to the account that proved the payTo is its own", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "allotr-disc-")), "d.db");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE wallets (address TEXT PRIMARY KEY, account TEXT NOT NULL)");
  const store = new DiscoveryStore(path, { now: () => 1_800_000_000 });
  // Both have the address in their list of allowed payTos; only the seller has linked it as a wallet
  const d = createDiscovery({ store, network, now: () => 1_800_000_000, log: () => {}, payTos: () => [A1], fetch: async () => as402(offer({ url: URL1 })) });
  d.observe("stranger", paid(URL1), PAYER);
  await d.tick();
  assert.deepEqual(d.observe("seller", paid(URL1), PAYER), { status: "rejected", rejectedReason: "this route is listed for another account" });
  db.prepare("INSERT INTO wallets VALUES (?, ?)").run(A1.toLowerCase(), "seller");
  assert.equal(d.observe("seller", paid(URL1), PAYER)?.status, "success");
  assert.equal(store.find(URL1, "GET")?.account, "seller");
  assert.equal(d.observe("stranger", paid(URL1), PAYER)?.status, "rejected");
  store.close();
  db.close();
});

test("a payment through another account's key can't take over or take down a listed route", async () => {
  const h = setup();
  h.routes.set(URL1, () => as402(offer({ url: URL1 })));
  h.d.observe("acc1", paid(URL1), PAYER);
  await h.d.tick();

  const r = h.d.observe("acc2", paid(URL1, { payTo: B1 }), PAYER);
  assert.deepEqual(r, { status: "rejected", rejectedReason: "this route is listed for another account" });
  await h.d.tick();
  assert.equal(h.d.list({}).items.length, 1);
  assert.equal(h.store.listForAccount("acc2").length, 0);
  assert.equal(h.d.list({}).items[0]!.quality.l30DaysTotalCalls, 1); // the other account's call isn't counted either

  // A route that was put forward under the wrong account but never listed moves to the account it belongs to
  const url2 = "https://b.example/data";
  h.routes.set(url2, () => as402(offer({ url: url2, payTo: B1 })));
  h.d.observe("acc1", paid(url2), PAYER);
  await h.d.tick(); // fails for acc1: the payTo isn't theirs
  assert.deepEqual(h.d.observe("acc2", paid(url2, { payTo: B1 }), PAYER), { status: "processing" });
  await h.d.tick();
  assert.deepEqual(h.d.list({ payTo: B1 }).items.map((i) => i.resource), [url2]);
  assert.equal(h.store.listForAccount("acc1").some((x) => x.resource === url2), false);
});

test("a listed route is looked at again daily; three failures in a row take it off the list, a payment brings it back", async () => {
  const h = setup();
  let up = true;
  let price = "1000";
  h.routes.set(URL1, () => (up ? as402(offer({ url: URL1, amount: price })) : new Response("gone", { status: 404 })));
  h.d.observe("acc1", paid(URL1), PAYER);
  await h.d.tick();

  // Next day: the price changed, the listing follows the route
  price = "2500";
  h.advance(DAY + 1);
  assert.equal(await h.d.tick(), 1);
  assert.equal(h.d.list({}).items[0]!.accepts[0]!.amount, "2500");

  up = false;
  h.advance(DAY + 1);
  await h.d.tick(); // 1st failure: still listed (a bad day)
  assert.equal(h.d.list({}).items.length, 1);
  h.advance(3600 + 1);
  await h.d.tick(); // 2nd
  assert.equal(h.d.list({}).items.length, 1);
  h.advance(6 * 3600 + 1);
  await h.d.tick(); // 3rd: off the list
  assert.equal(h.d.list({}).items.length, 0);
  const row = h.store.listForAccount("acc1")[0]!;
  assert.equal(row.state, "failed");
  assert.match(row.probeError ?? "", /answered 404/);
  h.advance(10 * DAY);
  assert.equal(await h.d.tick(), 0); // not probed forever

  up = true;
  assert.deepEqual(h.d.observe("acc1", paid(URL1), PAYER), { status: "processing" });
  await h.d.tick();
  assert.equal(h.d.list({}).items.length, 1);
});

test("a route nobody paid for 30 days leaves the list and isn't probed; a payment lists it again after a fresh look", async () => {
  const h = setup();
  h.routes.set(URL1, () => as402(offer({ url: URL1 })));
  h.d.observe("acc1", paid(URL1), PAYER);
  await h.d.tick();
  h.advance(31 * DAY);
  assert.equal(h.d.list({}).items.length, 0);
  assert.equal(h.d.search({ query: "weather" }).resources.length, 0);
  const before = h.calls.length;
  assert.equal(await h.d.tick(), 0);
  assert.equal(h.calls.length, before);

  assert.deepEqual(h.d.observe("acc1", paid(URL1), PAYER), { status: "processing" });
  assert.equal(await h.d.tick(), 1);
  assert.equal(h.d.list({}).items.length, 1);
});

test("the seller can hide one route or all of them; hidden routes stay out of the list and the search", async () => {
  const h = setup();
  const url2 = "https://api.weather.example/v1/forecast";
  h.routes.set(URL1, () => as402(offer({ url: URL1 })));
  h.routes.set(url2, () => as402(offer({ url: url2 })));
  h.d.observe("acc1", paid(URL1), PAYER);
  h.d.observe("acc1", paid(url2), PAYER);
  await h.d.tick();
  assert.equal(h.d.list({}).items.length, 2);

  const id = h.store.find(URL1, "GET")!.id;
  assert.equal(h.store.setHidden("acc2", id, true), false); // not theirs
  assert.equal(h.store.setHidden("acc1", id, true), true);
  assert.deepEqual(h.d.list({}).items.map((i) => i.resource), [url2]);
  assert.deepEqual(h.d.search({ query: "weather" }).resources.map((i) => i.resource), [url2]);
  // Hidden survives the daily look and further payments
  h.d.observe("acc1", paid(URL1), PAYER);
  h.advance(DAY + 1);
  await h.d.tick();
  assert.deepEqual(h.d.list({}).items.map((i) => i.resource), [url2]);

  h.store.setAccountHidden("acc1", true);
  assert.equal(h.d.list({}).items.length, 0);
  h.store.setAccountHidden("acc1", false);
  h.store.setHidden("acc1", id, false);
  assert.equal(h.d.list({}).items.length, 2);
});

test("a dynamic route is listed once, under the seller's own template; a buyer's template is ignored", async () => {
  const h = setup();
  const base = "https://api.users.example";
  const ext = (id: string) => ({ ...bazaarExtension("GET", { query: {} }), routeTemplate: "/users/:userId", info: { input: { type: "http", method: "GET", pathParams: { userId: id } } } });
  const loose = { type: "object", properties: { input: { type: "object" } }, required: ["input"] };
  const route = (id: string) => () => as402(offer({ url: `${base}/users/${id}`, ext: { ...ext(id), schema: loose } }));
  h.routes.set(`${base}/users/1`, route("1"));
  h.routes.set(`${base}/users/2`, route("2"));

  // The buyer claims a different template: the catalog key still comes from the seller's 402
  h.d.observe("acc1", paid(`${base}/users/1`, { ext: { ...ext("1"), schema: loose, routeTemplate: "/:anything/:x" } }), PAYER);
  await h.d.tick();
  assert.deepEqual(h.d.list({}).items.map((i) => i.resource), [`${base}/users/:userId`]);

  // Another id of the same route: counted on the same listing, no new row, no new probe
  const probes = h.calls.length;
  assert.deepEqual(h.d.observe("acc1", paid(`${base}/users/2`, { ext: { ...ext("2"), schema: loose } }), PAYER2), { status: "success" });
  assert.equal(await h.d.tick(), 0);
  assert.equal(h.calls.length, probes);
  assert.equal(h.store.listForAccount("acc1").length, 1);
  assert.equal(h.d.list({}).items[0]!.quality.l30DaysUniquePayers, 2);
  // …and not for another account
  assert.equal(h.d.observe("acc2", paid(`${base}/users/3`, { ext: { ...ext("3"), schema: loose } }), PAYER)?.status, "rejected");

  // The daily look uses the concrete path that was paid
  h.advance(DAY + 1);
  assert.equal(await h.d.tick(), 1);
  assert.equal(h.calls.at(-1)!.url, `${base}/users/1`);
  assert.deepEqual(h.d.list({}).items.map((i) => i.resource), [`${base}/users/:userId`]);
});

test("POST routes are probed with an empty JSON body", async () => {
  const h = setup();
  const url = "https://api.llm.example/v1/complete";
  const ext = bazaarExtension("POST", { body: { type: "json", example: { prompt: "hi" } } });
  h.routes.set(url, () => as402(offer({ url, ext, resource: { serviceName: "Tiny LLM", tags: ["llm"], description: "Text completion" } })));
  h.d.observe("acc1", paid(url, { ext }), PAYER);
  await h.d.tick();
  assert.deepEqual(h.calls, [{ url, method: "POST", body: "{}" }]);
  assert.equal((h.d.list({}).items[0]!.extensions.bazaar.info as { input: { method: string } }).input.method, "POST");
});

test("search: every word must match; name and tags weigh more; filters that can't match return nothing", async () => {
  const h = setup();
  const mk = (url: string, resource: object, payTo = A1) => {
    h.routes.set(url, () => as402(offer({ url, payTo, resource })));
    h.d.observe("acc1", paid(url), PAYER);
  };
  mk("https://one.example/weather", { serviceName: "Weather Co", tags: ["weather"], description: "Current weather by city" });
  mk("https://two.example/news", { serviceName: "Daily News", tags: ["news"], description: "Headlines, including weather alerts" });
  mk("https://three.example/prices", { serviceName: "Coin Prices", tags: ["crypto", "price"], description: "Spot prices" }, A2);
  await h.d.tick();
  h.d.observe("acc1", paid("https://two.example/news"), PAYER2);

  const urls = (q: Record<string, string>) => h.d.search(q).resources.map((r) => r.resource);
  assert.deepEqual(urls({ query: "weather" }), ["https://one.example/weather", "https://two.example/news"]); // name/tag match first
  assert.deepEqual(urls({ query: "WEATHER current" }), ["https://one.example/weather"]);
  assert.deepEqual(urls({ query: "city" }).length, 3); // input names are searchable too
  assert.deepEqual(urls({ query: "three.example" }), ["https://three.example/prices"]);
  assert.deepEqual(urls({ query: "100%" }), []);
  assert.deepEqual(urls({ query: "a" }), []); // too short to search
  assert.deepEqual(urls({ query: "weather", network: "eip155:8453" }), []);
  assert.deepEqual(urls({ query: "weather", network: network.caip2, scheme: "exact", type: "http", extensions: "bazaar" }).length, 2);
  assert.deepEqual(urls({ query: "weather", scheme: "upto" }), []);
  assert.deepEqual(urls({ query: "price", payTo: A2 }), ["https://three.example/prices"]);
  assert.deepEqual(urls({ query: "price", payTo: A1 }), []);
  assert.deepEqual(urls({ query: "price", payTo: "nope" }), []);

  // Two routes of one seller share the name and tags: the one whose path says it comes first, however popular the other is
  mk("https://same.example/api/joke", { serviceName: "Demo API", tags: ["jokes", "sports"], description: "A joke" });
  mk("https://same.example/api/sports", { serviceName: "Demo API", tags: ["jokes", "sports"], description: "Scores" });
  await h.d.tick();
  h.d.observe("acc1", paid("https://same.example/api/joke"), PAYER2);
  assert.deepEqual(urls({ query: "sports" }), ["https://same.example/api/sports", "https://same.example/api/joke"]);

  const one = h.d.search({ query: "weather", limit: "1" });
  assert.equal(one.resources.length, 1);
  assert.equal(one.partialResults, true);

  assert.equal(h.d.list({ limit: "2" }).items.length, 2);
  assert.deepEqual(h.d.list({ limit: "2", offset: "4" }).items.length, 1);
  assert.equal(h.d.list({ payTo: A2 }).pagination.total, 1);
  assert.equal(h.d.list({ network: "eip155:1" }).pagination.total, 0);
});

test("an account can't hold more than its share of routes; old failed rows make room", async () => {
  const h = setup();
  for (let i = 0; i < MAX_ROUTES_PER_ACCOUNT; i++) assert.equal(h.d.observe("acc1", paid(`https://many.example/r${i}`), PAYER)?.status, "processing");
  const over = h.d.observe("acc1", paid("https://many.example/one-more"), PAYER);
  assert.match(over?.rejectedReason ?? "", /at most 200 routes/);
  assert.equal(h.d.observe("acc2", paid("https://other.example/r", { payTo: B1 }), PAYER)?.status, "processing"); // per account
  // None of them answers: all fail, the limit is free again, and at most 50 failed rows are kept
  while (await h.d.tick(50, 10)) { /* drain */ }
  assert.equal(h.store.countForAccount("acc1"), 0);
  assert.equal(h.d.observe("acc1", paid("https://many.example/one-more"), PAYER)?.status, "processing");
  assert.ok(h.store.listForAccount("acc1", 500).length <= 51);
});

// ── HTTP ─────────────────────────────────────────────────────────────────

function hosted() {
  const chain = new FakeChain();
  const facilitator = createFacilitator({ chain, writer: new FakeWriter(chain), store: new MemorySettlementStore(), networks, now: chainNow });
  const store = new BillingStore(":memory:");
  const internalKey = "k".repeat(40);
  const f = fixture();
  const billing = createBilling({
    store, receipt: async () => null, ethUsd: ethUsdSource({ fixed: 3_000_00000000n }), log: () => {},
    internal: { key: internalKey, payTo: [f.payTo] },
  });
  const { secret } = store.createKey("acc1", "test");
  store.addPayTo("acc1", f.payTo);
  const dstore = new DiscoveryStore(":memory:");
  const url = "https://api.weather.example/v1/weather";
  const discovery = createDiscovery({
    store: dstore, network, payTos: (a) => store.listPayTo(a), log: () => {},
    fetch: async () => as402(offer({ url, payTo: f.payTo })),
  });
  const app = createApp(facilitator, { billing, discovery });
  const settle = async (key: string, withExt = true) => {
    const req = await f.request();
    const body = { ...req, paymentPayload: { ...req.paymentPayload, resource: { url, description: "", mimeType: "" }, ...(withExt && { extensions: { bazaar: weatherExt() } }) } };
    return app.request("/settle", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify(body) });
  };
  return { app, discovery, dstore, settle, secret, internalKey, facilitator, url, f };
}
const sidechannel = (res: Response) => {
  const h = res.headers.get("extension-responses");
  return h ? JSON.parse(Buffer.from(h, "base64").toString("utf8")) : undefined;
};

test("HTTP: a keyed settlement with the extension answers EXTENSION-RESPONSES and the route shows up in /discovery", async () => {
  const h = hosted();
  assert.deepEqual(((await (await h.app.request("/supported")).json()) as { extensions: string[] }).extensions, ["bazaar"]);

  const first = await h.settle(h.secret);
  assert.equal(((await first.json()) as { success: boolean }).success, true);
  assert.deepEqual(sidechannel(first), { bazaar: { status: "processing" } });
  await h.discovery.tick();
  assert.deepEqual(sidechannel(await h.settle(h.secret)), { bazaar: { status: "success" } });
  // No extension in the payment → no header
  assert.equal((await h.settle(h.secret, false)).headers.get("extension-responses"), null);

  const list = await h.app.request("/discovery/resources");
  assert.equal(list.status, 200);
  assert.match(list.headers.get("cache-control") ?? "", /max-age=60/);
  const items = ((await list.json()) as { items: { resource: string; quality: { l30DaysTotalCalls: number } }[] }).items;
  assert.deepEqual(items.map((i) => [i.resource, i.quality.l30DaysTotalCalls]), [[h.url, 2]]);

  const found = (await (await h.app.request("/discovery/search?query=weather&limit=5")).json()) as { resources: { resource: string }[]; partialResults: boolean };
  assert.deepEqual(found.resources.map((r) => r.resource), [h.url]);
  assert.equal(found.partialResults, false);
  assert.equal((await h.app.request("/discovery/search")).status, 400);
  assert.equal((await h.app.request("/discovery/search?query=%20")).status, 400);
});

test("HTTP: our own internal key never puts a route forward; a failed settlement doesn't either", async () => {
  const h = hosted();
  const res = await h.settle(h.internalKey);
  assert.equal(((await res.json()) as { success: boolean }).success, true);
  assert.equal(res.headers.get("extension-responses"), null);
  assert.equal(h.dstore.listForAccount("_internal").length, 0);

  // A check that doesn't settle (wrong amount) leaves no trace
  const req = await h.f.request({ auth: { value: "1" } });
  const bad = await h.app.request("/settle", {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${h.secret}` },
    body: JSON.stringify({ ...req, paymentPayload: { ...req.paymentPayload, resource: { url: h.url }, extensions: { bazaar: weatherExt() } } }),
  });
  assert.equal(((await bad.json()) as { success: boolean }).success, false);
  assert.equal(bad.headers.get("extension-responses"), null);
  assert.equal(h.dstore.listForAccount("acc1").length, 0);
});

test("HTTP: the catalog has its own per-IP limit and doesn't exist without the fee layer", async () => {
  const chain = new FakeChain();
  const facilitator = createFacilitator({ chain, writer: new FakeWriter(chain), store: new MemorySettlementStore(), networks, now: chainNow });
  const discovery = createDiscovery({ store: new DiscoveryStore(":memory:"), network, payTos: () => [], log: () => {} });
  // Local mode (no billing): nobody is authenticated, so nothing could be attributed to a seller
  const local = createApp(facilitator, { discovery });
  assert.equal((await local.request("/discovery/resources")).status, 404);
  assert.deepEqual(((await (await local.request("/supported")).json()) as { extensions: string[] }).extensions, []);

  const billing = createBilling({ store: new BillingStore(":memory:"), receipt: async () => null, ethUsd: ethUsdSource({ fixed: 1n }), log: () => {} });
  const app = createApp(facilitator, { billing, discovery, limits: { clientIp: (r) => r.headers.get("x-ip") ?? "?", discoveryPerIpPerMinute: 2, perIpPerMinute: 1 } });
  const get = (ip: string) => app.request("/discovery/search?query=weather", { headers: { "x-ip": ip } });
  assert.equal((await get("1.1.1.1")).status, 200);
  assert.equal((await get("1.1.1.1")).status, 200);
  const third = await get("1.1.1.1");
  assert.equal(third.status, 429);
  assert.ok(Number(third.headers.get("retry-after")) > 0);
  assert.equal((await get("2.2.2.2")).status, 200);
  assert.deepEqual([(await get("2001:db8::1")).status, (await get("2001:db8::2")).status, (await get("2001:db8::3")).status], [200, 200, 429]);
  // …and it doesn't eat into /supported's bucket
  assert.equal((await app.request("/supported", { headers: { "x-ip": "1.1.1.1" } })).status, 200);
});

test("HTTP: all callers of the catalog together have a limit as well", async () => {
  const chain = new FakeChain();
  const facilitator = createFacilitator({ chain, writer: new FakeWriter(chain), store: new MemorySettlementStore(), networks, now: chainNow });
  const discovery = createDiscovery({ store: new DiscoveryStore(":memory:"), network, payTos: () => [], log: () => {} });
  const billing = createBilling({ store: new BillingStore(":memory:"), receipt: async () => null, ethUsd: ethUsdSource({ fixed: 1n }), log: () => {} });
  let t = 1_800_000_000_000;
  const app = createApp(facilitator, { billing, discovery, limits: { clientIp: (r) => r.headers.get("x-ip") ?? "?", discoveryPerSecond: 3, now: () => t } });
  const get = async (i: number) => (await app.request(i % 2 ? "/discovery/search?query=weather" : "/discovery/resources", { headers: { "x-ip": `10.0.0.${i}` } })).status;
  assert.deepEqual([await get(1), await get(2), await get(3), await get(4), await get(5), await get(6), await get(7)], [200, 200, 200, 200, 200, 200, 429]);
  assert.equal((await app.request("/supported", { headers: { "x-ip": "10.0.0.9" } })).status, 200);
  t += 1_000;
  for (let i = 0; i < 6; i++) await get(1); // its six of this minute, and more: from here on it only takes what is left over
  t += 1_000;
  for (let i = 0; i < 4; i++) await get(1);
  assert.equal(await get(1), 429);
  assert.equal(await get(8), 200);
});

test("the calls of a busy route aren't counted anew for each reader", async () => {
  const store = new DiscoveryStore(":memory:");
  let t = 1_800_000_000, calls = 99;
  const asked: number[][] = [];
  const row = { id: 7, resource: "https://a.example/x", updatedAt: t, lastPaid: t, listing: { amount: "1", payTo: PAYER } };
  Object.assign(store, { list: () => ({ rows: [row], total: 1 }), quality: (ids: number[]) => (asked.push(ids), new Map(ids.map((id) => [id, { calls, payers: 1, lastCalledAt: t }]))) });
  const d = createDiscovery({ store, network, payTos: () => [], log: () => {}, now: () => t });
  const shown = () => d.list({}).items[0]!.quality.l30DaysTotalCalls;
  assert.equal(shown(), 99);
  calls = 100;
  assert.equal(shown(), 100); // few calls: always counted
  calls = 200;
  assert.equal(shown(), 100);
  assert.deepEqual(asked, [[7], [7], []]);
  t += 300;
  assert.equal(shown(), 200);
});

test("store: the index keeps its own schema version next to the ledger's and refuses a newer one", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { DatabaseSync } = await import("node:sqlite");
  const dir = mkdtempSync(join(tmpdir(), "allotr-disc-"));
  try {
    const path = join(dir, "ledger.db");
    const ledger = new BillingStore(path);
    const s = new DiscoveryStore(path);
    s.seen({ account: "acc1", resource: URL1, origin: "https://api.weather.example", probeUrl: URL1, method: "GET" });
    s.close();
    ledger.close();
    const again = new DiscoveryStore(path); // reopening keeps the rows
    assert.equal(again.listForAccount("acc1").length, 1);
    again.deleteAccount("acc1");
    assert.equal(again.listForAccount("acc1").length, 0);
    again.close();
    const db = new DatabaseSync(path);
    assert.equal((db.prepare("SELECT value FROM fac_meta WHERE key = 'schema_version'").get() as { value: string }).value, "4"); // the ledger's own version is untouched
    db.prepare("UPDATE fac_meta SET value = '99' WHERE key = 'discovery_schema_version'").run();
    db.close();
    assert.throws(() => new DiscoveryStore(path), /discovery index schema version 99/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a route that also takes Circle Gateway payments is listed with its ordinary offer, whichever comes first", async () => {
  const h = setup();
  const o = offer({ url: URL1 });
  const gateway = { ...o.accepts[0]!, maxTimeoutSeconds: 604_900, extra: { name: "GatewayWalletBatched", version: "1", verifyingContract: network.gateway!.wallet } };
  h.routes.set(URL1, () => as402({ ...o, accepts: [gateway, ...o.accepts] }));
  h.d.observe("acc1", paid(URL1), PAYER);
  await h.d.tick();
  const [a] = h.d.list({}).items[0]!.accepts;
  assert.equal(a!.extra?.name, "USDC");
  assert.equal(a!.maxTimeoutSeconds, 60);
});

test("an API that goes off sale leaves the list at once, also when a probe is running; back on sale it is probed before it returns", () => {
  let t = 1_800_000_000;
  const store = new DiscoveryStore(":memory:", { now: () => t });
  const origin = "https://weather.sell.example";
  const add = (account: string, resource: string) => (store.seen({ account, resource, origin: new URL(resource).origin, probeUrl: resource, method: "GET" }) as { id: number }).id;
  const list = (id: number) => store.setListed(id, { payTo: A1, amount: "1000", info: {}, schema: {} }, "", t + DAY);
  const a = add("acc1", `${origin}/a`), other = add("acc1", "https://api.acc1.example/b"), never = add("acc1", `${origin}/never`);
  list(a);
  list(other);
  const shown = () => store.list({ limit: 10, offset: 0 }).rows.map((r) => r.resource).sort();
  store.takeDown("acc2", origin); // another account's change touches nothing
  assert.equal(shown().length, 2);
  store.takeDown("acc1", origin);
  assert.deepEqual(shown(), ["https://api.acc1.example/b"]);
  assert.match(store.get(a)!.probeError!, /answered 503 instead of 402/);
  list(a); // a probe that had started before
  assert.deepEqual(shown(), ["https://api.acc1.example/b"]);
  store.bringBack("acc1", origin, 30);
  assert.deepEqual([store.get(a)!.state, store.get(never)!.state], ["pending", "failed"]);
  assert.equal(store.due(10).length, 0);
  t += 30;
  assert.deepEqual(store.due(10).map((r) => r.id), [a]);
  list(a);
  assert.equal(shown().length, 2);
});
