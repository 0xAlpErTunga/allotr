# @allotrxyz/client

An x402 client for agents. It catches a `402 Payment Required`, checks the price against your spending policy, signs an EIP-3009 USDC authorization and retries the request. The budget is reserved before signing, so an agent can't spend past its limit.

Part of [Allotr](https://github.com/0xAlpErTunga/allotr): spending controls and payment infrastructure for AI agents, built on x402 (payments over HTTP 402) with USDC on Base.

```bash
npm install @allotrxyz/client viem
```

Node 22 or newer, ES modules. The network is picked with `ALLOTR_NETWORK` (`base` or `base-sepolia`, the default).

```ts
import { privateKeyToAccount } from "viem/accounts";
import { createPaidFetch, usdc, USDC_ASSET } from "@allotrxyz/client";

const paidFetch = createPaidFetch({
  signer: privateKeyToAccount(process.env.AGENT_PRIVATE_KEY as `0x${string}`),
  policy: {
    assets: [USDC_ASSET],                              // which token on which network may be spent
    maxPerRequest: usdc("0.05"),                       // refuse anything pricier
    budget: { limit: usdc("1"), window: "total" },     // and stop at 1 USDC overall
  },
});

const res = await paidFetch("https://demo.allotr.xyz/api/joke");
console.log(await res.json());
```

Also in the package: a blocklist for sellers that take payment without delivering, an approval hook for large payments, and an optional spending wallet that is topped up from a wallet grant. A complete agent is in [`apps/agent`](https://github.com/0xAlpErTunga/allotr/tree/main/apps/agent).

## Links

- Guide with examples: https://allotr.xyz/docs/developers
- All documentation: https://allotr.xyz/docs
- Source and issues: https://github.com/0xAlpErTunga/allotr
- Security reports: security@allotr.xyz

Apache-2.0.
