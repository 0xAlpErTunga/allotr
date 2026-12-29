---
title: "Webhooks"
description: "Signed messages to your server when a payment settles, fails, or your fee grant runs low."
---

Optional. When an event happens, Allotr POSTs a signed JSON body to the **https** URL you set in the panel. Webhooks
don't affect the agent's payment flow: your server already learns the settlement result instantly from the `/settle`
response; webhooks are for accounting, order records and alerts.

<a id="setup"></a>

## Set one up

In the panel: **Sellers → Setup → Webhooks** → URL and events → "Add URL (signature)". The **signing secret** (`whsec_…`) is shown
once. "Send test" delivers a `ping` event.

## Events

| Event | When | `data` |
|---|---|---|
| `settlement.succeeded` | settlement is on-chain; sent once the fee is computed (a few seconds). If the fee can't be computed within 2 minutes, `fee: null` | `transaction`, `payer`, `payTo`, `amount`, `fee`, `settledAt` |
| `settlement.failed` | `/settle` returned a failure (invalid payment, no balance…) | `payer`, `payTo`, `amount`, `reason`, `transaction` |
| `settlement.rejected` | settlement not attempted because credit was insufficient (402); at most once per 10 minutes per account | `payTo`, `amount`, `reason` |
| `fees.collected` | accrued fees were withdrawn from your fee grant | `collection`, `grantId`, `amount`, `transaction`, `charges` |
| `fee_grant.low` | the amount withdrawable from your fee grants is running low (below 2 × the debt cap; once) | `collectable`, `debtCap`, `grants` |
| `ping` | test from the panel | `message` |

<div class="note good">

If you take only one, take `fee_grant.low`: it tells you before your sales would stop.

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

Amounts are µUSDC (6 decimals) strings: `"1000"` = 0.001 USDC.

**Headers:** `Allotr-Signature: t=<unix seconds>,v1=<hex>`, `Allotr-Event-Id`, `Allotr-Event-Type`.

<a id="verify"></a>

## Check the signature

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

<a id="delivery"></a>

## Delivery and retries

- Return **2xx** = delivered. Anything else (10 s timeout, including 3xx; redirects are not followed) is retried:
  30 s, 2 min, 10 min, 30 min, 1 h, 3 h, 6 h, 12 h (9 attempts in total, about a day).
- **At least once:** the same event may arrive more than once; deduplicate by `id`. Order is not guaranteed.
- A URL that receives nothing for 3 days is disabled; you can re-enable it in the panel. The panel shows recent
  deliveries and failure reasons.
- The URL must be a public https address (local/private network addresses are rejected). At most 5 URLs per account.
