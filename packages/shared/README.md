# @allotrxyz/shared

Shared building blocks of the Allotr libraries: the network registry (chain, USDC address and EIP-712 domain, SpendController deployment), x402 v2 types and error codes, RPC fallback transport, and a fetch that refuses private addresses.

Part of [Allotr](https://github.com/0xAlpErTunga/allotr): spending controls and payment infrastructure for AI agents, built on x402 (payments over HTTP 402) with USDC on Base.

```bash
npm install @allotrxyz/shared viem
```

Node 22 or newer, ES modules. The network is picked with `ALLOTR_NETWORK` (`base` or `base-sepolia`, the default).

You normally get this package as a dependency of the others. Subpaths: `@allotrxyz/shared/networks` (the registry alone) and `@allotrxyz/shared/net` (Node-only network helpers).

## Links

- Guide with examples: https://allotr.xyz/docs/developers
- All documentation: https://allotr.xyz/docs
- Source and issues: https://github.com/0xAlpErTunga/allotr
- Security reports: security@allotr.xyz

Apache-2.0.
