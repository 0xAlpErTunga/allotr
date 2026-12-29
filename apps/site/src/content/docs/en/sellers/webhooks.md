---
title: "Webhooks"
description: "Signed messages to your server when a payment settles, fails, or your fee grant runs low."
---

Webhooks are optional. When an event happens, Allotr POSTs a signed JSON body to the **https** URL you set in the panel. They
don't affect the agent's payment flow: your server already gets the settlement result immediately from the `/settle`
response. Webhooks are for accounting, order records and alerts.

<a id="setup"></a>

## Set one up

In the panel: **Sellers → Setup → Webhooks** → URL and events → "Add URL (signature)". The **signing secret** (`whsec_…`) is shown
once. "Send test" delivers a `ping` event.

## Events

| Event | When | `data` |
|---|---|---|
| `settlement.succeeded` | the settlement is on-chain; sent once the fee is computed (a few seconds). If the fee can't be computed within 2 minutes, the event is sent with `fee: null` | `transaction`, `payer`, `payTo`, `amount`, `fee`, `settledAt` |
| `settlement.failed` | `/settle` returned a failure (invalid payment, insufficient balance…) | `payer`, `payTo`, `amount`, `reason`, `transaction` |
| `settlement.rejected` | the settlement wasn't attempted because there wasn't enough fee credit (402); sent at most once every 10 minutes per account | `payTo`, `amount`, `reason` |
| `fees.collected` | accrued fees were withdrawn from your fee grant | `collection`, `grantId`, `amount`, `transaction`, `charges` |
| `fee_grant.low` | the amount withdrawable from your fee grants is running low (below 2 × the debt cap); sent once | `collectable`, `debtCap`, `grants` |
| `ping` | you send a test from the panel | `message` |

<div class="note good">

If you subscribe to only one event, make it `fee_grant.low`: it warns you before your sales stop.

</div>

<a id="body"></a>

## What arrives

```json
{
  "id": "evt_…",
  "type": "settlement.succeeded",
  "created": 1795948688,
  "network": "eip155:8453",
  "data": { "transaction": "0x…", "payer": "0x…", "payTo": "0x…", "amount": "1000", "fee": "1824", "settledAt": 1795948687 }
}
```

Amounts are strings in µUSDC (6 decimals): `"1000"` = 0.001 USDC.

**Headers:** `Allotr-Signature: t=<unix seconds>,v1=<hex>`, `Allotr-Event-Id`, `Allotr-Event-Type`.

<a id="verify"></a>

## Check the signature

**Verify the signature** (`v1` = HMAC-SHA256(secret, `"<t>.<raw body>"`)). Use the **raw text, before**
parsing it as JSON, and reject the message if `t` is older than 5 minutes (to prevent replays):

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

<a id="delivery"></a>

## Delivery and retries

- A **2xx** response means delivered. Anything else, including a 10 s timeout or a 3xx (redirects are not followed), is retried after
  30 s, 2 min, 10 min, 30 min, 1 h, 3 h, 6 h, 12 h (9 attempts in total, about a day).
- **At least once:** the same event may arrive more than once; deduplicate by `id`. Order is not guaranteed.
- A URL that accepts no deliveries for 3 days is disabled; you can re-enable it in the panel. The panel shows recent
  deliveries and failure reasons.
- The URL must be a public https address (local/private network addresses are rejected). At most 5 URLs per account.
