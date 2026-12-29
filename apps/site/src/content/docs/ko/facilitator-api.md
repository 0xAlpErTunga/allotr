---
title: "퍼실리테이터 API"
description: "x402 결제를 검증·정산하고 서비스 카탈로그를 검색하는 HTTP 엔드포인트와 예시."
---

주소는 `https://facilitator.allotr.xyz`예요. 표준 x402 버전 2와 `exact` 스킴을 따르기 때문에 어떤 x402 라이브러리와도 함께 쓸 수 있어요. 본문과 응답은 JSON이고 요청은 최대 16 KB예요.

| 엔드포인트 | 키 | |
|---|---|---|
| [`POST /verify`](#verify) | 권장 | 서명된 결제를 확인만 하고 전송하지는 않음 |
| [`POST /settle`](#settle) | **필요** | 결제를 체인에 보냄 |
| [`GET /supported`](#supported) | 불필요 | 지원하는 스킴과 네트워크, 전송에 쓰는 주소 |
| [`GET /pricing`](#pricing) | 불필요 | 현재 수수료와 최근 하루 평균 |
| [`GET /discovery/…`](#discovery) | 불필요 | 공개 서비스 카탈로그 |
| `GET /health` | 불필요 | 서비스 작동 여부 |

<a id="body"></a>

## 요청 본문

`/verify`와 `/settle`은 같은 본문을 받아요:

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

- `paymentPayload`는 에이전트가 `PAYMENT-SIGNATURE` 헤더로 보낸 값을 base64에서 디코딩한 거예요.
- `paymentRequirements`는 내 402 응답에 담은 조건이에요. 에이전트가 보낸 값을 쓰지 말고 내 설정에서 가져오세요.
- 금액은 µUSDC(소수점 6자리) 단위의 정수예요: `"10000"`은 0.01 USDC.

키는 헤더에 넣어요:

```
Authorization: Bearer alk_live_…
```

<a id="verify"></a>

## POST /verify

서명, 금액, 주소, 유효 시간, 구매자의 잔액을 확인해요. 체인에는 아무것도 전송하지 않고, 무료예요. 작업을 시작하기 전에 호출하세요.

```json
{ "isValid": true, "payer": "0xBUYER" }
```

```json
{ "isValid": false, "invalidReason": "insufficient_funds", "payer": "0xBUYER" }
```

<a id="settle"></a>

## POST /settle

결제를 체인에 전송하고 확정될 때까지 기다려요. 작업이 성공한 뒤에 호출하세요. 같은 결제로 여러 번 호출해도 안전해요.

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

이 응답을 base64로 인코딩해 `PAYMENT-RESPONSE` 헤더에 담고, 데이터와 함께 에이전트에게 보내세요. 실패 이유의 전체 목록은 [오류와 제한](/ko/docs/sellers/errors)에 있어요.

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

`minFee`와 `averageFee`는 µUSDC 단위예요. 응답에는 수수료를 말로 설명한 `description`도 들어 있어요. 수수료 계산 방식: [수수료와 크레딧](/ko/docs/sellers/fees).

<a id="discovery"></a>

## GET /discovery

[서비스 카탈로그](/ko/docs/sellers/directory#catalog)를 읽어요. 누구나 호출할 수 있고, 웹 페이지에서도 호출할 수 있어요.

```bash
curl "https://facilitator.allotr.xyz/discovery/search?query=weather"
curl "https://facilitator.allotr.xyz/discovery/resources?limit=20"
```

| 매개변수 | `/discovery/search` | `/discovery/resources` |
|---|---|---|
| `query` | 필수. 모든 단어가 일치해야 함 | – |
| `limit` | 최대 50, 기본 20 | 최대 100, 기본 20 |
| `offset` | – | 다음 페이지의 시작 위치 |
| `payTo` | 이 결제 주소의 서비스만 | 이 결제 주소의 서비스만 |

검색 결과는 `resources`에, 전체 목록은 `items`와 `pagination`에 담아 돌려줘요. 응답 내용은 최대 1분 전 것일 수 있어요.
