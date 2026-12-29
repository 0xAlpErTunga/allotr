---
title: "Webhooks"
description: "Mensajes firmados a tu servidor cuando un pago se liquida, falla o tu permiso de tarifas se agota."
---

Opcional. Cuando ocurre un evento, Allotr envía por POST un cuerpo JSON firmado a la URL **https** que fijes en el
panel. Los webhooks no afectan al flujo de pago del agente: tu servidor ya conoce al momento el resultado de la
liquidación por la respuesta de `/settle`; los webhooks son para contabilidad, registro de pedidos y alertas.

<a id="setup"></a>

## Configúralo

En el panel: **Vendedores → Configuración → Webhooks** → URL y eventos → «Añadir URL (firma)». El **secreto de firma**
(`whsec_…`) se muestra una vez. «Enviar prueba» entrega un evento `ping`.

<a id="events"></a>

## Eventos

| Evento | Cuándo | `data` |
|---|---|---|
| `settlement.succeeded` | la liquidación está en la cadena; se envía cuando se ha calculado la tarifa (unos segundos). Si la tarifa no se puede calcular en 2 minutos, `fee: null` | `transaction`, `payer`, `payTo`, `amount`, `fee`, `settledAt` |
| `settlement.failed` | `/settle` devolvió un fallo (pago no válido, sin saldo…) | `payer`, `payTo`, `amount`, `reason`, `transaction` |
| `settlement.rejected` | no se intentó liquidar porque no había crédito suficiente (402); como mucho una vez cada 10 minutos por cuenta | `payTo`, `amount`, `reason` |
| `fees.collected` | se retiraron tarifas acumuladas de tu permiso de tarifas | `collection`, `grantId`, `amount`, `transaction`, `charges` |
| `fee_grant.low` | lo que se puede retirar de tus permisos de tarifas se está agotando (menos de 2 × el tope de deuda; una vez) | `collectable`, `debtCap`, `grants` |
| `ping` | prueba desde el panel | `message` |

<div class="note good">

Si solo eliges uno, que sea `fee_grant.low`: te avisa antes de que tus ventas se detengan.

</div>

<a id="body"></a>

## Qué llega

```json
{
  "id": "evt_…",
  "type": "settlement.succeeded",
  "created": 1795948688,
  "network": "eip155:8453",
  "data": { "transaction": "0x…", "payer": "0x…", "payTo": "0x…", "amount": "1000", "fee": "1824", "settledAt": 1795948687 }
}
```

Los importes son cadenas en µUSDC (6 decimales): `"1000"` = 0.001 USDC.

**Cabeceras:** `Allotr-Signature: t=<segundos unix>,v1=<hex>`, `Allotr-Event-Id`, `Allotr-Event-Type`.

<a id="verify"></a>

## Comprueba la firma

**Verifica la firma** (`v1` = HMAC-SHA256(secreto, `"<t>.<cuerpo en bruto>"`)). Verifica contra el **texto en bruto
antes** de interpretarlo como JSON; recházalo si `t` tiene más de 5 minutos (contra repeticiones):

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

## Entrega y reintentos

- Devuelve **2xx** = entregado. Cualquier otra cosa (tiempo de espera de 10 s, incluido 3xx; no se siguen
  redirecciones) se reintenta: 30 s, 2 min, 10 min, 30 min, 1 h, 3 h, 6 h, 12 h (9 intentos en total, alrededor de un
  día).
- **Al menos una vez:** el mismo evento puede llegar más de una vez; elimina duplicados por `id`. El orden no está
  garantizado.
- Una URL que no recibe nada durante 3 días se desactiva; puedes volver a activarla en el panel. El panel muestra las
  entregas recientes y los motivos de fallo.
- La URL tiene que ser una dirección https pública (se rechazan direcciones locales o de red privada). Como mucho
  5 URL por cuenta.
