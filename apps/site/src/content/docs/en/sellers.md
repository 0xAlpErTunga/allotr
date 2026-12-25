---
title: "For sellers: moving to the Allotr facilitator"
description: "Setup, integration, fees, error codes and webhooks for APIs that charge with x402."
order: 10
group: sellers
---

If your API charges with [x402](https://www.x402.org/) (HTTP 402 → the agent sends a signed payment → you settle it),
the **Allotr facilitator** can do the settling. Agent payments go **straight to your wallet**; we send the transaction
on-chain and pay its gas. Your server needs no crypto infrastructure (RPC, gas wallet, nonce management).

> **Open beta on Base:** Base (`eip155:8453`), USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`; anyone can open
> an account. To try with test USDC: `https://facilitator-testnet.allotr.xyz`, `eip155:84532`, keys start
> `alk_test_`.

| | |
|---|---|
| Facilitator URL | `https://facilitator.allotr.xyz` |
| Panel | `https://app.allotr.xyz/app/sellers` |
| Protocol | x402 v2, `exact` scheme (EIP-3009 `transferWithAuthorization`) |
| Fee | per successful settlement: **real gas cost × 1.25, at least 0.001 USDC**; verification is free |

Contents: [How it works](#how-it-works) · [Setup (panel)](#1-setup-in-the-panel-once) ·
[Connect your server](#2-connect-your-server) · [Get found by agents](#get-found-by-agents) ·
[Become a verified seller](#become-a-verified-seller) · [Fees and credit](#fees-and-credit) ·
[Results and errors](#results-and-error-codes) · [Webhooks](#webhooks) · [Security](#security) · [FAQ](#faq)

---

## How it works

```
agent ──(1) GET /api/data───────────────▶ your server ──▶ 402 + payment requirements (price, payTo = your wallet)
agent ──(2) signed payment (PAYMENT-SIGNATURE)▶ your server ──(3) POST /verify ─▶ Allotr facilitator
                                          your server: does the work
                                          your server ──(4) POST /settle + API key ─▶ Allotr facilitator ──▶ chain
agent ◀──(5) data + receipt (PAYMENT-RESPONSE)── your server
                                          (later, optional) Allotr ──webhook──▶ your server
```

- The agent doesn't know about Allotr and doesn't need to; it pays with any x402 client.
- Money moves from the agent **directly** to your `payTo` address; Allotr never holds it.
- Our fee is not deducted from the payment: if the agent pays 0.01, you receive 0.01. Fees are recorded as a debt and
  collected in batches from the **fee grant** you give us ([below](#fees-and-credit)).

---

## 1. Setup (in the panel, once)

You need a crypto wallet that works in the browser (an extension, or the browser inside a wallet app). Go to
`https://app.allotr.xyz/app/sellers`, sign in with an email code, Google or a wallet and link the wallet that receives your
payments. The **Setup** page has four steps:

Allotr isn't available in [some countries](/docs/troubleshooting#countries).

1. **Fee grant.** "Give Allotr a fee grant" gives our fee collector a limited permission (on-chain, in the SpendController
   contract) to withdraw **only accrued facilitator fees** from your wallet.
   - The values filled in (at most 1 USDC per day, 5 USDC in total, 90 days) are a suggestion; adjust them to your sales
     volume (there's a rough formula [below](#fees-and-credit)). A grant can't be edited later: for different limits, give a
     new one and revoke the old one.
   - You sign twice (USDC `permit` + the grant); no ETH needed. This grant is free, but your wallet must hold at least
     **0.10 USDC** (against spam with empty keys).
   - Tip: give it **from the wallet that receives payments**; every sale brings money there and fees are paid from it.
   - **If the grant runs out, settlements stop:** when a limit is used up, the grant expires or your wallet runs low on USDC,
     new settlements are rejected with 402 (`fee_credit_insufficient`) until you give a new one. The `fee_grant.low`
     [webhook](#webhooks) warns you before that happens. Revoking the grant also stops your settlements.
2. **API key.** "Create key" (signature). The key (`alk_live_…`) is shown **once**; store it in your server's secrets. The
   examples below read it from the `ALLOTR_FACILITATOR_KEY` environment variable. Use a separate key per server; you can have
   up to 20 active keys and revoke them one by one.
3. **Payment addresses (payTo).** Settlements only go to addresses on this list. When you create your first key, your linked
   wallets are added automatically; adding or removing another address needs a signature.
4. **Add it to your server.** The next section.

The **Overview** page shows what was settled in the last 7 days and warns you if a step is missing. **Settlements** lists every
settlement with its fee, the ones we refused and why, and exports them as CSV.

---

## 2. Connect your server

The only things that change on your server are the **facilitator URL** and the **API key** header added to `/settle`
requests. Prices, `payTo`, paid endpoints and the agent side stay the same.

### Official x402 packages (`@x402/hono`)

Verified live with `@x402/core` 2.31.0, `@x402/hono` 2.31.0 and `@x402/evm` 2.31.0:

```ts
import { Hono } from "hono";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { HTTPFacilitatorClient } from "@x402/core/server";

const facilitator = new HTTPFacilitatorClient({
  url: "https://facilitator.allotr.xyz",
  // /settle needs a key; /verify and /supported are open.
  createAuthHeaders: async () => ({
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

### Other official packages (`@x402/express`, `@x402/next` …)

These packages also talk to the facilitator through `HTTPFacilitatorClient` from `@x402/core`: pass `url` and
`createAuthHeaders` the same way as above. If you run into trouble, let us know.

### Another language / your own x402 code

The facilitator exposes the standard x402 v2 HTTP interface:

| Endpoint | Key | Description |
|---|---|---|
| `GET /supported` | no | supported schemes/networks and the signer address |
| `POST /verify` | no | `{ x402Version, paymentPayload, paymentRequirements }` → `{ isValid, invalidReason?, invalidMessage?, payer? }` |
| `POST /settle` | **yes** | same body → `{ success, transaction, network, payer?, amount?, errorReason?, errorMessage? }` |
| `GET /pricing` | no | current pricing and the average fee over the last 24 hours |

Add the `Authorization: Bearer alk_live_…` header to `/settle` requests. Example:

```bash
curl https://facilitator.allotr.xyz/supported
curl https://facilitator.allotr.xyz/pricing
```

Recommended order (the default x402 flow): **verify → do the work → settle on success**. Don't settle a failed request.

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
usual, it asks again by itself (for up to 45 seconds).

---

## Get found by agents

The facilitator keeps a public **service catalog** of the paid endpoints settled through it. Agents that use Allotr search it with `list_services`, and it is shown on the panel's Services page. It is free and needs no registration.

To be listed, describe the endpoint in its 402 with the x402 [`bazaar` extension](https://github.com/x402-foundation/x402/blob/main/specs/extensions/bazaar.md). With `@allotrxyz/server`, add `discovery` and `service` to the route:

```ts
"GET /api/weather": {
  price: "0.01", payTo: "0xYOUR_WALLET", description: "Weather for a city",
  discovery: {
    query: { city: { required: true, example: "istanbul", description: "City name" } },
    output: { example: { city: "istanbul", tempC: 14 } },
  },
  service: { serviceName: "Example Weather", tags: ["weather"] },
},
```

After the first payment that carries this information settles with your API key, the facilitator calls the endpoint once without a payment. It is listed if it answers 402 and asks for payment to one of your account's allowed addresses. The price, description and name are read from that answer, never from the buyer.

- Only `GET` and `POST` endpoints on an `https` address are listed. Query parameters are not part of the listing; a route template such as `/users/:id` is listed once.
- Services for gambling, betting (odds and prediction markets included) or adult content are not listed, neither here nor among the verified sellers.
- The endpoint is checked again once a day. After three failed checks in a row, or 30 days without a payment, it leaves the list and returns after the next payment.
- You can see your endpoints, why one isn't listed, and hide one or all of them in the panel: **Sellers → Directory**.
- The response to `/settle` carries an `EXTENSION-RESPONSES` header (base64 JSON) that says whether the information was accepted.

Anyone can read the catalog:

```bash
curl "https://facilitator.allotr.xyz/discovery/search?query=weather"
curl "https://facilitator.allotr.xyz/discovery/resources?limit=20"
```

Being in the catalog is not a verification of the seller. For that, see the next section.

---

## Become a verified seller

A verified seller has proven that a domain and its payment addresses belong together. What it gives you: you show up
among the verified sellers in `list_services` and on the Services page, agents don't get a "not in the directory" note
before paying you, and agents that pay **only verified sellers** can pay you. It's free, and you don't have to use our
facilitator.

In the panel, go to **Sellers → Directory** and enter your domain and payment addresses. Then:

1. Put the file the panel shows you at `https://<your-domain>/.well-known/allotr.json`:

   ```json
   {
     "allotr": 1,
     "account": "<your account id, shown in the panel>",
     "payTo": ["0xYOUR_WALLET"],
     "serviceName": "Example Weather",
     "description": "Weather for any city"
   }
   ```

   It must open directly over https, without a redirect. `serviceName` (up to 80 characters) and `description` (up to 400) are
   optional.
2. Sign with the wallet of each payment address. For a Safe, use "Sign with Safe" and paste the code it gives you.
3. Press "Verify and add to the directory". There's no waiting for approval.

- One account can have up to 10 domains, with up to 5 payment addresses each. A subdomain counts as its own domain: register
  the one your paid endpoints are on.
- The file is checked once a day. After three failed checks in a row the domain is suspended and we email you; it comes back
  once the file is right again.
- **Verified means identity, not quality.** If 10 different accounts report within 30 days that you took a payment without
  delivering, you're flagged for all Allotr users. You can appeal on the same page and we review it.

---

## Fees and credit

**Fee:** for every successful settlement, that transaction's **real** gas cost (L2 execution + L1 data fee, from the
receipt) × ETH/USD (Chainlink) × **1.25**, at least **0.001 USDC**. Verification (`/verify`), failed settlements and
rejected requests are free. There is no free quota. Current values: `GET /pricing`.

The 25% on top of gas is Allotr's margin. Example with a measured settlement (about 86k gas, about 0.00128 USDC of
gas each): 1,000 settlements cost you about **1.60 USDC**, of which 1.28 USDC is gas paid to the network and
**0.32 USDC** stays with Allotr. Gas prices change, so these numbers will too; when gas costs less than 0.0008 USDC,
the 0.001 minimum applies and 1,000 settlements cost 1 USDC.

**Collection:** fees first accrue as a debt; when the debt passes the **collection threshold** (at least 0.10 USDC,
more if gas rises) or the oldest fee turns 24 hours old, the fee collector withdraws it from your fee grant in a
single transaction. Allotr sends the withdrawal with its own gas. Example: a seller with 1000 settlements a day sees
~16 withdrawals a day; one with 20 settlements a day sees one.

**Credit check:** before every `/settle`, we check that your unpaid debt + the largest possible fee for this settlement
fits within the smallest of:

- the amount currently withdrawable from your fee grants (grant limit, USDC in your wallet, the allowance you gave
  the contract),
- the **debt cap:** 1.25 × the threshold for a new account; at least 1 USDC (3 × the threshold) for an account that has
  paid at least 1 USDC, is 7 days old and whose last withdrawal didn't fail.

If it doesn't fit, the settlement is **not sent at all** and 402 is returned (below). In other words, if your fee
grant runs out or expires, your sales stop; keep the limit comfortably above your volume and listen for `fee_grant.low`. Don't keep the grant limit tight:
the limit is a ceiling, not an invoice; only real accrued fees are withdrawn. Roughly: daily limit ≈ settlements per
day × average fee (`/pricing`) × 3, at least 1 USDC (for example 1000 settlements a day × ~0.0015 → ~5 USDC).

---

## Results and error codes

An invalid payment is not an HTTP error: `/verify` and `/settle` answer **200**, and the result is in the body.

- `/verify`: `isValid`, and `invalidReason` when it's false.
- `/settle`: `success`, and `errorReason` when it's false.

The reasons you're most likely to see:

- **`address_not_allowed`**: the buyer's or your own address is on a sanctions list. Don't deliver; asking again won't help.
- **`insufficient_funds`**: the buyer doesn't have enough USDC. Answer 402 again.
- **`invalid_exact_evm_payload_authorization_valid_before`**: the signed payment expired. Answer 402 again; if your work
  takes long, raise `maxTimeoutSeconds`.
- **`invalid_exact_evm_payload_authorization_value_mismatch`** or **`invalid_exact_evm_payload_recipient_mismatch`**: the
  amount or address isn't the one you asked for. Don't deliver, and check that you send the same requirements to `/verify`
  and `/settle`.
- **`invalid_exact_evm_nonce_already_used`** or **`duplicate_settlement`**: this payment was already settled for an earlier
  request. Don't deliver a second time.
- **`settlement_pending`**: the transaction is sent but not confirmed yet; its hash is in `transaction`. Send the same
  `/settle` request again after a few seconds.
- **`settlement_in_progress`**: the same payment is being settled right now. Send the same `/settle` request again after a few
  seconds.
- **`invalid_exact_evm_facilitator_insufficient_balance`**: a problem on our side, the payment is fine. Try again shortly.

Repeating a `/settle` request is safe: a signed payment can move money only once, and you're charged one fee.

HTTP errors are about the request itself:

| Code | `error` | Meaning | What to do |
|---|---|---|---|
| 400 | — | malformed body (missing `x402Version`, `paymentPayload` or `paymentRequirements`) | fix the request |
| 401 | `api_key_required` | no key on `/settle`, or the key is invalid or revoked | create / check a key in the panel |
| 402 | `fee_credit_insufficient` | not enough fee credit: no fee grant, not enough left on it, or at the debt cap | read the `message` field; give a new grant in the panel (Setup, step 1); at the debt cap it clears after the next withdrawal |
| 403 | `pay_to_not_allowed` | `payTo` is not an allowed address | add the address in the panel (Setup, step 3) |
| 403 | `region_blocked` | the account has been used from a [country we don't serve](/docs/troubleshooting#countries) for more than a week | open the panel from another country |
| 413 | — | body larger than 16 KB | — |
| 429 | `rate_limited` | rate limited; wait for the `Retry-After` header | — |
| 500 | `internal_error` | unexpected error | retry; if it persists, let us know |
| 503 | `sanctions_unavailable` | the sanctions list can't be read right now | try again in a minute |

**Rate limits:** 120 requests per minute per IP (`/verify`, `/supported`, `/pricing`); 10 settlements per second and
300 per minute per key; 30 attempts per minute per IP with an invalid key.

---

## Webhooks

Optional. When an event happens, Allotr POSTs a signed JSON body to the **https** URL you set in the panel. Webhooks
don't affect the agent's payment flow: your server already learns the settlement result instantly from the `/settle`
response; webhooks are for accounting, order records and alerts.

In the panel: **Sellers → Setup → Webhooks** → URL and events → "Add URL (signature)". The **signing secret** (`whsec_…`) is shown
once. "Send test" delivers a `ping` event.

| Event | When | `data` |
|---|---|---|
| `settlement.succeeded` | settlement is on-chain; sent once the fee is computed (a few seconds). If the fee can't be computed within 2 minutes, `fee: null` | `transaction`, `payer`, `payTo`, `amount`, `fee`, `settledAt` |
| `settlement.failed` | `/settle` returned a failure (invalid payment, no balance…) | `payer`, `payTo`, `amount`, `reason`, `transaction` |
| `settlement.rejected` | settlement not attempted because credit was insufficient (402); at most once per 10 minutes per account | `payTo`, `amount`, `reason` |
| `fees.collected` | accrued fees were withdrawn from your fee grant | `collection`, `grantId`, `amount`, `transaction`, `charges` |
| `fee_grant.low` | the amount withdrawable from your fee grants is running low (below 2 × the debt cap; once) | `collectable`, `debtCap`, `grants` |
| `ping` | test from the panel | `message` |

Amounts are µUSDC (6 decimals) strings: `"1000"` = 0.001 USDC.

**Body:**

```json
{
  "id": "evt_…",
  "type": "settlement.succeeded",
  "created": 1795948688,
  "network": "eip155:8453",
  "data": { "transaction": "0x…", "payer": "0x…", "payTo": "0x…", "amount": "1000", "fee": "1824", "settledAt": 1795948687 }
}
```

**Headers:** `Allotr-Signature: t=<unix seconds>,v1=<hex>`, `Allotr-Event-Id`, `Allotr-Event-Type`.

**Verify the signature** (`v1` = HMAC-SHA256(secret, `"<t>.<raw body>"`)). Verify against the **raw text before**
parsing it as JSON; reject if `t` is older than 5 minutes (against replays):

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function allotrVerify(rawBody, signatureHeader, secret) {
  const { t, v1 } = Object.fromEntries(signatureHeader.split(",").map((p) => p.split("=")));
  if (!t || !v1 || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest();
  const given = Buffer.from(v1, "hex");
  return expected.length === given.length && timingSafeEqual(expected, given);
}
```

**Delivery rules:**

- Return **2xx** = delivered. Anything else (10 s timeout, including 3xx; redirects are not followed) is retried:
  30 s, 2 min, 10 min, 30 min, 1 h, 3 h, 6 h, 12 h (9 attempts in total, about a day).
- **At least once:** the same event may arrive more than once; deduplicate by `id`. Order is not guaranteed.
- A URL that receives nothing for 3 days is disabled; you can re-enable it in the panel. The panel shows recent
  deliveries and failure reasons.
- The URL must be a public https address (local/private network addresses are rejected). At most 5 URLs per account.

---

## Security

- **An API key can't move money:** it only authorizes "settle this payment". Even if it leaks, settlements can only go
  to **your allowed addresses**; a thief can't settle to their own address and bill the fee to you. Revoke it in the
  panel when you notice. Allotr stores only the key's SHA-256 hash.
- **The fee grant is limited:** the collector withdraws at most the daily and total limit of the grant, and only
  as much as the accrued fees. The grant is on-chain; revoke it from the panel or directly on the contract.
- **Signed panel actions:** key, payTo and webhook URL changes require a signature from a wallet linked to your account.
  Even if your email is compromised, these can't be changed.
- **The agent's risk:** in the worst case an agent loses the amount it signed, once; the real trust question is your
  delivery. The default flow (verify → work → settle) never makes an agent pay for a failed request.

---

## FAQ

**Does Allotr hold the money?** No. The payment moves from the agent directly to your `payTo` address.

**Is the fee deducted from the payment?** No. You receive the full payment; fees are withdrawn separately, in batches,
from your fee grant.

**Why a fee grant instead of an invoice?** Because we pay settlement gas up front, the permission caps the risk of
non-payment at a small, known amount (the debt cap). No card or invoice; opening an account takes minutes.

**How do I refund a buyer?** Send the USDC back from your own wallet to the buyer's address (`payer` in the `/settle`
answer). There are no chargebacks: a settled payment can't be pulled back by the buyer or by us.

**Do agents need to use Allotr?** No. An agent pays with any x402 client and doesn't know who the facilitator is.

**Can I switch to another facilitator?** Yes: change the facilitator URL on your server. Before revoking your fee grant,
wait for the last fees to be withdrawn (at most 24 hours; "Unpaid fee" in the panel is then zero).

**Is there a test network?** Yes. The same service runs on Base Sepolia with test USDC: panel `https://testnet.allotr.xyz/app/`,
facilitator `https://facilitator-testnet.allotr.xyz`, network `eip155:84532`. Keys there start `alk_test_`.
