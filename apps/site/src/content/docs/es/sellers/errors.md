---
title: "Errores y límites"
description: "Qué puede responder el facilitador sobre un pago o una solicitud, si debes entregar y cuándo volver a preguntar."
---

Un pago no válido no es un error HTTP: `/verify` y `/settle` responden **200** y el resultado está en el cuerpo.

- `/verify`: `isValid`, e `invalidReason` cuando es false.
- `/settle`: `success`, y `errorReason` cuando es false.

<div class="note care">

**Entrega solo cuando `success` sea `true`.** Si ya hiciste el trabajo y el pago falló, no envíes el resultado.

</div>

<a id="again"></a>

## Vuelve a preguntar

El pago aún puede ser válido. Vuelve a enviar la misma solicitud.

- **`settlement_pending`**: la transacción se ha enviado pero aún no está confirmada; su hash está en `transaction`. Vuelve a
  enviar la misma solicitud `/settle` pasados unos segundos.
- **`settlement_in_progress`**: el pago se está liquidando ahora mismo o todavía no se ha podido enviar. Vuelve a enviar la misma solicitud en unos segundos. `/verify` también puede dar esta respuesta; en ese caso, vuelve a preguntar antes de hacer el trabajo. El motivo está en el campo de mensaje (`errorMessage`, o `invalidMessage` en `/verify`).
- **`unexpected_verify_error`** o **`unexpected_settle_error`**: no hemos podido comprobarlo, por ejemplo, porque no se podía leer la cadena. No se envió nada. Puedes reintentar el mismo pago dentro de un momento.
- **`invalid_exact_evm_facilitator_insufficient_balance`**: el problema es nuestro; el pago está bien. Vuelve a intentarlo
  dentro de un momento.

Puedes repetir una solicitud `/settle` sin riesgo: un pago firmado solo puede mover dinero una vez y se te cobra una sola tarifa.

<a id="refused"></a>

## El pago se rechaza

- **`address_not_allowed`**: la dirección del comprador o la tuya está en una lista de sanciones. No entregues; volver a preguntar no servirá de nada.
- **`insufficient_funds`**: el comprador no tiene suficientes USDC. Responde 402 otra vez.
- **`invalid_exact_evm_payload_authorization_valid_before`**: el pago firmado ha caducado. Responde 402 otra vez; si tu
  trabajo tarda mucho, sube `maxTimeoutSeconds`.
- **`invalid_exact_evm_payload_authorization_value_mismatch`** o **`invalid_exact_evm_payload_recipient_mismatch`**: el
  importe o la dirección no son los que pediste. No entregues, y comprueba que envías las mismas condiciones de pago a
  `/verify` y a `/settle`.
- **`invalid_exact_evm_nonce_already_used`** o **`duplicate_settlement`**: este pago ya se liquidó para una solicitud
  anterior. No entregues por segunda vez.
- **`invalid_exact_evm_smart_wallet_unsupported`** o **`invalid_exact_evm_unsupported_signature`**: el comprador paga desde una billetera inteligente, y todavía no podemos liquidar esos pagos. Tiene que pagar desde una billetera normal.

<a id="http"></a>

## Errores HTTP

Se refieren a la solicitud, no al pago.

| Código | `error` | Significado | Qué hacer |
|---|---|---|---|
| 400 | — | cuerpo mal formado (falta `x402Version`, `paymentPayload` o `paymentRequirements`) | corrige la solicitud |
| 401 | `api_key_required` | no hay clave en `/settle`, o la clave no es válida o está revocada | crea / revisa una clave en el panel |
| 402 | `fee_credit_insufficient` | no hay crédito de tarifas suficiente: no hay permiso de tarifas, no le queda suficiente o se llegó al tope de deuda | lee el campo `message`; da un permiso nuevo en el panel (Configuración, paso 1); si llegaste al tope de deuda, se libera tras el siguiente retiro |
| 403 | `pay_to_not_allowed` | `payTo` no es una dirección permitida | añade la dirección en el panel (Configuración, paso 3) |
| 403 | `region_blocked` | la cuenta se usa desde hace más de una semana en un [país en el que no operamos](/es/docs/troubleshooting#countries) | abre el panel desde otro país |
| 413 | — | cuerpo de más de 16 KB | — |
| 429 | `rate_limited` | demasiadas solicitudes; espera lo que indique la cabecera `Retry-After` | — |
| 500 | `internal_error` | error inesperado | vuelve a intentarlo; si sigue, avísanos |
| 503 | `sanctions_unavailable` | ahora no se puede leer la lista de sanciones | inténtalo de nuevo en un minuto |

<a id="limits"></a>

## Límites de frecuencia

120 solicitudes por minuto por IP (`/verify`, `/supported`, `/pricing`); 10 liquidaciones
por segundo y 300 por minuto por clave (para un mismo comprador, unas 8 y 240 como máximo); 30 intentos por minuto por IP con una clave no válida.
Envía tu clave también con `/verify`: así se le aplican los mismos límites que `/settle`, y un pago que no podríamos liquidar para ti (dirección no permitida, crédito de tarifas insuficiente) se rechaza antes de que hagas el trabajo.

<a id="payment-limits"></a>

## Otros límites

| | |
|---|---|
| Claves API por cuenta | 20 |
| Direcciones de webhook por cuenta | 5 |
| Dominios verificados por cuenta | 10 |
