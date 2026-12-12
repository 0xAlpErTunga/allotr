// Sample paid API. The handlers know nothing about payment: they just do their job.
// Which endpoint costs how much and when it's charged is entirely in the middleware config.

import { Hono } from "hono";
import type { Address } from "viem";
import { paymentMiddleware, buildRequirements, type FacilitatorClient, type Routes } from "@allotrxyz/server";

const JOKES = [
  "Why are there no secrets on a blockchain? Because everyone writes everything down.",
  "Why did the smart contract go to therapy? It couldn't upgrade itself, it only had a proxy.",
  "When does gas get cheap? Right after you send your transaction.",
  "Why can you trust a facilitator? It has the check but not the pen.",
];

const QUOTES = [
  { text: "Code is law, but law is also code.", author: "anonymous" },
  { text: "Verify first, then trust.", author: "every security engineer" },
  { text: "Keep it simple; complexity is the enemy of security.", author: "cryptographers" },
];

// Fake weather data: so we don't depend on a real service.
const WEATHER: Record<string, { tempC: number; condition: string }> = {
  istanbul: { tempC: 14, condition: "partly cloudy" },
  ankara: { tempC: 8, condition: "clear" },
  izmir: { tempC: 18, condition: "sunny" },
};

// City names as people type them, in Turkish or English: "İstanbul", "ISTANBUL", "Istanbul" and "ıstanbul" are all "istanbul".
// (Turkish lowercasing alone turns an English capital I into the dotless ı; plain lowercasing leaves a combining dot after İ.)
export const foldCity = (s: string) => s.trim().replace(/[İIı]/g, "i").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

export function routesFor(payTo: Address): Routes {
  return {
    "GET /api/joke": { price: "0.001", payTo, description: "A random blockchain joke" },
    "GET /api/quote": { price: "0.005", payTo, description: "Quote of the day" },
    "GET /api/weather": { price: "0.01", payTo, description: "Weather for a city (?city=istanbul)" },
    // Think of it as an expensive job (e.g. an LLM call): charged first, then done.
    "GET /api/report": { price: "0.02", payTo, description: "Report for all cities (charged up front)", flow: "upfront" },
  };
}

/** `/.well-known/allotr.json`: proof for the Allotr seller directory (the domain receives money at these payTo addresses). */
export type WellKnown = { allotr: 1; account: string; payTo: Address[]; serviceName: string; description: string };

export function createServerApp(
  facilitator: FacilitatorClient,
  payTo: Address,
  opts: { log?: (m: string) => void; publicUrl?: string; wellKnown?: WellKnown } = {},
) {
  const app = new Hono();
  const routes = routesFor(payTo);

  if (opts.wellKnown) {
    const body = opts.wellKnown;
    app.get("/.well-known/allotr.json", (c) => c.json(body));
  }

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

  app.use(paymentMiddleware(facilitator, routes, { ...(opts.log ? { log: opts.log } : {}), ...(opts.publicUrl ? { publicUrl: opts.publicUrl } : {}) }));

  app.get("/api/joke", (c) => c.json({ joke: JOKES[Math.floor(Math.random() * JOKES.length)] }));
  app.get("/api/quote", (c) => c.json(QUOTES[Math.floor(Math.random() * QUOTES.length)]));

  app.get("/api/weather", (c) => {
    const city = foldCity(c.req.query("city") ?? "");
    const w = Object.hasOwn(WEATHER, city) ? WEATHER[city] : undefined; // "constructor" isn't a city
    // Unknown city → 404. In the "authorization" flow the agent is NOT charged in this case.
    if (!w) return c.json({ error: `city not found: ${city || "(empty)"}`, known: Object.keys(WEATHER) }, 404);
    return c.json({ city, ...w, source: "fake data" });
  });

  app.get("/api/report", (c) => c.json({ generatedAt: new Date().toISOString(), cities: WEATHER }));

  return app;
}
