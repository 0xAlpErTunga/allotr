# @allotrxyz/facilitator

The verification and settlement core of an x402 v2 facilitator for the `exact` scheme (EIP-3009 USDC transfers). It has no HTTP layer and reaches the chain and its store through small interfaces, so it runs embedded in a server or behind your own endpoints.

Part of [Allotr](https://github.com/0xAlpErTunga/allotr): spending controls and payment infrastructure for AI agents, built on x402 (payments over HTTP 402) with USDC on Base.

```bash
npm install @allotrxyz/facilitator viem
```

Node 22 or newer, ES modules. The network is picked with `ALLOTR_NETWORK` (`base` or `base-sepolia`, the default).

`@allotrxyz/facilitator/svm` adds one Solana network (`exact` with USDC; the buyer signs, the facilitator's wallet pays the network fee): pass `createSvmFacilitator(…)` as `svm`. Without it nothing of Solana is loaded.

`@allotrxyz/facilitator/node` adds a SQLite settlement store (`node:sqlite`, Node 24+). The HTTP service built on this core (`/verify`, `/settle`, `/supported`) is in [`apps/facilitator`](https://github.com/0xAlpErTunga/allotr/tree/main/apps/facilitator).

## Links

- Guide with examples: https://allotr.xyz/docs/developers
- All documentation: https://allotr.xyz/docs
- Source and issues: https://github.com/0xAlpErTunga/allotr
- Security reports: security@allotr.xyz

Apache-2.0.
