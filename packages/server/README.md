# @allotrxyz/server

Makes an HTTP API paid with x402: answers `402 Payment Required` with the price, verifies the payment through a facilitator and settles it once your handler has succeeded. The core is framework-independent; a Hono middleware is included.

Part of [Allotr](https://github.com/0xAlpErTunga/allotr): spending controls and payment infrastructure for AI agents, built on x402 (payments over HTTP 402) with USDC on Base.

```bash
npm install @allotrxyz/server hono viem
```

Node 22 or newer, ES modules. The network is picked with `ALLOTR_NETWORK` (`base` or `base-sepolia`, the default).

`paymentMiddleware(facilitator, routes)` takes a facilitator client (`httpFacilitator(url, { apiKey })` for a hosted one, or an embedded `@allotrxyz/facilitator`) and a table of priced routes. A working paid API is in [`apps/server`](https://github.com/0xAlpErTunga/allotr/tree/main/apps/server); the seller guide is at https://allotr.xyz/docs/sellers.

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

- Documentation: https://allotr.xyz/docs
- Source and issues: https://github.com/0xAlpErTunga/allotr
- Security reports: security@allotr.xyz

Apache-2.0.
