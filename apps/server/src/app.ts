// Sample paid API. The handlers know nothing about payment: they just do their job.
// Which endpoint costs how much and when it's charged is entirely in the middleware config.

import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import type { Address } from "viem";
import { paymentMiddleware, buildRequirements, type DiscoveryConfig, type FacilitatorClient, type Routes, type ServiceMetadata } from "@allotrxyz/server";

// Every answer is this word ("test" in Turkish), so nobody takes the content for real data. The paths keep their old names.
const SAMPLE = "deneme";
const MEANING = `always "${SAMPLE}" ("test" in Turkish)`;

const CITIES = ["istanbul", "ankara", "izmir"];

// City names as people type them, in Turkish or English: "İstanbul", "ISTANBUL", "Istanbul" and "ıstanbul" are all "istanbul".
// (Turkish lowercasing alone turns an English capital I into the dotless ı; plain lowercasing leaves a combining dot after İ.)
export const foldCity = (s: string) => s.trim().replace(/[İIı]/g, "i").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

// What each endpoint takes and returns (the handlers below are the truth). One source for both the x402 "bazaar"
// discovery extension in the 402 and /openapi.json, so the two can't drift apart.
const DISCOVERY: Record<string, DiscoveryConfig> = {
  "GET /api/joke": {
    query: { n: { description: "Any number; the answer stays the same" } },
    output: { example: { joke: SAMPLE }, schema: { type: "object", properties: { joke: { type: "string" } }, required: ["joke"] } },
  },
  "GET /api/quote": {
    query: { n: { description: "Any number; the answer stays the same" } },
    output: { example: { text: SAMPLE, author: SAMPLE }, schema: { type: "object", properties: { text: { type: "string" }, author: { type: "string" } }, required: ["text", "author"] } },
  },
  "GET /api/weather": {
    query: { city: { required: true, example: "istanbul", description: "City name: istanbul, ankara or izmir" } },
    output: {
      example: { city: "istanbul", condition: SAMPLE },
      schema: { type: "object", properties: { city: { type: "string" }, condition: { type: "string" } }, required: ["city", "condition"] },
    },
  },
  "GET /api/report": {
    query: { city: { description: "Only this city (istanbul, ankara or izmir); all cities when omitted" } },
    output: {
      example: { generatedAt: "2026-12-01T09:00:00.000Z", cities: { istanbul: { condition: SAMPLE } } },
      schema: { type: "object", properties: { generatedAt: { type: "string" }, cities: { type: "object" } }, required: ["generatedAt", "cities"] },
    },
  },
};

// Shown by x402 catalogs next to each route (bazaar spec: printable ASCII, ≤ 32 characters).
const SERVICE: ServiceMetadata = { serviceName: "Allotr Demo API", tags: ["demo", "test", SAMPLE], iconUrl: "https://allotr.xyz/icon-512.png" };

/** `gateway`: the two cheapest endpoints can also be paid from a Circle Gateway balance (no transaction per payment). */
export function routesFor(payTo: Address, opts: { gateway?: boolean } = {}): Routes {
  const tiny = opts.gateway ? { gateway: true } : {};
  const route = (key: string, r: Omit<Routes[string], "payTo" | "discovery" | "service">) => ({ ...r, payTo, discovery: DISCOVERY[key], service: SERVICE });
  return {
    "GET /api/joke": route("GET /api/joke", { price: "0.001", description: `Test service 1, answer: ${MEANING}`, ...tiny }),
    "GET /api/quote": route("GET /api/quote", { price: "0.005", description: `Test service 2, answer: ${MEANING}`, ...tiny }),
    "GET /api/weather": route("GET /api/weather", { price: "0.01", description: `Test service 3, needs a city (?city=istanbul), answer: ${MEANING}` }),
    // Think of it as an expensive job (e.g. an LLM call): charged first, then done.
    "GET /api/report": route("GET /api/report", { price: "0.02", description: `Test service 4, charged up front, answer: ${MEANING}`, flow: "upfront" }),
  };
}

/**
 * `/openapi.json`: a machine-readable description of the paid endpoints, for x402 directories that
 * discover services from it. Each paid operation carries `x-payment-info` (price in decimal USD, protocol x402)
 * and a 402 response; the 402 the middleware returns stays the source of truth.
 */
export function openApiFor(routes: Routes, opts: { publicUrl?: string } = {}) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const [key, r] of Object.entries(routes)) {
    const [method, path] = key.split(" ") as [string, string];
    const query = Object.entries(r.discovery?.query ?? {});
    (paths[path] ??= {})[method.toLowerCase()] = {
      operationId: path.replace(/^\/api\//, "").replace(/[^a-z0-9]+/gi, "_"),
      summary: r.description,
      "x-payment-info": { price: { mode: "fixed", currency: "USD", amount: Number(r.price).toFixed(6) }, protocols: [{ x402: {} }] },
      parameters: query.map(([name, p]) => ({
        name, in: "query", required: p.required === true,
        ...(p.description ? { description: p.description } : {}),
        schema: { type: p.type ?? "string", ...(p.enum ? { enum: p.enum } : {}) },
        ...(p.example !== undefined ? { example: p.example } : {}),
      })),
      responses: {
        "200": { description: "Successful response", content: { "application/json": { schema: r.discovery?.output?.schema ?? { type: "object" } } } },
        "402": { description: "Payment Required" },
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "Allotr demo API",
      version: "1.0.0",
      description: `Sample paid API for trying x402 payments, paid per request in USDC. It sells no real data: the answer is ${MEANING}.`,
      "x-guidance": "Every endpoint is a GET that answers 402 until paid with x402 (USDC, exact scheme). /api/weather needs ?city= (istanbul, ankara or izmir). /api/joke and /api/quote take an optional ?n=, /api/report an optional ?city=. The answers hold no real data, only the word \"deneme\".",
      contact: { email: "hello@allotr.xyz" },
    },
    ...(opts.publicUrl ? { servers: [{ url: opts.publicUrl }] } : {}),
    paths,
  };
}

/** `/.well-known/allotr.json`: proof for the Allotr seller directory (the domain receives money at these payTo addresses). */
export type WellKnown = { allotr: 1; account: string; payTo: Address[]; serviceName: string; description: string };

export function createServerApp(
  facilitator: FacilitatorClient,
  payTo: Address,
  opts: { log?: (m: string) => void; publicUrl?: string; wellKnown?: WellKnown; gateway?: boolean; upstreamKey?: string } = {},
) {
  const app = new Hono();
  const routes = routesFor(payTo, { gateway: opts.gateway === true });

  if (opts.wellKnown) {
    const body = opts.wellKnown;
    app.get("/.well-known/allotr.json", (c) => c.json(body));
  }

  const openApi = openApiFor(routes, opts.publicUrl ? { publicUrl: opts.publicUrl } : {});
  app.get("/openapi.json", (c) => c.json(openApi));

  // Free catalog: which endpoint costs how much, with which flow. (Seed of a future discovery service.)
  app.get("/", (c) =>
    c.json({
      name: "Allotr sample paid API",
      endpoints: Object.entries(routes).map(([key, r]) => ({
        endpoint: key,
        price: `${r.price} USDC`,
        flow: r.flow ?? "authorization",
        description: r.description,
        accepts: buildRequirements(r),
      })),
    }),
  );

  const paid = paymentMiddleware(facilitator, routes, { ...(opts.log ? { log: opts.log } : {}), ...(opts.publicUrl ? { publicUrl: opts.publicUrl } : {}) });
  // With an upstream key the API also answers like an ordinary one with an API key: the sell proxy takes the payment in front of it.
  const digest = (v: string) => createHash("sha256").update(v).digest();
  const upstreamKey = opts.upstreamKey ? digest(opts.upstreamKey) : undefined;
  app.use(async (c, next) => {
    const key = c.req.header("x-api-key");
    return upstreamKey && key && timingSafeEqual(digest(key), upstreamKey) ? next() : paid(c, next);
  });

  app.get("/api/joke", (c) => c.json({ joke: SAMPLE }));
  app.get("/api/quote", (c) => c.json({ text: SAMPLE, author: SAMPLE }));

  app.get("/api/weather", (c) => {
    const city = foldCity(c.req.query("city") ?? "");
    // Unknown city → 404. In the "authorization" flow the agent is NOT charged in this case.
    if (!CITIES.includes(city)) return c.json({ error: `city not found: ${city || "(empty)"}`, known: CITIES }, 404);
    return c.json({ city, condition: SAMPLE });
  });

  // Charged up front, so an unknown ?city= still gets the full report.
  app.get("/api/report", (c) => {
    const city = foldCity(c.req.query("city") ?? "");
    const asked = CITIES.includes(city) ? [city] : CITIES;
    return c.json({ generatedAt: new Date().toISOString(), cities: Object.fromEntries(asked.map((name) => [name, { condition: SAMPLE }])) });
  });

  return app;
}
