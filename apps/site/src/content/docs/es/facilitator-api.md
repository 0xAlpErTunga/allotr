---
title: "API del facilitador"
description: "Los endpoints HTTP para verificar y liquidar pagos x402 y buscar en el catálogo de servicios, con ejemplos."
---

La dirección es `https://facilitator.allotr.xyz`. Usa el estándar x402 versión 2 con el esquema `exact`, así que sirve cualquier biblioteca x402. Las solicitudes y las respuestas van en JSON, con un máximo de 16 KB por solicitud.

| Endpoint | Clave | |
|---|---|---|
| [`POST /verify`](#verify) | Recomendada | Comprueba un pago firmado sin enviarlo |
| [`POST /settle`](#settle) | **Sí** | Envía el pago a la cadena |
| [`GET /supported`](#supported) | No | Esquemas, redes y las direcciones desde las que enviamos |
| [`GET /pricing`](#pricing) | No | Tarifa actual y media del último día |
| [`GET /discovery/…`](#discovery) | No | El catálogo público de servicios |
| `GET /health` | No | Indica si el servicio funciona |

<a id="body"></a>

## El cuerpo de la solicitud

`/verify` y `/settle` reciben el mismo cuerpo:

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

- `paymentPayload` es lo que el agente envió en la cabecera `PAYMENT-SIGNATURE`, decodificado de base64.
- `paymentRequirements` es la oferta de tu propia respuesta 402. Tómala de tu configuración, no de lo que envió el agente.
- Los importes son enteros en µUSDC (6 decimales): `"10000"` equivale a 0.01 USDC.

La clave va en una cabecera:

```
Authorization: Bearer alk_live_…
```

<a id="verify"></a>

## POST /verify

Comprueba la firma, el importe, la dirección, el plazo y el saldo del comprador. No se envía nada y es gratis. Llámalo antes de hacer el trabajo.

```json
{ "isValid": true, "payer": "0xBUYER" }
```

```json
{ "isValid": false, "invalidReason": "insufficient_funds", "payer": "0xBUYER" }
```

<a id="settle"></a>

## POST /settle

Envía el pago y espera a que se confirme. Llámalo cuando el trabajo haya salido bien. Puedes repetir la llamada con el mismo pago sin riesgo.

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

Devuelve esta respuesta al agente en base64 en la cabecera `PAYMENT-RESPONSE`, junto con los datos. Todos los motivos están en [Errores y límites](/es/docs/sellers/errors).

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

`minFee` y `averageFee` están en µUSDC. La respuesta incluye también una `description` con la explicación en texto. Cómo funciona la tarifa: [Tarifas y crédito](/es/docs/sellers/fees).

<a id="discovery"></a>

## GET /discovery

Lee el [catálogo de servicios](/es/docs/sellers/directory#catalog). Cualquiera puede llamarlo, también desde una página web.

```bash
curl "https://facilitator.allotr.xyz/discovery/search?query=weather"
curl "https://facilitator.allotr.xyz/discovery/resources?limit=20"
```

| Parámetro | `/discovery/search` | `/discovery/resources` |
|---|---|---|
| `query` | Obligatorio. Deben coincidir todas las palabras | – |
| `limit` | Hasta 50; por defecto, 20 | Hasta 100; por defecto, 20 |
| `offset` | – | Dónde empezar, para la página siguiente |
| `payTo` | Solo esta dirección de pago | Solo esta dirección de pago |

La búsqueda devuelve la lista en `resources`; el listado completo, en `items` con `pagination`. Las respuestas pueden llevar un minuto de retraso.
