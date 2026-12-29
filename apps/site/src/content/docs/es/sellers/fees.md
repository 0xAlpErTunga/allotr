---
title: "Tarifas y crédito"
description: "Cuánto cuesta una liquidación, cuándo se cobran las tarifas y qué límite poner para que las ventas no se detengan."
---

El pago del comprador te llega íntegro. Nuestra tarifa va aparte: se acumula como una pequeña deuda y se cobra del permiso de tarifas que diste.

<a id="price"></a>

## Tarifa

Por cada liquidación correcta pagas el costo **real** del gas de esa transacción (ejecución en L2 + tarifa de
datos de L1, según el recibo) × ETH/USD (Chainlink) × **1.25**, con un mínimo de **0.001 USDC**. La verificación
(`/verify`), las liquidaciones fallidas y las solicitudes rechazadas son gratis. No hay un cupo gratuito. Valores
actuales: `GET /pricing`.

Al vender [sin código](/es/docs/sellers/no-code) se añade el 2 % de cada venta.

<a id="example"></a>

### Un ejemplo

El 25 % sobre el gas es el margen de Allotr. Ejemplo con una liquidación medida (unos 86k de gas, unos 0.00128 USDC de
gas cada una): 1.000 liquidaciones te cuestan unos **1.60 USDC**, de los que 1.28 USDC son gas pagado a la red y
**0.32 USDC** se los queda Allotr. Los precios del gas cambian, y con ellos estas cifras; cuando el gas cuesta menos de
0.0008 USDC, se aplica el mínimo de 0.001 y 1.000 liquidaciones cuestan 1 USDC.

<a id="collection"></a>

## Cobro

Las tarifas se acumulan primero como deuda; cuando la deuda supera el **umbral de cobro** (al menos
0.10 USDC, desde 0.02 USDC en una cuenta nueva; más si sube el gas) o la tarifa más antigua cumple 24 horas, el cobrador de tarifas la retira de tu permiso de
tarifas en una sola transacción. El gas de ese retiro lo paga Allotr. Ejemplo: un vendedor con 1000 liquidaciones
al día ve ~16 retiros al día; uno con 20 liquidaciones al día ve uno.

<a id="credit"></a>

## Comprobación de crédito

Antes de cada `/settle`, comprobamos que tu deuda pendiente + la mayor tarifa posible de
esta liquidación no supere el menor de estos valores:

- lo que se puede retirar en ese momento de tus permisos de tarifas (límite del permiso, USDC en tu billetera, autorización
  que diste al contrato),
- el **tope de deuda:** al menos 0.50 USDC (1.25 × el umbral) para una cuenta nueva, que se alcanza poco a poco: empieza en unos 0.06 USDC y crece con cada retiro; al menos 1 USDC (3 × el umbral) para una cuenta que ha
  pagado al menos 1 USDC, tiene 7 días y cuyo último retiro no falló.

<div class="note care">

Si lo supera, la liquidación **no se envía** y se devuelve 402 ([Errores y límites](/es/docs/sellers/errors)). Dicho de otro modo, si tu permiso de tarifas se
agota o vence, tus ventas se detienen; mantén el límite holgadamente por encima de tu volumen y presta atención a
`fee_grant.low`. No ajustes demasiado el límite del permiso: es un tope, no una factura; solo se retiran las
tarifas realmente acumuladas. Como regla aproximada: límite diario ≈ liquidaciones al día × tarifa media (`/pricing`) × 3, al
menos 1 USDC (por ejemplo 1000 liquidaciones al día × ~0.0015 → ~5 USDC).

</div>

### ¿Se descuenta la tarifa del pago?

No. Recibes el pago completo; las tarifas se retiran aparte, por lotes, de tu
permiso de tarifas.

### ¿Por qué un permiso de tarifas en lugar de una factura?

Porque adelantamos el gas de la liquidación, el permiso
limita el riesgo de impago a una cantidad pequeña y conocida (el tope de deuda). No hay tarjeta ni factura, y abrir una
cuenta lleva unos minutos.
