---
title: "Connect your server"
description: "Add x402 to an API you run, with Allotr as the facilitator: account, key, code and what to check before going live."
---

Your server sets the price and does the work. Allotr checks the payment, sends it on Base and pays the gas.

<ol class="flow">
<li data-from="Agent" data-to="Your server"><span>Requests the data</span></li>
<li data-from="Your server" data-to="Agent"><span>Responds with 402, the price and your address</span></li>
<li data-from="Agent" data-to="Your server"><span>Repeats the request with a signed payment</span></li>
<li data-from="Your server" data-to="Allotr"><span><code>/verify</code>, then your work, then <code>/settle</code></span></li>
<li data-from="Your server" data-to="Agent"><span>Delivers the data and a receipt</span></li>
</ol>

<a id="setup"></a>

## Set up your account

You need a crypto wallet that works in the browser (an extension, or the browser inside a wallet app). Go to
`https://app.allotr.xyz/app/sellers`, sign in with an email code, Google or a wallet and link the wallet that receives your
payments. The **Setup** page has four steps:

<ol class="steps">
<li>

### Fee grant

"Give Allotr a fee grant" gives our fee collector a limited permission (on-chain, in the SpendController
contract) to withdraw **only accrued facilitator fees** from your wallet.

- The pre-filled values (at most 1 USDC per day, 5 USDC in total, 90 days) are a suggestion; adjust them to your sales
volume (there's a rough formula [in Fees and credit](/docs/sellers/fees)). A grant can't be edited later: for different limits, give a
new one and revoke the old one.
- You sign twice (USDC `permit` + the grant); no ETH needed. This grant is free, but your wallet must hold at least
**0.10 USDC** (to prevent spam with empty keys).
- Tip: give it **from the wallet that receives payments**; every sale brings in money there, and the fees are paid from it.
- **If the grant runs out, settlements stop:** when a limit is used up, the grant expires or your wallet runs low on USDC,
new settlements are rejected with 402 (`fee_credit_insufficient`) until you give a new one. The `fee_grant.low`
[webhook](/docs/sellers/webhooks) warns you before that happens. Revoking the grant also stops your settlements.

</li>
<li>

### API key

Press "Create key" and sign. The key (`alk_live_…`) is shown **once**; store it in your server's secrets. The
examples below read it from the `ALLOTR_FACILITATOR_KEY` environment variable. Use a separate key per server; you can have
up to 20 active keys and revoke them one by one.

</li>
<li>

### Payment addresses (payTo)

Settlements only go to addresses on this list. Your linked wallets are added automatically when you create your
first key; adding or removing another address needs a signature.

</li>
<li>

### Add it to your server

The section below shows how.

</li>
</ol>

Allotr isn't available in [some countries](/docs/troubleshooting#countries).

<a id="connect"></a>

## Add it to your code

The only things that change on your server are the **facilitator URL** and the **API key** header added to `/settle`
requests. Prices, `payTo`, paid endpoints and the agent's side stay the same.

<a id="official"></a>

### Official x402 packages (`@x402/hono`)

Tested live with `@x402/core` 2.31.0, `@x402/hono` 2.31.0 and `@x402/evm` 2.31.0:

```ts
import { Hono } from "hono";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { HTTPFacilitatorClient } from "@x402/core/server";

const facilitator = new HTTPFacilitatorClient({
  url: "https://facilitator.allotr.xyz",
  // /settle needs a key; send it with /verify too
  createAuthHeaders: async () => ({
    verify: { Authorization: `Bearer ${process.env.ALLOTR_FACILITATOR_KEY}` },
    settle: { Authorization: `Bearer ${process.env.ALLOTR_FACILITATOR_KEY}` },
  }),
});

const resourceServer = new x402ResourceServer(facilitator).register("eip155:8453", new ExactEvmScheme());

const app = new Hono();
app.use(
  paymentMiddleware(
    {
      "GET /api/data": {
        accepts: [{ scheme: "exact", price: "$0.01", network: "eip155:8453", payTo: "0xYOUR_WALLET" }],
        description: "Example paid data",
      },
    },
    resourceServer,
  ),
);
app.get("/api/data", (c) => c.json({ ok: true }));
```

The `payTo` address must be on your **Payment addresses** list in the panel, otherwise settlement returns 403.

The other official x402 packages also talk to the facilitator through `HTTPFacilitatorClient` from `@x402/core`: pass `url` and
`createAuthHeaders` the same way as above. If you run into trouble, let us know.

<a id="own-package"></a>

### `@allotrxyz/server`

Our own Hono middleware. Prices are USDC amounts; set `ALLOTR_NETWORK=base` for Base mainnet (the default is Base
Sepolia).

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

It verifies the payment, runs your handler and settles only if the handler succeeded. If a settlement takes longer than
usual, it tries again automatically (for up to 45 seconds).

Write each paid route with its exact path, from the root of the app. Parameters (`/users/:id`) and wildcards (`/files/*`)
aren't supported: the server doesn't start and tells you which route is wrong. Versions before 0.1.2 served such routes
without payment, so update if you use one.

<a id="any-language"></a>

### Another language / your own x402 code

Call two endpoints from your own code. The [Facilitator API](/docs/facilitator-api) page shows both with examples. Recommended order (the default x402 flow): **verify → do the work → settle on success**. Don't settle a failed request.

<a id="before-live"></a>

## Before you go live

- **Try it on the test network first.** Only the facilitator address, the network and the key change: see [Networks and addresses](/docs/networks).
- **Handle “not yet”.** `settlement_pending` and `settlement_in_progress` mean “try again in a few seconds”, not “failed”: see [Errors and limits](/docs/sellers/errors).
- **Leave room in the fee grant.** If it runs out, your sales stop: see [Fees and credit](/docs/sellers/fees).

The **Overview** page shows what was settled in the last 7 days and warns you if a step is missing. **Settlements** lists every
settlement with its fee, the ones we refused and why, and exports them as CSV.

## Security

- **An API key can't move money:** it only authorizes "settle this payment". Even if it leaks, settlements can only go
  to **your payment addresses**; a thief can't settle to their own address and bill the fee to you. Revoke it in the
  panel when you notice. Allotr stores only the key's SHA-256 hash.
- **The fee grant is limited:** the collector can't withdraw more than the grant's daily and total limits, and it only
  takes fees that have accrued. The grant is on-chain; revoke it from the panel or directly on the contract.
- **Signed panel actions:** key, payTo and webhook URL changes require a signature from a wallet linked to your account.
  Even if your email is compromised, these can't be changed.
- **The agent's risk:** in the worst case, an agent loses the amount it signed for, once; what it really has to
  trust is that you'll deliver. The default flow (verify → work → settle) never makes an agent pay for a failed request.

## FAQ

### Does Allotr hold the money?

No. The payment moves from the agent directly to your `payTo` address.

### How do I refund a buyer?

Send the USDC back from your own wallet to the buyer's address (`payer` in the `/settle`
response). There are no chargebacks: a settled payment can't be pulled back by the buyer or by us.

### Do agents need to use Allotr?

No. An agent pays with any x402 client and doesn't know who the facilitator is.

### Can I switch to another facilitator?

Yes: change the facilitator URL on your server. Before revoking your fee grant,
wait for the last fees to be withdrawn (at most 24 hours; "Unpaid fee" in the panel is then zero).
