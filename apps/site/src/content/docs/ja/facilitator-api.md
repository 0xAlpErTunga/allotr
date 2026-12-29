---
title: "ファシリテーター API"
description: "x402 の支払いの検証と精算、サービスカタログの検索に使う HTTP エンドポイントを、例とともに説明します。"
---

アドレスは `https://facilitator.allotr.xyz` です。標準の x402 バージョン 2 と `exact` スキームに対応しているので、どの x402 ライブラリでも使えます。本文と応答は JSON で、リクエストは 16 KB までです。

| エンドポイント | キー | |
|---|---|---|
| [`POST /verify`](#verify) | 推奨 | 署名済みの支払いを送信せずに検証 |
| [`POST /settle`](#settle) | **必要** | 支払いをチェーンに送信 |
| [`GET /supported`](#supported) | 不要 | スキーム、ネットワーク、送信元アドレス |
| [`GET /pricing`](#pricing) | 不要 | 現在の手数料と直近 1 日の平均 |
| [`GET /discovery/…`](#discovery) | 不要 | 公開サービスカタログ |
| `GET /health` | 不要 | 稼働状況の確認 |

<a id="body"></a>

## リクエストの本文

`/verify` と `/settle` の本文は同じです。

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

- `paymentPayload` は、エージェントが `PAYMENT-SIGNATURE` ヘッダーで送ったものを base64 からデコードしたものです。
- `paymentRequirements` は、あなた自身の 402 応答で示した条件です。エージェントが送ったものではなく、自分の設定から取ってください。
- 金額は µUSDC（小数 6 桁）の整数です。たとえば `"10000"` は 0.01 USDC です。

キーはヘッダーで渡します。

```
Authorization: Bearer alk_live_…
```

<a id="verify"></a>

## POST /verify

署名、金額、アドレス、有効時間、購入者の残高を確認します。チェーンには何も送信せず、無料です。処理の前に呼び出してください。

```json
{ "isValid": true, "payer": "0xBUYER" }
```

```json
{ "isValid": false, "invalidReason": "insufficient_funds", "payer": "0xBUYER" }
```

<a id="settle"></a>

## POST /settle

支払いを送信し、確定するまで待ちます。処理が成功したあとに呼び出してください。同じ支払いで繰り返し呼び出しても安全です。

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

この応答を base64 にして `PAYMENT-RESPONSE` ヘッダーに入れ、データと一緒にエージェントへ返します。理由の一覧は[エラーと上限](/ja/docs/sellers/errors)にあります。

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

`minFee` と `averageFee` の単位は µUSDC です。応答には、説明文の `description` も含まれます。手数料のしくみは[手数料とクレジット](/ja/docs/sellers/fees)で説明しています。

<a id="discovery"></a>

## GET /discovery

[サービスカタログ](/ja/docs/sellers/directory#catalog)を読み取ります。誰でも呼び出せ、Web ページから直接呼び出すこともできます。

```bash
curl "https://facilitator.allotr.xyz/discovery/search?query=weather"
curl "https://facilitator.allotr.xyz/discovery/resources?limit=20"
```

| パラメーター | `/discovery/search` | `/discovery/resources` |
|---|---|---|
| `query` | 必須。すべての語に一致するものを返す | – |
| `limit` | 50 まで、初期値は 20 | 100 まで、初期値は 20 |
| `offset` | – | 次のページの開始位置 |
| `payTo` | この支払いアドレスのものだけを返す | この支払いアドレスのものだけを返す |

検索は `resources`、全件の一覧は `items` と `pagination` で返ります。応答の内容は、最大で 1 分ほど古い場合があります。
