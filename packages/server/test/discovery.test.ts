// The x402 "bazaar" discovery extension in the 402 response (specs/extensions/bazaar.md).

import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { HEADERS, decodeHeader, encodeHeader, type PaymentRequired } from "@allotrxyz/shared";
import { createFacilitator, MemorySettlementStore } from "@allotrxyz/facilitator";
import { bazaarExtension, paymentMiddleware, type Routes } from "../src/index.ts";
import { FakeChain, FakeWriter, fixture, networks, now } from "../../facilitator/test/helpers.ts";
import { validate } from "./json-schema.ts";

const weather = {
  query: {
    city: { required: true, example: "istanbul", description: "City name", enum: ["istanbul", "ankara"] },
    days: { type: "integer" as const, example: 3 },
    units: { description: "c or f" },
  },
  output: { example: { city: "istanbul", tempC: 14 }, schema: { properties: { city: { type: "string" }, tempC: { type: "number" } }, required: ["city"] } },
};

test("a GET declaration has the spec's shape and its info validates against its own schema", () => {
  const ext = bazaarExtension("GET", weather);
  assert.deepEqual(ext.info, {
    input: { type: "http", method: "GET", queryParams: { city: "istanbul", days: 3 } },
    output: { type: "json", example: { city: "istanbul", tempC: 14 } },
  });
  const schema = ext.schema as { $schema: string; required: string[]; properties: { input: { properties: { method: unknown; queryParams: unknown }; required: string[]; additionalProperties: boolean } } };
  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.deepEqual(schema.required, ["input"]);
  assert.deepEqual(schema.properties.input.properties.method, { type: "string", enum: ["GET"] }); // narrowed like the official server extension
  assert.deepEqual(schema.properties.input.required, ["type", "method"]);
  assert.equal(schema.properties.input.additionalProperties, false);
  assert.deepEqual(schema.properties.input.properties.queryParams, {
    type: "object",
    properties: {
      city: { type: "string", description: "City name", enum: ["istanbul", "ankara"] },
      days: { type: "integer" },
      units: { type: "string", description: "c or f" },
    },
    required: ["city"],
  });
  assert.deepEqual(validate(ext.info, ext.schema), []);
});

test("a POST declaration carries bodyType and the body example; no declaration of output is fine", () => {
  const ext = bazaarExtension("post", { body: { type: "json", example: { q: "x402" }, schema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } } });
  assert.deepEqual(ext.info, { input: { type: "http", method: "POST", bodyType: "json", body: { q: "x402" } } });
  assert.deepEqual(validate(ext.info, ext.schema), []);
  assert.equal((ext.schema as { properties: Record<string, unknown> }).properties.output, undefined);
});

test("declarations catalogs would refuse throw", () => {
  assert.throws(() => bazaarExtension("GET", { query: { city: { required: true } } }), /needs an example/);
  assert.throws(() => bazaarExtension("GET", { query: { n: { type: "integer", example: "3" } } }), /isn't a integer/);
  assert.throws(() => bazaarExtension("GET", { query: { c: { enum: ["a"], example: "b" } } }), /enum/);
  assert.throws(() => bazaarExtension("GET", { body: { type: "json", example: {} } }), /query parameters, not a body/);
  assert.throws(() => bazaarExtension("POST", { query: {} }), /needs a body/);
  assert.throws(() => bazaarExtension("OPTIONS", {}), /can't be described/);
  assert.throws(() => bazaarExtension("POST", { body: { type: "json", example: {}, schema: { $ref: "https://evil.example/s.json" } } }), /same-document/);
  assert.throws(() => bazaarExtension("GET", { output: { example: { blob: "x".repeat(7000) } } }), /at most/);
});

function app(routes: Routes) {
  const a = new Hono();
  a.use(paymentMiddleware(
    { async verify() { return { isValid: true }; }, async settle() { return { success: true, transaction: `0x${"ab".repeat(32)}`, network: "eip155:84532" }; } },
    routes, { now },
  ));
  a.get("/w", (c) => c.json({ city: "istanbul", tempC: 14 }));
  a.get("/plain", (c) => c.json({ ok: true }));
  return a;
}

test("the 402 carries extensions.bazaar (header and body) and the service metadata on resource", async () => {
  const f = fixture();
  const payTo = f.payTo as `0x${string}`;
  const res = await app({
    "GET /w": { price: "0.01", payTo, description: "Weather", discovery: weather, service: { serviceName: "Example Weather", tags: ["weather"], iconUrl: "https://example.com/i.png" } },
  }).request("http://api.test/w");
  assert.equal(res.status, 402);
  const header = decodeHeader<PaymentRequired>(res.headers.get(HEADERS.paymentRequired)!);
  assert.deepEqual(header, await res.json());
  assert.deepEqual(header.extensions, { bazaar: bazaarExtension("GET", weather) });
  assert.deepEqual(header.resource, { url: "http://api.test/w", description: "Weather", mimeType: "application/json", serviceName: "Example Weather", tags: ["weather"], iconUrl: "https://example.com/i.png" });
});

test("a HEAD request announces the GET declaration (HEAD costs the same as GET)", async () => {
  const f = fixture();
  const res = await app({ "GET /w": { price: "0.01", payTo: f.payTo as `0x${string}`, discovery: weather } }).request("/w", { method: "HEAD" });
  assert.equal(res.status, 402);
  const pr = decodeHeader<PaymentRequired>(res.headers.get(HEADERS.paymentRequired)!);
  assert.equal((pr.extensions?.bazaar as { info: { input: { method: string } } }).info.input.method, "GET");
});

test("a route without a declaration gets exactly the old 402 (no extensions key)", async () => {
  const f = fixture();
  const res = await app({ "GET /plain": { price: "0.01", payTo: f.payTo as `0x${string}` } }).request("http://api.test/plain");
  const pr = decodeHeader<PaymentRequired>(res.headers.get(HEADERS.paymentRequired)!);
  assert.deepEqual(Object.keys(pr).sort(), ["accepts", "error", "resource", "x402Version"]);
  assert.deepEqual(Object.keys(pr.resource).sort(), ["mimeType", "url"]);
});

test("a bad declaration or bad service metadata fails when the middleware is created, naming the route", () => {
  const payTo = fixture().payTo as `0x${string}`;
  assert.throws(() => paymentMiddleware({} as never, { "GET /x": { price: "0.01", payTo, discovery: { query: { a: { required: true } } } } }), /route "GET \/x": discovery: required/);
  assert.throws(() => paymentMiddleware({} as never, { "GET /x": { price: "0.01", payTo, service: { serviceName: "\u0130stanbul" } } }), /printable ASCII/);
  assert.throws(() => paymentMiddleware({} as never, { "GET /x": { price: "0.01", payTo, service: { tags: ["a", "A"] } } }), /repeated/);
  for (const iconUrl of ["http://127.0.0.1/i.png", "https://localhost/i.png", "https://u:p@example.com/i.png", "data:image/png;base64,AA", "https://[::1]/i.png", "https://0x7f000001/i.png"])
    assert.throws(() => paymentMiddleware({} as never, { "GET /x": { price: "0.01", payTo, service: { iconUrl } } }), /iconUrl/, iconUrl);
});

test("a payment that echoes the extension and resource is verified and settled by our facilitator (unknown extensions pass)", async () => {
  const f = fixture();
  const chain = new FakeChain();
  const writer = new FakeWriter(chain);
  const facilitator = createFacilitator({ chain, writer, store: new MemorySettlementStore(), networks, now });
  const a = new Hono();
  a.use(paymentMiddleware(facilitator, { "GET /w": { price: "0.01", payTo: f.payTo as `0x${string}`, discovery: weather } }, { now }));
  a.get("/w", (c) => c.json({ city: "istanbul", tempC: 14 }));

  const offer = decodeHeader<PaymentRequired>((await a.request("http://api.test/w")).headers.get(HEADERS.paymentRequired)!);
  const req = await f.request();
  const payload = { ...req.paymentPayload, resource: offer.resource, extensions: offer.extensions };
  const res = await a.request("http://api.test/w", { headers: { [HEADERS.paymentSignature]: encodeHeader(payload) } });
  assert.equal(res.status, 200);
  assert.equal(writer.sent.length, 1);
});
