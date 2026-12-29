---
title: "结算服务 API"
description: "用于验证和结算 x402 付款、搜索服务目录的 HTTP 端点，附示例。"
---

地址是 `https://facilitator.allotr.xyz`。它采用标准的 x402 第 2 版和 `exact` 方案，任何 x402 库都可以使用。请求体和返回内容均为 JSON，每个请求最大 16 KB。

| 端点 | 密钥 | |
|---|---|---|
| [`POST /verify`](#verify) | 建议带上 | 检查已签名的付款，但不发送 |
| [`POST /settle`](#settle) | **需要** | 将付款发送到链上 |
| [`GET /supported`](#supported) | 不需要 | 方案、网络和我们的发送地址 |
| [`GET /pricing`](#pricing) | 不需要 | 当前费用和最近一天的平均值 |
| [`GET /discovery/…`](#discovery) | 不需要 | 公开的服务目录 |
| `GET /health` | 不需要 | 服务是否正常 |

<a id="body"></a>

## 请求体

`/verify` 和 `/settle` 使用相同的请求体：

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

- `paymentPayload` 是智能体在 `PAYMENT-SIGNATURE` 请求头中发送的内容，经过 base64 解码。
- `paymentRequirements` 是你自己 402 响应中的报价。请从你自己的配置中读取，不要使用智能体发来的内容。
- 金额是以 µUSDC（6 位小数）为单位的整数：`"10000"` 即 0.01 USDC。

密钥放在请求头中：

```
Authorization: Bearer alk_live_…
```

<a id="verify"></a>

## POST /verify

检查签名、金额、地址、有效时间和买家余额。它不会发送任何交易，也不收费。请在处理请求之前调用。

```json
{ "isValid": true, "payer": "0xBUYER" }
```

```json
{ "isValid": false, "invalidReason": "insufficient_funds", "payer": "0xBUYER" }
```

<a id="settle"></a>

## POST /settle

发送付款并等待确认。请在请求处理成功后调用。用同一笔付款重复调用是安全的。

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

把这个结果用 base64 编码后放进 `PAYMENT-RESPONSE` 响应头，连同数据一起返回给智能体。所有原因见[错误与限制](/zh/docs/sellers/errors)。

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

`minFee` 和 `averageFee` 以 µUSDC 为单位。返回内容里还有一段文字说明 `description`。费用规则见[费用与额度](/zh/docs/sellers/fees)。

<a id="discovery"></a>

## GET /discovery

读取[服务目录](/zh/docs/sellers/directory#catalog)。任何人都可以调用，在网页里也可以直接调用。

```bash
curl "https://facilitator.allotr.xyz/discovery/search?query=weather"
curl "https://facilitator.allotr.xyz/discovery/resources?limit=20"
```

| 参数 | `/discovery/search` | `/discovery/resources` |
|---|---|---|
| `query` | 必填。必须匹配所有词 | – |
| `limit` | 最多 50，默认 20 | 最多 100，默认 20 |
| `offset` | – | 起始位置，用于翻页 |
| `payTo` | 只返回此收款地址的端点 | 只返回此收款地址的端点 |

搜索接口在 `resources` 中返回列表，完整列表接口则返回 `items` 和 `pagination`。结果可能有一分钟的延迟。
