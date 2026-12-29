---
title: "Facilitator API"
description: "The HTTP endpoints for checking and settling x402 payments and searching the service catalog, with examples."
---

The address is `https://facilitator.allotr.xyz`. It speaks standard x402 version 2 with the `exact` scheme, so any x402 library can use it. Requests and responses are JSON, and a request can be up to 16 KB.

| Endpoint | Key | |
|---|---|---|
| [`POST /verify`](#verify) | Recommended | Checks a signed payment without sending it |
| [`POST /settle`](#settle) | **Yes** | Sends the payment on-chain |
| [`GET /supported`](#supported) | No | Schemes, networks and the addresses we send from |
| [`GET /pricing`](#pricing) | No | Current fee and the last day's average |
| [`GET /discovery/…`](#discovery) | No | The public service catalog |
| `GET /health` | No | Whether the service is up |

<a id="body"></a>

## The request body

`/verify` and `/settle` take the same body:

```json
{
  "x402Version": 2,
  "paymentPayload": {
    "x402Version": 2,
    "accepted": {
      "scheme": "exact",
      "network": "eip155:8453",
      "amount": "10000",
      "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      "payTo": "0xYOUR_WALLET",
      "maxTimeoutSeconds": 120,
      "extra": { "name": "USD Coin", "version": "2" }
    },
    "payload": {
      "signature": "0x…",
      "authorization": {
        "from": "0xBUYER", "to": "0xYOUR_WALLET", "value": "10000",
        "validAfter": "0", "validBefore": "1798550000", "nonce": "0x…"
      }
    }
  },
  "paymentRequirements": {
    "scheme": "exact",
    "network": "eip155:8453",
    "amount": "10000",
    "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    "payTo": "0xYOUR_WALLET",
    "maxTimeoutSeconds": 120,
    "extra": { "name": "USD Coin", "version": "2" }
  }
}
```

- `paymentPayload` is what the agent sent in the `PAYMENT-SIGNATURE` header, decoded from base64.
- `paymentRequirements` is the offer from your own 402 response. Take it from your settings, not from what the agent sent.
- Amounts are whole numbers in µUSDC (6 decimals): `"10000"` is 0.01 USDC.

The key goes in a header:

```
Authorization: Bearer alk_live_…
```

<a id="verify"></a>

## POST /verify

Checks the signature, the amount, the address, the time window and the buyer's balance. Nothing is sent, and it's free. Call it before you do the work.

```json
{ "isValid": true, "payer": "0xBUYER" }
```

```json
{ "isValid": false, "invalidReason": "insufficient_funds", "payer": "0xBUYER" }
```

<a id="settle"></a>

## POST /settle

Sends the payment and waits for it to be confirmed. Call it once the work has succeeded. Repeating it with the same payment is safe.

```json
{
  "success": true,
  "transaction": "0x…",
  "network": "eip155:8453",
  "payer": "0xBUYER",
  "amount": "10000"
}
```

```json
{ "success": false, "errorReason": "settlement_pending", "transaction": "0x…", "network": "eip155:8453" }
```

Pass this response on to the agent as base64 in the `PAYMENT-RESPONSE` header, together with the data. All reasons are listed on [Errors and limits](/docs/sellers/errors).

<a id="supported"></a>

## GET /supported

```bash
curl https://facilitator.allotr.xyz/supported
```

```json
{
  "kinds": [{ "x402Version": 2, "scheme": "exact", "network": "eip155:8453" }],
  "extensions": ["bazaar"],
  "signers": { "eip155:*": ["0x2Cfa7fd8C516586f138Bc769FC43AD444d801970", "…"] }
}
```

<a id="pricing"></a>

## GET /pricing

```bash
curl https://facilitator.allotr.xyz/pricing
```

```json
{
  "model": "gas_cost_plus",
  "asset": "USDC",
  "decimals": 6,
  "multiplier": 1.25,
  "minFee": "1000",
  "ethUsd": "1548.92",
  "last24h": { "settlements": 3, "averageFee": "1008" }
}
```

`minFee` and `averageFee` are in µUSDC. The response also has a plain-language `description`. For how the fee works, see [Fees and credit](/docs/sellers/fees).

<a id="discovery"></a>

## GET /discovery

Reads the [service catalog](/docs/sellers/directory#catalog). Anyone can call it, even from a web page.

```bash
curl "https://facilitator.allotr.xyz/discovery/search?query=weather"
curl "https://facilitator.allotr.xyz/discovery/resources?limit=20"
```

| Parameter | `/discovery/search` | `/discovery/resources` |
|---|---|---|
| `query` | Required. Every word must match | – |
| `limit` | Up to 50, default 20 | Up to 100, default 20 |
| `offset` | – | Where to start, for the next page |
| `payTo` | Only this payment address | Only this payment address |

Search returns its results as `resources`; the full listing returns them as `items`, with `pagination`. Responses may be up to a minute old.
