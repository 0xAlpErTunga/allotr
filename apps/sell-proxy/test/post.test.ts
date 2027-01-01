// Selling an endpoint that takes POST: what of a buyer's body reaches the seller's API, what a payment covers, and that a listing from
// before POST could be sold stays exactly what it was.

import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiError, HEADERS, decodeHeader, type PaymentRequired } from "@allotrxyz/shared";
import { NOT_CHARGED_HEADER } from "../src/caller.ts";
import { exampleBody, exampleCall, MAX_BODY_BYTES, readBody } from "../src/inputs.ts";
import { discoveryOf, endpointsText, isListingRestricted, listingDigest, readListing, type Listing, type SellRoute } from "../src/listing.ts";
import { secretContext } from "../src/seal.ts";
import { createTry } from "../src/try.ts";
import { HOST, SECRET, SHOP, world, type World } from "./helpers.ts";

const PAY = "0x57b16fe9b9bf0bc47f85141ac37362fed2006996";
const param = (name: string, over: object = {}) => ({ name, description: "", required: false, example: "", ...over });
const ASK = {
  method: "POST", path: "/ask", upstreamPath: "/v1/chat", price: "0.02", description: "Answers a question",
  params: [
    param("question", { required: true, example: "How far is the moon?" }),
    param("detail", { type: "number", example: "2" }),
    param("sources", { type: "boolean" }),
    param("history", { type: "list", example: '[{"role": "user", "content": "Hi"}]' }),
    param("filter", { type: "object" }),
    param("model", { fixed: true, example: "small-1" }),
    param("max_tokens", { type: "number", fixed: true, example: "500" }),
  ],
};
const WEATHER = { path: "/weather", upstreamPath: "/api/weather", price: "0.01", description: "The weather in a city", params: [param("city", { required: true, example: "istanbul" })] };
const listing = (routes: unknown[]) => ({ routes }) as Partial<Listing>;
const read = (route: object, place: object = { in: "header", name: "X-Api-Key" }) =>
  readListing({ slug: "ask", name: "Ask", description: "Answers questions about space", payTo: PAY, place, routes: [route] }, HOST);
const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return e instanceof ApiError ? e.code : `not a coded error: ${(e as Error).message}`;
  }
  return "accepted";
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const run = (name: string, o: Parameters<typeof world>[0], fn: (w: World) => Promise<void>) =>
  test(name, async () => {
    const w = await world({ listing: listing([ASK, WEATHER]), upstream: async () => json({ answer: "384,400 km" }), ...o });
    try {
      await fn(w);
      for (const l of [...w.logs, ...w.problems]) for (const never of [SECRET, HOST, "moon", "small-1"]) assert.equal(l.includes(never), false, `log: ${l}`);
    } finally {
      await w.close();
    }
  });
const JSON_TYPE = { "content-type": "application/json" };

// ── The listing ─────────────────────────────────────────────────────────

test("a GET listing keeps the hash, the signed text and the key's place it had before POST could be sold", () => {
  const l = read({ ...WEATHER, method: "GET", params: [{ ...WEATHER.params[0], type: "number", fixed: true }] });
  assert.deepEqual(l.routes[0], WEATHER); // no method, and nothing of what only POST has
  assert.equal(listingDigest(l), "0xdeb16fd3044ce801e077c0e99ecea2ce6a011f26745947986e0a2c5c10df8aad");
  assert.equal(endpointsText(l), "GET /weather: 0.01 USDC");
  const at = { account: "a", api: "b", host: HOST, place: l.place, path: "/w", upstreamPath: "/v1/w" };
  assert.deepEqual(secretContext(at), ["upstream-secret", "a", "b", HOST, "header", "x-api-key", "", "/w", "/v1/w"]);
  assert.notDeepEqual(secretContext({ ...at, method: "POST" }), secretContext(at)); // a key given for GET isn't sent with POST
});

test("the signed hash covers the method, every type and every fixed value", () => {
  const p = param("a", { required: true, example: "1" });
  const post = (params: object[]) => listingDigest(read({ ...ASK, params }));
  const all = [listingDigest(read({ ...ASK, method: "GET", params: [p] })), post([p]), post([{ ...p, type: "number" }]), post([{ ...p, fixed: true }]), post([{ ...p, fixed: true, example: "2" }])];
  assert.equal(new Set(all).size, all.length);
  assert.equal(endpointsText(read(ASK)), "POST /ask: 0.02 USDC");
  const l = read(ASK);
  assert.equal(listingDigest(readListing(l, HOST)), listingDigest(l)); // one normal form
  assert.equal(l.routes[0]!.params[3]!.example, '[{"role":"user","content":"Hi"}]');
});

test("inputs of a POST endpoint: an example has to be of its type, a fixed value has to be there", () => {
  const one = (p: object) => code(() => read({ ...ASK, params: [param("a", p)] }));
  for (const p of [{ type: "number", example: "5" }, { type: "boolean", example: "false" }, { type: "list", example: '["x"]' }, { type: "object", example: '{\n"a": 1}' }, { example: "x".repeat(1000) }, { type: "list" }, { fixed: true, type: "list", example: "[]" }])
    assert.equal(one(p), "accepted", JSON.stringify(p));
  for (const p of [{ type: "number", example: "five" }, { type: "number", example: '"5"' }, { type: "boolean", example: "yes" }, { type: "list", example: "{}" }, { type: "object", example: "[1]" }, { type: "object", example: "null" }, { type: "list", example: "[]" }, { type: "number", example: "1e999" }, { type: "number", example: "12345678901234567890" }])
    assert.equal(one(p), "sell_input_example", JSON.stringify(p));
  for (const p of [{ fixed: true }, { required: true }, { example: "x".repeat(1001) }, { name: "__proto__" }]) assert.equal(one(p), "sell_param", JSON.stringify(p));
  assert.equal(code(() => read({ ...ASK, params: Array.from({ length: 10 }, (_, i) => param(`p${i}`, { example: "x".repeat(900) })) })), "sell_too_long"); // the 402 has to carry it
  // In the address the key's name can't be an input too; a body has no such clash
  const key = { in: "query", name: "key" };
  assert.equal(code(() => read({ ...ASK, params: [param("key")] }, key)), "accepted");
  assert.equal(code(() => read({ ...WEATHER, params: [param("key")] }, key)), "sell_param");
  // Rules can compare the answer with what the buyer wrote, not with a list or a fixed value
  const echo = (name: string) => code(() => read({ ...ASK, rules: [{ kind: "echo", at: "x", param: name }] }));
  assert.deepEqual(["question", "detail", "history", "model"].map(echo), ["accepted", "accepted", "sell_route_rules", "sell_route_rules"]);
  // What can't be sold here can't hide in a fixed value either
  assert.equal(isListingRestricted({ ...read(ASK), routes: [{ ...(ASK as unknown as SellRoute), params: [param("topic", { fixed: true, example: "casino" })] }] }), true);
});

test("a test call sends the examples and the fixed values, each as its type", () => {
  assert.equal(exampleBody(read(ASK).routes[0]!.params), '{"question":"How far is the moon?","detail":2,"history":[{"role":"user","content":"Hi"}],"model":"small-1","max_tokens":500}');
  assert.deepEqual(exampleCall(read(ASK).routes[0]!).query, [["question", "How far is the moon?"], ["detail", "2"]]);
  assert.deepEqual(exampleCall(read(WEATHER).routes[0]!), { query: [["city", "istanbul"]] });
});

test("the body that goes to the seller's API is written anew from what was recognized", () => {
  const r = read(ASK).routes[0]!;
  const ask = (v: unknown, paid = true) => readBody(new TextEncoder().encode(typeof v === "string" ? v : JSON.stringify(v)), r, paid);
  const sent = (v: unknown) => { const b = ask(v); assert.ok(typeof b !== "string", String(b)); return b.body; };
  assert.equal(sent({ detail: 3, question: "a\nb" }), '{"question":"a\\nb","detail":3,"model":"small-1","max_tokens":500}');
  assert.equal(sent('{"question":"first","question":"last"}'), '{"question":"last","model":"small-1","max_tokens":500}'); // two parsers can't read it differently
  assert.equal(sent({ question: "x", sources: false, detail: 0, history: [], filter: null }), '{"question":"x","detail":0,"sources":false,"history":[],"model":"small-1","max_tokens":500}');
  const refused: [unknown, RegExp][] = [
    ["not json", /isn't JSON/], ['{"question":"x"} {}', /isn't JSON/], ["[1]", /JSON object/], ["null", /JSON object/], ['"x"', /JSON object/],
    [{ question: "x", model: "huge-9" }, /unknown input/], [{ question: "x", max_tokens: 9e5 }, /unknown input/], [{ question: "x", Question: "y" }, /unknown input/],
    ['{"question":"x","__proto__":{"model":"huge-9"}}', /unknown input/], ['{"question":"x","constructor":1}', /unknown input/],
    [{}, /"question" is required/], [{ question: "" }, /"question" is required/], [{ question: null }, /"question" is required/], [{ detail: 1 }, /"question" is required/],
    [{ question: 5 }, /must be a text/], [{ question: ["x"] }, /must be a text/], [{ question: "x", detail: "2" }, /must be a number/], [{ question: "x", sources: "true" }, /true or false/],
    [{ question: "x", history: { 0: 1 } }, /must be a list/], [{ question: "x", filter: [1] }, /must be an object/],
    ['{"question":"x","detail":1e999}', /too large/], ['{"question":"x","detail":12345678901234567890}', /too large/], ['{"question":"x","history":[[12345678901234567890]]}', /too large/],
    [{ question: "a\u0000b" }, /characters/], ['{"question":"\\ud800"}', /characters/], [{ question: "x", filter: { "a\u001b": 1 } }, /characters/],
    ['{"question":"x","filter":{"a":[{"__proto__":{"admin":true}}]}}', /name that can't be sent/],
    [`{"question":"x","history":${"[".repeat(5000)}${"]".repeat(5000)}}`, /nested|isn't JSON/], [`{"question":"x","filter":${'{"a":'.repeat(12)}1${"}".repeat(12)}}`, /nested/],
  ];
  for (const [v, why] of refused) assert.match(String(ask(v)), why, JSON.stringify(v).slice(0, 80));
  assert.match(String(readBody(Uint8Array.from([0x7b, 0x22, 0xff, 0x22, 0x7d]), r, true)), /isn't JSON/);
  assert.match(String(ask(`{"question":"x","history":[${Array(3000).fill("1e15").join(",")}]}`)), /too large/); // small here, 16 digits each there
  // Asking for the price: nothing at all is fine, a request that can't be answered isn't
  assert.equal(typeof ask("", false), "object");
  assert.equal(typeof ask("{}", false), "object");
  assert.match(String(ask({ detail: 1 }, false)), /"question" is required/);
});

// ── The sale ───────────────────────────────────────────────────────────

run("a POST sale: the price, the payment, one call with the seller's own values, one charge", {}, async (w) => {
  const offer = await w.get("/ask", { method: "POST", body: "{}", headers: JSON_TYPE });
  assert.equal(offer.status, 402);
  const required = decodeHeader<PaymentRequired>(offer.headers.get(HEADERS.paymentRequired)!);
  assert.equal(required.accepts[0]!.amount, "20000");
  const bazaar = JSON.stringify(required.extensions);
  assert.match(bazaar, /"method":"POST","bodyType":"json","body":\{"question":"How far is the moon\?","detail":2/);
  for (const never of ["small-1", "max_tokens", "model", HOST, "v1/chat"]) assert.equal(JSON.stringify(required).includes(never), false, never);
  assert.equal((await w.get("/ask", { method: "POST" })).status, 402); // catalogs ask without a body too
  assert.equal(w.hits.length, 0);

  const res = await w.post("/ask", { question: "How far is the moon?", detail: 1 });
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await res.json(), { answer: "384,400 km" });
  assert.equal(w.settles(), 1);
  assert.equal(w.hits.length, 1);
  const hit = w.hits[0]!;
  assert.deepEqual([hit.method, hit.url, hit.body], ["POST", `https://${HOST}/v1/chat`, '{"question":"How far is the moon?","detail":1,"model":"small-1","max_tokens":500}']);
  assert.deepEqual([...hit.headers.keys()].sort(), ["accept", "content-type", "x-allotr-sell", "x-api-key"]);
  // The GET endpoint next to it is sold as always
  w.seller.fetch = async () => json({ temp: 21 });
  assert.equal((await w.buy("/weather?city=x")).status, 200);
  assert.equal(w.hits[1]!.method, "GET");
});

run("the seller's page tells how to send it, and nothing about the fixed values", {}, async (w) => {
  const text = await (await w.get("/")).text();
  const page = JSON.parse(text) as { endpoints: { method: string; send?: string; inputs: object[] }[] };
  assert.deepEqual(page.endpoints.map((e) => e.method), ["POST", "GET"]);
  assert.match(page.endpoints[0]!.send!, /JSON object in the body/);
  assert.deepEqual(page.endpoints[0]!.inputs[1], { name: "detail", type: "number", required: false, example: 2 });
  assert.deepEqual(page.endpoints[1]!.inputs, [{ name: "city", required: true, example: "istanbul" }]);
  assert.equal(/small-1|max_tokens|v1\/chat/.test(text), false);
});

run("refused before anything is verified, charged or sent on: the wrong method, type, size or place", {}, async (w) => {
  const good = JSON.stringify({ question: "x" });
  const header = await w.sign("/ask", {}, undefined, { method: "POST" });
  const pay = { [HEADERS.paymentSignature]: header };
  const before = w.asked.length;
  const cases: [string, RequestInit, number, string?][] = [
    ["/ask", {}, 405, "POST"], ["/ask", { method: "PUT", body: good, headers: JSON_TYPE }, 405, "POST"], ["/weather", { method: "POST", body: good, headers: JSON_TYPE }, 405, "GET"], ["/", { method: "POST" }, 405, "GET"],
    ["/ask", { method: "POST", body: good, headers: { "content-type": "text/plain", "content-length": "16" } }, 415], ["/ask", { method: "POST", body: "question=x", headers: { "content-type": "application/x-www-form-urlencoded", "content-length": "10" } }, 415],
    ["/ask", { method: "POST", body: JSON.stringify({ question: "x".repeat(MAX_BODY_BYTES) }), headers: JSON_TYPE }, 413],
    ["/ask?question=x", { method: "POST", body: good, headers: JSON_TYPE }, 400], ["/ask", { method: "POST", body: "{}", headers: JSON_TYPE }, 400], ["/ask", { method: "POST", body: '{"question":"x","model":"huge-9"}', headers: JSON_TYPE }, 400],
    ["/nothing", { method: "POST", body: good, headers: JSON_TYPE }, 404],
  ];
  for (const [path, init, status, allow] of cases) {
    const res = await w.get(path, { ...init, headers: { ...(init.headers as Record<string, string>), ...pay } });
    assert.equal(res.status, status, `${init.method} ${path}`);
    assert.equal(res.headers.get("allow"), allow ?? null);
    assert.equal(res.headers.get(NOT_CHARGED_HEADER), "1"); // our own agents don't count it as a seller who keeps the money
  }
  assert.equal(w.asked.length, before);
  assert.equal(w.hits.length, 0);
  assert.equal(w.untouched(), true);
  // The same payment is still good for a request that can be answered
  assert.equal((await w.get("/ask", { method: "POST", body: good, headers: { ...JSON_TYPE, ...pay } })).status, 200);
});

run("a payment for one endpoint doesn't buy another, and never a second answer", {}, async (w) => {
  const ask = { method: "POST", body: '{"question":"x"}', headers: JSON_TYPE };
  const cheap = await w.sign("/weather");
  assert.equal((await w.get("/ask", { ...ask, headers: { ...JSON_TYPE, [HEADERS.paymentSignature]: cheap } })).status, 402);
  assert.equal(w.hits.length, 0);
  const header = await w.sign("/ask", {}, undefined, ask);
  const paid = { ...ask, headers: { ...JSON_TYPE, [HEADERS.paymentSignature]: header } };
  const all = await Promise.all([1, 2, 3].map(() => w.get("/ask", paid)));
  assert.equal(all.filter((r) => r.status === 200).length, 1);
  assert.equal((await w.get("/ask", { ...paid, body: '{"question":"something else"}' })).status, 402);
  assert.equal(w.settles(), 1);
  assert.equal(w.hits.length, 1);
});

run("not charged: the seller's API refuses the input, fails or takes too long", {}, async (w) => {
  for (const [upstream, status] of [
    [async () => json({ error: "question too long" }, 422), 422], [async () => json({}, 500), 502], [async () => { throw new Error("timed out (12 s)"); }, 504], [async () => json({}, 401), 502], [async () => json({ sent: SECRET }), 502],
  ] as [() => Promise<Response>, number][]) {
    w.seller.fetch = upstream;
    const res = await w.post("/ask", { question: "x" });
    assert.equal(res.status, status);
    assert.equal(res.headers.get(NOT_CHARGED_HEADER), "1");
  }
  assert.equal(w.hits.length, 5); // a POST that failed isn't sent a second time by us
  assert.equal(w.settles(), 0);
  assert.equal(w.untouched(), true);
});

run("a stop while a buyer is still sending: the call isn't begun", {}, async (w) => {
  const header = await w.sign("/ask", {}, undefined, { method: "POST" });
  let finish = () => {};
  const slow = new ReadableStream<Uint8Array>({ start: (c) => { c.enqueue(new TextEncoder().encode('{"question":')); finish = () => (c.enqueue(new TextEncoder().encode('"x"}')), c.close()); } });
  const pending = w.app.fetch(new Request(`${SHOP}/ask`, { method: "POST", body: slow, duplex: "half", headers: { ...JSON_TYPE, [HEADERS.paymentSignature]: header } } as RequestInit), "203.0.113.7");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(w.app.open(), 0); // someone who only sends slowly holds nobody's place
  await w.app.drain(100);
  finish();
  assert.equal((await pending).status, 503);
  assert.equal(w.hits.length, 0);
  assert.equal(w.untouched(), true);
});

test("an answer that is still owed after a restart goes to whoever asks with the same body, not with another one", async () => {
  let lose = true;
  const w = await world({
    listing: listing([ASK]), upstream: async () => json({ answer: "384,400 km" }),
    facilitator: (real) => ({ ...real, verify: (r) => real.verify(r), settle: async (r) => { const a = await real.settle(r); if (lose) throw new Error("socket hang up"); return a; } }),
  });
  try {
    const ask = { method: "POST", body: '{"question":"x"}', headers: JSON_TYPE };
    const header = await w.sign("/ask", {}, undefined, ask);
    const paid = (body: string) => w.get("/ask", { ...ask, body, headers: { ...JSON_TYPE, [HEADERS.paymentSignature]: header } });
    assert.equal((await paid(ask.body)).status, 502); // the money went out, the answer didn't
    // A request that's refused at the door must not say that this payment is still good
    const refused = await paid("{}");
    assert.equal(refused.status, 400);
    assert.equal(refused.headers.has(NOT_CHARGED_HEADER), false);
    assert.doesNotMatch(await refused.text(), /nothing was charged/);
    w.restart();
    lose = false;
    const other = await paid('{"question":"y"}');
    assert.notEqual(other.status, 200);
    // The seller has changed a fixed value and the order meanwhile: it is still the same request
    const r = w.api.routes[0]!;
    w.feed.now = { version: "2", apis: [{ ...w.api, routes: [{ ...r, params: r.params.map((p) => (p.name === "model" ? { ...p, example: "small-2" } : p)).reverse() }] }] };
    await w.config.refresh();
    const again = await paid('{ "question" : "x" }');
    assert.equal(again.status, 200, await again.clone().text());
    assert.equal(w.writer.sent.length, 1);
  } finally {
    await w.close();
  }
});

run("rules compare the answer with what the buyer wrote", { listing: listing([{ ...ASK, rules: [{ kind: "echo", at: "about", param: "question" }] }]) }, async (w) => {
  w.seller.fetch = async () => json({ about: "Mars", answer: "2 moons" });
  const res = await w.post("/ask", { question: "Venus" });
  assert.equal(res.status, 502);
  assert.match(await res.text(), /about something else/);
  assert.equal((await w.post("/ask", { question: "Mars" })).status, 200);
});

run("unpaid asks with a body count like all others", { limits: { asksPerIp: 2 } }, async (w) => {
  const ask = () => w.get("/ask", { method: "POST", body: "[broken", headers: JSON_TYPE });
  assert.deepEqual([(await ask()).status, (await ask()).status, (await ask()).status], [400, 400, 429]);
});

run("paid requests with a broken body are read, so they are counted; one that breaks off is no alarm", { limits: { badPerIp: 3 } }, async (w) => {
  const pay = { [HEADERS.paymentSignature]: await w.sign("/ask", {}, undefined, { method: "POST" }) };
  const broken = () => w.get("/ask", { method: "POST", body: "[broken", headers: { ...JSON_TYPE, ...pay } });
  assert.deepEqual([(await broken()).status, (await broken()).status, (await broken()).status, (await broken()).status], [400, 400, 400, 429]);
  const cut = new ReadableStream<Uint8Array>({ start: (c) => (c.enqueue(new TextEncoder().encode('{"q')), c.error(new Error("aborted"))) });
  const res = await w.app.fetch(new Request(`${SHOP}/ask`, { method: "POST", body: cut, duplex: "half", headers: JSON_TYPE } as RequestInit), "203.0.113.8");
  assert.equal(res.status, 413);
  assert.equal(w.logs.some((l) => l.startsWith("!!!")), false);
});

run("the key of a listing that became POST without being given again doesn't open, so nothing is sold", { seal: (a) => ({ ...a, routes: a.routes.map((r) => ({ ...r, method: "POST" as const })) }), listing: listing([WEATHER]) }, async (w) => {
  assert.equal((await w.get("/weather", { method: "POST" })).status, 503);
  assert.equal(w.hits.length, 0);
});

test("an admin's try with a body is a POST, and the key opens only for what it was sealed for", async () => {
  const seen: RequestInit[] = [];
  const opened: unknown[] = [];
  const tryOut = createTry({ key: "k".repeat(40), open: (r) => (opened.push(r.body), SECRET), upstream: async (_u, init) => (seen.push(init), json({ a: 1 })) });
  const ask = (over: object) => tryOut(new Request("http://127.0.0.1/internal/try", { method: "POST", headers: { authorization: `Bearer ${"k".repeat(40)}` }, body: JSON.stringify({ account: "a", api: "b", host: HOST, place: { in: "header", name: "X-Api-Key" }, path: "/ask", upstreamPath: "/v1/chat", secret: "s", query: [], ...over }) }));
  assert.deepEqual(await (await ask({ body: '{"question":"x"}' }))!.json(), { ok: true, text: '{"a":1}', cut: false });
  await ask({});
  assert.deepEqual(seen.map((i) => [i.method, i.body]), [["POST", '{"question":"x"}'], ["GET", undefined]]);
});

test("what catalogs read describes only what a buyer may send", () => {
  const d = discoveryOf(read(ASK).routes[0]!).body!;
  assert.deepEqual(d.example, { question: "How far is the moon?", detail: 2, history: [{ role: "user", content: "Hi" }] });
  assert.deepEqual(d.schema, {
    type: "object", required: ["question"], additionalProperties: false,
    properties: { question: { type: "string" }, detail: { type: "number" }, sources: { type: "boolean" }, history: { type: "array" }, filter: { type: "object" } },
  });
});
