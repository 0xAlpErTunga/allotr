# @allotrxyz/server

Makes an HTTP API paid with x402: answers `402 Payment Required` with the price, verifies the payment through a facilitator and settles it once your handler has succeeded. The core is framework-independent; a Hono middleware is included.

Part of [Allotr](https://github.com/0xAlpErTunga/allotr): spending controls and payment infrastructure for AI agents, built on x402 (payments over HTTP 402) with USDC on Base.

```bash
npm install @allotrxyz/server hono viem
```

Node 22 or newer, ES modules. The network is picked with `ALLOTR_NETWORK` (`base` or `base-sepolia`, the default).

`paymentMiddleware(facilitator, routes)` takes a facilitator client (`httpFacilitator(url, { apiKey })` for a hosted one, or an embedded `@allotrxyz/facilitator`) and a table of priced routes. A working paid API is in [`apps/server`](https://github.com/0xAlpErTunga/allotr/tree/main/apps/server); the seller guide is at https://allotr.xyz/docs/sellers.

```ts
import { Hono } from "hono";
import { paymentMiddleware, httpFacilitator } from "@allotrxyz/server";

const facilitator = httpFacilitator("https://facilitator.allotr.xyz", { apiKey: process.env.ALLOTR_FACILITATOR_KEY });

const app = new Hono();
app.use(
  paymentMiddleware(facilitator, {
    "GET /api/data": { price: "0.01", payTo: "0xYOUR_WALLET", description: "Example paid data" },
  }),
);
app.get("/api/data", (c) => c.json({ ok: true }));
```

A route is written as `"GET /path"`, with the exact path from the root of the app. Parameters (`/users/:id`) and wildcards (`/files/*`) are not supported: such a route throws when the middleware is created, because it would never be charged. Give each paid path its own handler. If a handler with a parameter also answers paths that aren't listed, those are free.

The payment is verified, your handler runs, and the payment settles only if the handler succeeded. The API key comes from the [Allotr panel](https://app.allotr.xyz/app/); with an embedded facilitator you need none: [example](https://allotr.xyz/docs/developers#a-paid-api-with-its-own-facilitator).

## Discovery (optional)

A route can carry the x402 `bazaar` discovery extension, so x402 catalogs know how to call it. Add `discovery` (query parameters or a body, with examples, and the response) and, if you like, `service` (name, tags, icon) to the route; the 402 then includes `extensions.bazaar` as the x402 spec describes. A declaration catalogs would refuse throws when the middleware is created.

```ts
"GET /api/weather": {
  price: "0.01", payTo: SELLER, description: "Weather for a city",
  discovery: {
    query: { city: { required: true, example: "istanbul", description: "City name" } },
    output: { example: { city: "istanbul", tempC: 14 } },
  },
  service: { serviceName: "Example Weather", tags: ["weather"] },
},
```

Catalogs index a route when a facilitator that runs a discovery index settles a payment for it; with other facilitators the extension is simply passed along. The Allotr facilitator runs one (`GET /discovery/search`, `/discovery/resources`): see [Get found by agents](https://allotr.xyz/docs/sellers/#get-found-by-agents).

## Links

- Guide with examples: https://allotr.xyz/docs/developers
- All documentation: https://allotr.xyz/docs
- Source and issues: https://github.com/0xAlpErTunga/allotr
- Security reports: security@allotr.xyz

Apache-2.0.
