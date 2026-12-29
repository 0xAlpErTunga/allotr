---
title: "Developers: the open source packages"
description: "Use the x402 client, server middleware, facilitator core and contract SDK in your own code, without an Allotr account."
---

The parts of Allotr that sign, check and settle payments are open source packages on npm. You can use them in your own code
**without an Allotr account**: your keys stay with you, and nothing calls our servers unless you choose our facilitator or
relay. The license is Apache-2.0.

| Package | What it does |
|---|---|
| [`@allotrxyz/client`](https://www.npmjs.com/package/@allotrxyz/client) | for agents: pays 402 responses within limits you set (budget, price cap, approval, blocklist) |
| [`@allotrxyz/server`](https://www.npmjs.com/package/@allotrxyz/server) | for APIs: charges for an endpoint (Hono middleware) |
| [`@allotrxyz/facilitator`](https://www.npmjs.com/package/@allotrxyz/facilitator) | for APIs: verifies and settles payments in your own process |
| [`@allotrxyz/spend-controller`](https://www.npmjs.com/package/@allotrxyz/spend-controller) | reads and signs for the [SpendController contract](/docs/spend-controller) |
| [`@allotrxyz/delegation`](https://www.npmjs.com/package/@allotrxyz/delegation) | optional adapters for MetaMask delegations and Coinbase spend permissions |
| [`@allotrxyz/shared`](https://www.npmjs.com/package/@allotrxyz/shared) | what the others share: networks, USDC addresses, x402 types |

The packages are ES modules for Node 22 or newer. They work on one network per process, chosen with the `ALLOTR_NETWORK`
environment variable: `base`, or `base-sepolia` (the default) for test USDC. Set it before the process starts.

> The packages are at version 0.1, so details may still change between versions. Pin the version you use.

---

## Which one do I need?

- **I want my AI tool to pay for APIs:** you don't need a package. Connect the [hosted MCP server](/docs/agents).
- **I'm writing my own agent and it holds its own key:** `@allotrxyz/client`.
- **I sell an API:** `@allotrxyz/server` with a facilitator, or the official x402 packages. See the
  [seller guide](/docs/sellers).
- **I don't want to depend on a hosted facilitator:** `@allotrxyz/facilitator`, inside your server.

---

## An agent with its own wallet

```bash
npm install @allotrxyz/client viem
```

```ts
import { privateKeyToAccount } from "viem/accounts";
import { createPaidFetch, PolicyRejectedError, usdc, USDC_ASSET } from "@allotrxyz/client";
import { JsonFileLedgerStore } from "@allotrxyz/client/node";

const paidFetch = createPaidFetch({
  signer: privateKeyToAccount(process.env.AGENT_PRIVATE_KEY as `0x${string}`),
  policy: {
    assets: [USDC_ASSET],
    maxPerRequest: usdc("0.05"),
    budget: { limit: usdc("1"), window: "24h" },
    confirmAbove: { threshold: usdc("0.02"), confirm: ({ url, amount }) => askSomeone(url, amount) },
  },
  ledgerStore: new JsonFileLedgerStore("data/ledger.json"),
});

try {
  const res = await paidFetch("https://demo.allotr.xyz/api/joke");
  console.log(await res.json());
} catch (e) {
  if (e instanceof PolicyRejectedError) console.log("not paid:", e.message);
  else throw e;
}

// Your own way of asking; anything but true means "don't pay".
async function askSomeone(url: string, amount: bigint) {
  return false;
}
```

Keep only a small amount of USDC at the agent's address: here the limits live in your program, not on-chain. No ETH is
needed; the seller's facilitator pays the gas.

**Policy**

| Option | What it does |
|---|---|
| `assets` | the tokens and networks that may be spent (required) |
| `maxPerRequest` | the most a single payment can be |
| `budget` | the most that can be spent in total (`"total"`) or in the last 24 hours (`"24h"`) |
| `confirmAbove` | asks your function before a payment above the threshold |
| `allowedHosts`, `allowedPayTo` | allows payments only to these sites or addresses |
| `maxValiditySeconds` | how long a signed payment stays valid (default 120) |

**Good to know**

- **The budget is set aside before signing.** If the seller doesn't confirm the payment, the amount stays set aside until the
  signature expires, because the seller could still use it. `paidFetch.reconcile()` then checks the chain and frees it. It
  needs a chain reader; see below.
- **The ledger is in memory by default.** With a file store, as above, the budget survives a restart.
- **Redirects aren't followed,** so a signature can't be passed on to another site.
- **Sellers that take payment without delivering** end up on a blocklist (`paidFetch.blocklist`): two strikes within 7 days
  ban them for 24 hours, then 7 days, then permanently.

To check payments on-chain, pass two functions built from a viem client:

```ts
import { createPublicClient, http, type Chain } from "viem";
import { base } from "viem/chains";
import { viemAuthorizationChecker, viemSettlementVerifier } from "@allotrxyz/client";

const chain = createPublicClient({ chain: base as Chain, transport: http() });
const checks = {
  isAuthorizationUsed: viemAuthorizationChecker(chain),
  verifySettlement: viemSettlementVerifier(chain),
};
// createPaidFetch({ ...checks, signer, policy })
```

---

## A paid API with its own facilitator

`@allotrxyz/server` works with a hosted facilitator ([example](/docs/sellers/server#own-package)) or with one that runs inside
your process:

```bash
npm install @allotrxyz/server @allotrxyz/facilitator hono viem
```

```ts
import { Hono } from "hono";
import { paymentMiddleware } from "@allotrxyz/server";
import { createNodeFacilitator } from "@allotrxyz/facilitator/node";

const { facilitator } = createNodeFacilitator({
  privateKey: process.env.FACILITATOR_PRIVATE_KEY as `0x${string}`, // pays the gas: keep a little ETH on it
  dbPath: "data/settlements.db",
});

const app = new Hono();
app.use(
  paymentMiddleware(facilitator, {
    "GET /api/data": { price: "0.01", payTo: "0xYOUR_WALLET", description: "Example paid data" },
  }),
);
app.get("/api/data", (c) => c.json({ ok: true }));
```

This key only pays gas; payments go straight to `payTo`. Use a separate key for it, run one process per key, and set your
own RPC address with `BASE_MAINNET_RPC_URL`. This part needs Node 24 or newer (it uses the built-in SQLite).

By default the payment is verified, your handler runs, and the payment is settled only if the handler succeeded. For work
that's expensive to do, `flow: "upfront"` on a route settles first.

---

## Reading grants

`@allotrxyz/spend-controller` has the contract's ABI, functions to read grants, and the EIP-712 messages for every signed
action:

```ts
import { createPublicClient, http } from "viem";
import { base } from "viem/chains";
import { availableToTopUp, readGrant } from "@allotrxyz/spend-controller";

const client = createPublicClient({ chain: base, transport: http() });
const grant = await readGrant(client, 1n);
console.log(grant.owner, grant.agent, await availableToTopUp(client, 1n)); // in µUSDC
```

---

## Running the whole service

The hosted services (MCP server, panel, relay, facilitator) are in the same
[GitHub repository](https://github.com/0xAlpErTunga/allotr) and can be run on your own machine;
[Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md) lists what they need. Their license
(FSL-1.1-ALv2) doesn't allow offering them as a competing service; each version becomes Apache-2.0 after two years.

Found a bug or missing something? Open an issue on GitHub. For security problems, write to
[security@allotr.xyz](mailto:security@allotr.xyz) instead.
