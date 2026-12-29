---
title: "Facilitator API'si"
description: "x402 ödemelerini kontrol ve tahsil eden, servis kataloğunda arayan HTTP uç noktaları, örneklerle."
---

Adres: `https://facilitator.allotr.xyz` Standart x402 sürüm 2'yi `exact` şemasıyla konuşur; yani her x402 kütüphanesi kullanabilir. Gövdeler ve cevaplar JSON'dur, istek başına en fazla 16 KB.

| Uç nokta | Anahtar | |
|---|---|---|
| [`POST /verify`](#verify) | Önerilir | İmzalı ödemeyi göndermeden kontrol eder |
| [`POST /settle`](#settle) | **Evet** | Ödemeyi zincire gönderir |
| [`GET /supported`](#supported) | Hayır | Şemalar, ağlar ve gönderen adreslerimiz |
| [`GET /pricing`](#pricing) | Hayır | Güncel ücret ve son günün ortalaması |
| [`GET /discovery/…`](#discovery) | Hayır | Herkese açık servis kataloğu |
| `GET /health` | Hayır | Servis çalışıyor mu |

<a id="body"></a>

## İstek gövdesi

`/verify` ve `/settle` aynı gövdeyi alır:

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

- `paymentPayload`, agent'ın `PAYMENT-SIGNATURE` başlığında gönderdiğinin base64'ten çözülmüş hâlidir.
- `paymentRequirements`, kendi 402 cevabındaki tekliftir. Agent'ın gönderdiğinden değil, kendi ayarlarından al.
- Tutarlar µUSDC cinsinden tam sayıdır (6 ondalık): `"10000"` = 0.01 USDC.

Anahtar bir başlıkta gider:

```
Authorization: Bearer alk_live_…
```

<a id="verify"></a>

## POST /verify

İmzayı, tutarı, adresi, süreyi ve alıcının bakiyesini kontrol eder. Hiçbir şey gönderilmez, ücretsizdir. İşi yapmadan önce çağır.

```json
{ "isValid": true, "payer": "0xBUYER" }
```

```json
{ "isValid": false, "invalidReason": "insufficient_funds", "payer": "0xBUYER" }
```

<a id="settle"></a>

## POST /settle

Ödemeyi gönderir ve onaylanmasını bekler. İş başarılı olduktan sonra çağır. Aynı ödemeyle tekrarlamak güvenlidir.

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

Bu cevabı agent'a, veriyle birlikte, `PAYMENT-RESPONSE` başlığında base64 olarak ver. Bütün nedenler [Hatalar ve sınırlar](/tr/docs/sellers/errors) sayfasında.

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

`minFee` ve `averageFee` µUSDC cinsindendir. Cevapta yazıyla bir `description` da vardır. Ücretin nasıl işlediği: [Ücretler ve kredi](/tr/docs/sellers/fees).

<a id="discovery"></a>

## GET /discovery

[Servis kataloğunu](/tr/docs/sellers/directory#catalog) okur. Herkes çağırabilir, bir web sayfasından da.

```bash
curl "https://facilitator.allotr.xyz/discovery/search?query=weather"
curl "https://facilitator.allotr.xyz/discovery/resources?limit=20"
```

| Parametre | `/discovery/search` | `/discovery/resources` |
|---|---|---|
| `query` | Zorunlu. Her kelime eşleşmeli | – |
| `limit` | En fazla 50, normalde 20 | En fazla 100, normalde 20 |
| `offset` | – | Sonraki sayfa için başlangıç |
| `payTo` | Yalnızca bu ödeme adresi | Yalnızca bu ödeme adresi |

Arama listeyi `resources`, tam liste ise `items` ve `pagination` olarak döner. Cevaplar bir dakika eski olabilir.
