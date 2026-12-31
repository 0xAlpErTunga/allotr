// Sample API helpers (no network).

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseUnits } from "viem";
import { HEADERS, decodeHeader, encodeHeader, type PaymentRequired } from "@allotrxyz/shared";
import { bazaarExtension } from "@allotrxyz/server";
import { createServerApp, foldCity, openApiFor, routesFor } from "../src/app.ts";
import { fixture } from "../../../packages/facilitator/test/helpers.ts";
import { validate } from "../../../packages/server/test/json-schema.ts";

test("city names match in Turkish and English spellings", () => {
  for (const s of ["istanbul", "Istanbul", "ISTANBUL", "İstanbul", "İSTANBUL", "ıstanbul", " istanbul "]) assert.equal(foldCity(s), "istanbul", s);
  for (const s of ["izmir", "Izmir", "İzmir", "IZMIR"]) assert.equal(foldCity(s), "izmir", s);
  assert.equal(foldCity("Ankara"), "ankara");
  assert.equal(foldCity(""), "");
});

test("openapi.json lists every paid endpoint with its price, input and a 402 response", () => {
  const routes = routesFor("0x000000000000000000000000000000000000dEaD");
  const doc = openApiFor(routes, { publicUrl: "https://demo.example" });
  assert.equal(doc.openapi, "3.1.0");
  assert.ok(doc.info.title && doc.info.version && doc.info["x-guidance"]);
  assert.deepEqual(doc.servers, [{ url: "https://demo.example" }]);
  assert.deepEqual(Object.keys(doc.paths).sort(), ["/api/joke", "/api/quote", "/api/report", "/api/weather"]);
  for (const [key, r] of Object.entries(routes)) {
    const op = doc.paths[key.split(" ")[1]!]!.get as { "x-payment-info": { price: { mode: string; currency: string; amount: string }; protocols: unknown[] }; responses: Record<string, unknown>; parameters: { name: string }[] };
    assert.deepEqual(op["x-payment-info"].price, { mode: "fixed", currency: "USD", amount: Number(r.price).toFixed(6) }, key);
    assert.deepEqual(op["x-payment-info"].protocols, [{ x402: {} }]);
    assert.ok(op.responses["402"] && op.responses["200"], key);
  }
  const weather = doc.paths["/api/weather"]!.get as { parameters: { name: string; in: string; required: boolean }[] };
  assert.deepEqual(weather.parameters.map((p) => [p.name, p.in, p.required]), [["city", "query", true]]);
  // Directories that read this document want an input on every paid operation: the others take an optional one.
  for (const [path, name] of [["/api/joke", "n"], ["/api/quote", "n"], ["/api/report", "city"]] as const) {
    const op = doc.paths[path]!.get as { parameters: { name: string; required: boolean }[] };
    assert.deepEqual(op.parameters.map((p) => [p.name, p.required]), [[name, false]], path);
  }
  assert.equal(openApiFor(routes).servers, undefined);
});

test("each paid route's 402 carries the bazaar declaration built from the same data as openapi.json", async () => {
  const payTo = "0x000000000000000000000000000000000000dEaD";
  const routes = routesFor(payTo);
  const app = createServerApp({ async verify() { return { isValid: true }; }, async settle() { throw new Error("unused"); } }, payTo, { publicUrl: "https://demo.example" });
  const doc = openApiFor(routes);
  for (const [key, r] of Object.entries(routes)) {
    const [method, path] = key.split(" ") as [string, string];
    const res = await app.request(`http://127.0.0.1${path}`);
    assert.equal(res.status, 402, key);
    const pr = decodeHeader<PaymentRequired>(res.headers.get(HEADERS.paymentRequired)!);
    const ext = pr.extensions?.bazaar as { info: Record<string, unknown>; schema: Record<string, unknown> };
    assert.deepEqual(ext, bazaarExtension(method, r.discovery!), key);
    assert.deepEqual(validate(ext.info, ext.schema), [], key);
    assert.equal(pr.resource.serviceName, "Allotr Demo API");
    // openapi.json names the same parameters with the same required flags
    const op = doc.paths[path]!.get as { parameters: { name: string; required: boolean }[] };
    assert.deepEqual(op.parameters.map((p) => [p.name, p.required]), Object.entries(r.discovery!.query ?? {}).map(([n, p]) => [n, p.required === true]), key);
  }
});

test("the declared output examples match what the handlers really return", async () => {
  const f = fixture();
  const routes = routesFor(f.payTo);
  const app = createServerApp({
    async verify() { return { isValid: true }; },
    async settle() { return { success: true, transaction: `0x${"ab".repeat(32)}`, network: "eip155:84532" }; },
  }, f.payTo);
  for (const [key, r] of Object.entries(routes)) {
    const path = key.split(" ")[1]!;
    const amount = parseUnits(r.price, 6).toString();
    const req = await f.request({ requirements: { amount, maxTimeoutSeconds: 120 }, auth: { value: amount, validBefore: String(Math.floor(Date.now() / 1000) + 60) } });
    const query = new URLSearchParams(Object.entries(r.discovery!.query ?? {}).flatMap(([n, p]) => (p.example === undefined ? [] : [[n, String(p.example)]]))).toString();
    const res = await app.request(`${path}${query ? `?${query}` : ""}`, { headers: { [HEADERS.paymentSignature]: encodeHeader(req.paymentPayload) } });
    assert.equal(res.status, 200, key);
    const body = await res.json();
    const out = r.discovery!.output!;
    assert.deepEqual(validate(body, out.schema!), [], key);
    assert.deepEqual(validate(out.example, out.schema!), [], key);
  }
});

test("upstream key: the sell proxy's calls are answered without a payment, everybody else's aren't; off by default", async () => {
  const { payTo } = fixture();
  const never = { async verify(): Promise<never> { throw new Error("unused"); }, async settle(): Promise<never> { throw new Error("unused"); } };
  const app = createServerApp(never, payTo, { upstreamKey: "a-long-enough-upstream-key" });
  assert.equal((await app.request("/api/joke", { headers: { "x-api-key": "a-long-enough-upstream-key" } })).status, 200);
  for (const key of ["", "a-long-enough-upstream-ke", "A-LONG-ENOUGH-UPSTREAM-KEY"]) assert.equal((await app.request("/api/joke", { headers: { "x-api-key": key } })).status, 402, key);
  assert.equal((await app.request("/api/joke")).status, 402);
  assert.equal((await createServerApp(never, payTo).request("/api/joke", { headers: { "x-api-key": "undefined" } })).status, 402);
});

test("every answer is only the word deneme, whatever ?n= says; an unknown city is still a 404", async () => {
  const { payTo } = fixture();
  const never = { async verify(): Promise<never> { throw new Error("unused"); }, async settle(): Promise<never> { throw new Error("unused"); } };
  const app = createServerApp(never, payTo, { upstreamKey: "a-long-enough-upstream-key" });
  const get = (path: string) => app.request(path, { headers: { "x-api-key": "a-long-enough-upstream-key" } });
  for (const q of ["", "?n=1", "?n=99", "?n=x"]) {
    assert.deepEqual(await (await get(`/api/joke${q}`)).json(), { joke: "deneme" }, q);
    assert.deepEqual(await (await get(`/api/quote${q}`)).json(), { text: "deneme", author: "deneme" }, q);
  }
  assert.deepEqual(await (await get("/api/weather?city=%C4%B0zmir")).json(), { city: "izmir", condition: "deneme" });
  for (const city of ["paris", "constructor", ""]) assert.equal((await get(`/api/weather?city=${city}`)).status, 404, city);
  const d = { condition: "deneme" };
  const cities = async (q: string) => ((await (await get(`/api/report${q}`)).json()) as { cities: unknown }).cities;
  assert.deepEqual(await cities(""), { istanbul: d, ankara: d, izmir: d });
  assert.deepEqual(await cities("?city=ankara"), { ankara: d });
  assert.deepEqual(await cities("?city=paris"), { istanbul: d, ankara: d, izmir: d });
});
