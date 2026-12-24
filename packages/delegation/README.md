# @allotrxyz/delegation

Optional adapters that fund an agent through other wallets' own permission systems instead of the SpendController contract: MetaMask delegations (EIP-7702 account upgrade, ERC-7710 delegation chain) and Coinbase Spend Permissions (`@allotrxyz/delegation/coinbase`).

Part of [Allotr](https://github.com/0xAlpErTunga/allotr): spending controls and payment infrastructure for AI agents, built on x402 (payments over HTTP 402) with USDC on Base.

```bash
npm install @allotrxyz/delegation viem
```

Node 22 or newer, ES modules. The network is picked with `ALLOTR_NETWORK` (`base` or `base-sepolia`, the default).

Most integrations want `@allotrxyz/spend-controller`, which works with any wallet. Command-line demos of this package are in [`scripts/`](https://github.com/0xAlpErTunga/allotr/tree/main/scripts) (`delegation-demo.ts`, `topup-demo.ts`).

## Links

- Guide with examples: https://allotr.xyz/docs/developers
- All documentation: https://allotr.xyz/docs
- Source and issues: https://github.com/0xAlpErTunga/allotr
- Security reports: security@allotr.xyz

Apache-2.0.
