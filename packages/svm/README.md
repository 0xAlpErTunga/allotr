# @allotrxyz/svm

The Solana side of x402 `exact` payments: address and base58 handling, a strict transaction decoder, instruction builders and parsers for a USDC payment, token account derivation, and an RPC client with fallback URLs. Used by `@allotrxyz/facilitator`.

Part of [Allotr](https://github.com/0xAlpErTunga/allotr): spending controls and payment infrastructure for AI agents, built on x402 (payments over HTTP 402).

```bash
npm install @allotrxyz/svm viem
```

Node 22 or newer, ES modules. Solana addresses are case-sensitive: they have a type of their own (`SolAddress`), which no EVM `Address` fits into.

The decoder accepts only what a payment needs (legacy and version 0 messages, at most 1,232 bytes, one possible encoding for every transaction) and refuses everything else, so what was checked is exactly what gets signed.

## Links

- All documentation: https://allotr.xyz/docs
- Source and issues: https://github.com/0xAlpErTunga/allotr
- Security reports: security@allotr.xyz

Apache-2.0.
