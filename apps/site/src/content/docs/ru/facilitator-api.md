---
title: "API фасилитатора"
description: "HTTP-эндпоинты для проверки и проведения платежей x402 и поиска по каталогу сервисов, с примерами."
---

Адрес: `https://facilitator.allotr.xyz`. Работает по стандарту x402 версии 2 со схемой `exact`, поэтому подходит любая библиотека x402. Тело запроса и ответ — в формате JSON, запрос — до 16 КБ.

| Эндпоинт | Ключ | |
|---|---|---|
| [`POST /verify`](#verify) | Рекомендуется | Проверяет подписанный платёж, не отправляя его |
| [`POST /settle`](#settle) | **Да** | Отправляет платёж в блокчейн |
| [`GET /supported`](#supported) | Нет | Схемы, сети и адреса, с которых мы отправляем |
| [`GET /pricing`](#pricing) | Нет | Текущая комиссия и средняя за сутки |
| [`GET /discovery/…`](#discovery) | Нет | Публичный каталог сервисов |
| `GET /health` | Нет | Работает ли сервис |

<a id="body"></a>

## Тело запроса

`/verify` и `/settle` принимают одинаковое тело:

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

- `paymentPayload` — то, что агент прислал в заголовке `PAYMENT-SIGNATURE`, раскодированное из base64.
- `paymentRequirements` — условия оплаты из вашего собственного ответа 402. Берите их из своих настроек, а не из того, что прислал агент.
- Суммы — целые числа в µUSDC (6 знаков): `"10000"` — это 0.01 USDC.

Ключ передаётся в заголовке:

```
Authorization: Bearer alk_live_…
```

<a id="verify"></a>

## POST /verify

Проверяет подпись, сумму, адрес, срок и баланс покупателя. Ничего не отправляет и ничего не стоит. Вызывайте до выполнения работы.

```json
{ "isValid": true, "payer": "0xBUYER" }
```

```json
{ "isValid": false, "invalidReason": "insufficient_funds", "payer": "0xBUYER" }
```

<a id="settle"></a>

## POST /settle

Отправляет платёж и ждёт подтверждения. Вызывайте после успешной работы. Повторный вызов с тем же платежом безопасен.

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

Верните этот ответ агенту в base64 в заголовке `PAYMENT-RESPONSE` вместе с данными. Все причины — на странице [«Ошибки и ограничения»](/ru/docs/sellers/errors).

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

`minFee` и `averageFee` указаны в µUSDC. Есть в ответе и текстовое описание — в поле `description`. Как устроена комиссия: [«Комиссии и кредит»](/ru/docs/sellers/fees).

<a id="discovery"></a>

## GET /discovery

Возвращает данные из [каталога сервисов](/ru/docs/sellers/directory#catalog). Запрашивать их может кто угодно, в том числе с веб-страницы.

```bash
curl "https://facilitator.allotr.xyz/discovery/search?query=weather"
curl "https://facilitator.allotr.xyz/discovery/resources?limit=20"
```

| Параметр | `/discovery/search` | `/discovery/resources` |
|---|---|---|
| `query` | Обязательно. Должны совпасть все слова | – |
| `limit` | До 50, по умолчанию 20 | До 100, по умолчанию 20 |
| `offset` | – | С какой записи начать, для следующей страницы |
| `payTo` | Только этот платёжный адрес | Только этот платёжный адрес |

Поиск возвращает результаты в поле `resources`, а полный перечень приходит в поле `items` вместе с `pagination`. Данные в ответах могут отставать на минуту.
