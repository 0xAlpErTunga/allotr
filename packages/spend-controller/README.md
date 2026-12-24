# @allotrxyz/spend-controller

TypeScript client for the SpendController contract: limited, revocable, hierarchical spending grants from a user's wallet to an agent. Contains the ABI, EIP-712 typed-data builders for every signed operation (viem and wagmi), top-up and refund senders, and the relay fee helpers.

Part of [Allotr](https://github.com/0xAlpErTunga/allotr): spending controls and payment infrastructure for AI agents, built on x402 (payments over HTTP 402) with USDC on Base.

```bash
npm install @allotrxyz/spend-controller viem
```

Node 22 or newer, ES modules. The network is picked with `ALLOTR_NETWORK` (`base` or `base-sepolia`, the default).

The contract holds no money and has no owner; its source and design notes are in [`contracts/`](https://github.com/0xAlpErTunga/allotr/tree/main/contracts) and [`docs/design/spend-controller.md`](https://github.com/0xAlpErTunga/allotr/blob/main/docs/design/spend-controller.md). Deployment addresses come from the network registry in `@allotrxyz/shared`.

## Links

- Guide with examples: https://allotr.xyz/docs/developers
- All documentation: https://allotr.xyz/docs
- Source and issues: https://github.com/0xAlpErTunga/allotr
- Security reports: security@allotr.xyz

Apache-2.0.
