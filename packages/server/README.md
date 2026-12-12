# @allotrxyz/server

Makes an HTTP API paid with x402: answers `402 Payment Required` with the price, verifies the payment through a facilitator and settles it once your handler has succeeded. The core is framework-independent; a Hono middleware is included.

Part of [Allotr](https://github.com/0xAlpErTunga/allotr): spending controls and payment infrastructure for AI agents, built on x402 (payments over HTTP 402) with USDC on Base.

```bash
npm install @allotrxyz/server hono viem
```

Node 22 or newer, ES modules. The network is picked with `ALLOTR_NETWORK` (`base` or `base-sepolia`, the default).

`paymentMiddleware(facilitator, routes)` takes a facilitator client (`httpFacilitator(url, { apiKey })` for a hosted one, or an embedded `@allotrxyz/facilitator`) and a table of priced routes. A working paid API is in [`apps/server`](https://github.com/0xAlpErTunga/allotr/tree/main/apps/server); the seller guide is at https://allotr.xyz/docs/sellers.

## Links

- Documentation: https://allotr.xyz/docs
- Source and issues: https://github.com/0xAlpErTunga/allotr
- Security reports: security@allotr.xyz

Apache-2.0.
