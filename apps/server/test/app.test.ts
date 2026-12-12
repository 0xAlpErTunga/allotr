// Sample API helpers (no network).

import { test } from "node:test";
import assert from "node:assert/strict";
import { foldCity, openApiFor, routesFor } from "../src/app.ts";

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
