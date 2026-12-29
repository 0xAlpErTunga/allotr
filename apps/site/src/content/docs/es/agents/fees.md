---
title: "Tarifas para agentes"
description: "El 0,25 % de lo que gastan tus agentes y 0.01 USDC por límite. Qué se cobra, cuándo y qué no."
---

| | Pago por uso |
|---|---|
| Tarifa de uso (el relay envía las recargas desde tu permiso a la billetera del agente y paga el gas) | 0,25 % de lo que gasta el agente, sin mínimo |
| Dar un permiso de gasto (una vez por permiso) | 0.01 USDC |
| Revocaciones | gratis |
| Reembolsos | gratis si desde el último reembolso has pagado al menos 0.01 USDC en tarifas (4 USDC de gasto); si has pagado menos, la diferencia se descuenta del reembolso, junto con la tarifa de uso que quede pendiente |
| Transacciones que envías tú | gratis (pagas tú el gas) |
| Número de transacciones | ilimitado |

<a id="example"></a>

## Un ejemplo

Das un límite y, a lo largo de un mes, tus agentes compran 1.000 respuestas a 0.01 USDC cada una:

| | |
|---|---|
| Pagado a los vendedores | 10 USDC |
| Tarifa de uso, 0,25 % | 0.025 USDC |
| Crear el límite | 0.01 USDC |
| **Total** | **10.035 USDC** |

<a id="when"></a>

## Cuándo se cobra la tarifa de uso

La tarifa de uso solo se cobra sobre el dinero que el agente paga de verdad a los servicios: gastar 10 USDC cuesta
0.025 USDC. Por el dinero que espera en la billetera del agente y por el que se te devuelve no se cobra nada. El relay consulta en la cadena
las transferencias que salen de la billetera del agente (lo que vuelve a ti no cuenta, lo envíe quien lo envíe) y
cobra el 0,25 % del resto en la siguiente recarga, desde tu permiso. Si lo detienes y se te reembolsa lo que queda, la tarifa
pendiente se descuenta del reembolso.

<a id="check"></a>

## Cómo puedes comprobarlo

Cada tarifa y su destinatario van escritos en el mensaje firmado y se ven en la cadena, y las tarifas que salen de tu
permiso cuentan para sus límites (salvo los 0.01 USDC por crearlo). El porcentaje en sí no está en el contrato: lo fijamos
nosotros y anunciamos los cambios con al menos 30 días de antelación ([términos](/es/terms)). Como medida de seguridad,
nuestro software se niega a firmar una tarifa de uso superior al 1 % de lo gastado.

<div class="note">

Los vendedores pagan otra tarifa: [Tarifas y crédito](/es/docs/sellers/fees). Pro cuesta 9 USDC al mes después de la beta: [Pro](/es/docs/pro).

</div>
