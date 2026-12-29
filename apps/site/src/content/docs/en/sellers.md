---
title: "Get paid by AI agents"
description: "Charge agents per call, in USDC, straight to your wallet. Two ways to do it, and the facilitator endpoints behind both."
---

An agent that wants your data sends a request to your API, gets a price back, pays and receives the response. The protocol for this is
[x402](https://www.x402.org/). Allotr handles the blockchain side: it checks each payment, sends it on Base and pays the
gas. The money goes from the agent directly to your address. We never hold it.

## Two ways to sell

<div class="ways">
<div>

### Without code

You have an API that uses a key. You set a price in the panel, and agents call it at an address we provide.

- Nothing changes on your server
- `GET` endpoints that return JSON
- From 0.01 USDC per call
- 2% of each sale, plus the settlement fee

[Sell without code →](/docs/sellers/no-code)

</div>
<div>

### On your own server

You add x402 to your API with a few lines, and it uses Allotr as its facilitator.

- Any method, any kind of response
- Your own address and your own rules
- Any price
- Only the settlement fee

[Connect your server ↓](#connect-your-server)

</div>
</div>

Both ways use the same seller account, the same payment addresses and the same fee grant. You can start without code and move to
your own server later.

## Set up your account

Open [app.allotr.xyz/app/sellers](https://app.allotr.xyz/app/sellers), sign in and link the wallet that should receive your
payments. Then, on the **Setup** page:

<ol class="steps">
<li>

### Give a fee grant

Fees aren't taken out of your sales. They add up and are collected from a small permission you give here. The suggested values are
1 USDC a day and 5 USDC in total, for 90 days. You sign twice. It's free and you don't need ETH, but the wallet must hold at
least 0.10 USDC.

</li>
<li>

### Create an API key

Your server sends this key when it settles a payment. It starts with `alk_live_` and is shown once, so store it with your server's
secrets. You don't need one to sell without code.

</li>
<li>

### Check your payment addresses

We settle only to addresses on this list. Your linked wallets are added when you create the first key. A stolen key can't send
your sales anywhere else.

</li>
</ol>

<div class="note care">

**If the fee grant runs out, your sales stop.** It runs out when a limit is used up, when it expires or when the wallet is short
of USDC. Set the daily limit well above what you expect to pay. It's a ceiling: only the fees you actually owe are collected.

</div>

## Connect your server

Prices and the agent's side stay standard x402. All you add is the facilitator's address and your key.

<div class="tabs">
<div data-label="@x402/hono">

The official x402 packages, tested with version 2.31.0:

```ts
import { Hono } from "hono";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { HTTPFacilitatorClient } from "@x402/core/server";

const facilitator = new HTTPFacilitatorClient({
  url: "https://facilitator.allotr.xyz",
  // /settle needs your key; send it with /verify too
  createAuthHeaders: async () => ({
    verify: { Authorization: `Bearer ${process.env.ALLOTR_FACILITATOR_KEY}` },
    settle: { Authorization: `Bearer ${process.env.ALLOTR_FACILITATOR_KEY}` },
  }),
});
const server = new x402ResourceServer(facilitator).register("eip155:8453", new ExactEvmScheme());

const app = new Hono();
app.use(
  paymentMiddleware(
    {
      "GET /api/data": {
        accepts: [{ scheme: "exact", price: "$0.01", network: "eip155:8453", payTo: "0xYOUR_WALLET" }],
        description: "Example paid data",
      },
    },
    server,
  ),
);
app.get("/api/data", (c) => c.json({ ok: true }));
```

Other official packages, such as `@x402/express` and `@x402/next`, take the same `HTTPFacilitatorClient`.

</div>
<div data-label="@allotrxyz/server">

Our own middleware for Hono. Set `ALLOTR_NETWORK=base` in the environment; without it, the test network is used.

```bash
npm install @allotrxyz/server hono viem
```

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

</div>
<div data-label="Any language">

Call the two endpoints below yourself, in this order: **verify, do the work, settle if it succeeded**. That way,
a failed request is never charged.

```bash
curl https://facilitator.allotr.xyz/supported
```

</div>
</div>

## Facilitator endpoints

The address is `https://facilitator.allotr.xyz`. It speaks x402 version 2 with the `exact` scheme, on Base (`eip155:8453`).

| Endpoint | Key | What it does |
|---|---|---|
| `POST /verify` | Recommended | Checks a signed payment without sending it. Free |
| `POST /settle` | **Yes** | Sends the payment on-chain and returns the transaction |
| `GET /supported` | No | Schemes, networks and the addresses we send from |
| `GET /pricing` | No | Current fee and the average over the last 24 hours |

`/verify` and `/settle` take the same body:

```json
{ "x402Version": 2, "paymentPayload": { }, "paymentRequirements": { } }
```

`paymentPayload` is what the agent sent in the `PAYMENT-SIGNATURE` header, decoded. `paymentRequirements` is the offer from your 402
response. Send the same one to both endpoints, with the header `Authorization: Bearer alk_live_…`.

`/verify` also works without a key. With your key, you get your own rate limits, and a payment we couldn't settle for you, because
the address isn't on your list or the fee grant can't cover it, is refused before you do the work.

| Endpoint | Response |
|---|---|
| `/verify` | `isValid`, `payer`, and `invalidReason` when it isn't valid |
| `/settle` | `success`, `transaction`, `network`, `payer`, `amount`, and `errorReason` when it failed |

An invalid payment isn't an HTTP error: the status is 200 and the reason is in the body.

<div class="note">

**`settlement_pending` and `settlement_in_progress` aren't failures.** The payment is on its way, or we can't send it at this moment
and no money has moved. `/verify` can return the second one as its `invalidReason`. Send the same request again after a few seconds;
if it came from `/verify`, do that before starting the work. The message field says why. Repeating the request is safe, because a
signed payment can move money only once. All the other reasons are listed on [Errors and limits](/docs/sellers/errors).

</div>

## What it costs

For each successful settlement you pay the real gas cost × 1.25, at least 0.001 USDC. Checks, failed payments and refused requests
are free. If an agent pays you 0.01 USDC, you receive 0.01 USDC. 1,000 settlements came to about 1.60 USDC when we measured.
To see how fees are collected, go to [Fees and credit](/docs/sellers/fees).

## Security

- **A key can't move money.** It only asks us to settle a payment, and only to your own addresses. Revoke it in the panel if it leaks.
- **The fee grant is a ceiling.** We can collect only fees that have actually accrued, up to its limits, and you can revoke it at any time.
- **Sellers are kept apart:** failed payments are tracked per seller, and any measures we take apply only to the seller concerned. While they do, some payments to that seller may take a few seconds longer, or the buyer may have to try again.

[Architecture and security](/docs/security) explains the rest, including the contract some payments go through.

## Try it without real money

The same service runs on Base Sepolia: panel [testnet.allotr.xyz/app](https://testnet.allotr.xyz/app/), facilitator
`https://facilitator-testnet.allotr.xyz`, network `eip155:84532`. Keys there start with `alk_test_`.
