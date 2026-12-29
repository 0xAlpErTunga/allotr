---
title: "Cobra a agentes de IA"
description: "Cobra a los agentes por llamada, en USDC, directo a tu billetera. Dos formas de hacerlo y los endpoints del facilitador que hay detrás."
---

Un agente que quiere tus datos consulta tu API, recibe el precio, paga y obtiene la respuesta. El protocolo que usa para ello es [x402](https://www.x402.org/). Allotr se ocupa de la parte de blockchain: comprueba cada pago, lo envía a Base y paga el gas. El dinero va del agente directamente a tu dirección. Nosotros nunca lo guardamos.

<a id="two-ways"></a>

## Dos formas de vender

<div class="ways">
<div>

### Sin código

Tienes una API que funciona con una clave. Pones el precio en el panel y los agentes la llaman a través de una dirección que te damos.

- No cambias nada en tu servidor
- Endpoints `GET` que responden con JSON
- Desde 0.01 USDC por llamada
- 2 % de cada venta más la tarifa de liquidación

[Vender sin código →](/es/docs/sellers/no-code)

</div>
<div>

### En tu servidor

Añades x402 a tu API con unas líneas y usas Allotr como facilitador.

- Cualquier método, cualquier respuesta
- Tu dirección, tus reglas
- El precio que quieras
- Solo la tarifa de liquidación

[Conecta tu servidor →](/es/docs/sellers/server)

</div>
</div>

Las dos usan la misma cuenta de vendedor, las mismas direcciones de pago y el mismo permiso de tarifas. Puedes empezar sin código y pasar a tu servidor más adelante.

<a id="account"></a>

## Configura tu cuenta

Abre [app.allotr.xyz/app/sellers](https://app.allotr.xyz/app/sellers), inicia sesión y vincula la billetera que recibirá los pagos. Después, en la página **Configuración**:

<ol class="steps">
<li>

### Da un permiso de tarifas

Las tarifas no se descuentan de tus ventas. Se acumulan y se cobran de este pequeño permiso. Los valores sugeridos son 1 USDC al día, 5 USDC en total y 90 días. Firmas dos veces; es gratis y no hace falta ETH, pero la billetera debe tener al menos 0.10 USDC.

</li>
<li>

### Crea una clave API

Tu servidor la envía al liquidar un pago. Empieza por `alk_live_` y se muestra una sola vez; guárdala en los secretos de tu servidor. Para vender sin código no hace falta.

</li>
<li>

### Revisa tus direcciones de pago

Solo liquidamos a direcciones de esta lista. Tus billeteras vinculadas se añaden al crear la primera clave. Una clave robada no puede desviar tus ventas.

</li>
</ol>

<div class="note care">

**Si el permiso de tarifas se agota, tus ventas se detienen.** Ocurre cuando el permiso llega a uno de sus límites, cuando vence o cuando a la billetera le faltan USDC. Mantén el límite diario muy por encima de lo que esperas pagar. Es solo un tope: únicamente se cobran las tarifas reales.

</div>

<a id="connect"></a>

## Conecta tu servidor

Los precios y el lado del agente siguen siendo x402 estándar. Lo que añades es la dirección del facilitador y tu clave. Paso a paso: [Conecta tu servidor](/es/docs/sellers/server).

<div class="tabs">
<div data-label="@x402/hono">

```ts
import { Hono } from "hono";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { HTTPFacilitatorClient } from "@x402/core/server";

const facilitator = new HTTPFacilitatorClient({
  url: "https://facilitator.allotr.xyz",
  // /settle needs a key; send it with /verify too, so your own limits apply.
  createAuthHeaders: async () => ({
    verify: { Authorization: `Bearer ${process.env.ALLOTR_FACILITATOR_KEY}` },
    settle: { Authorization: `Bearer ${process.env.ALLOTR_FACILITATOR_KEY}` },
  }),
});

const resourceServer = new x402ResourceServer(facilitator).register("eip155:8453", new ExactEvmScheme());

const app = new Hono();
app.use(
  paymentMiddleware(
    {
      "GET /api/data": {
        accepts: [{ scheme: "exact", price: "$0.01", network: "eip155:8453", payTo: "0xYOUR_WALLET" }],
        description: "Example paid data",
      },
    },
    resourceServer,
  ),
);
app.get("/api/data", (c) => c.json({ ok: true }));
```

</div>
<div data-label="@allotrxyz/server">

Nuestro propio middleware para Hono. Los precios son importes en USDC; pon `ALLOTR_NETWORK=base` para la red principal
de Base (por defecto es Base Sepolia).

```bash
npm install @allotrxyz/server hono viem
```

```ts
import { Hono } from "hono";
import { paymentMiddleware, httpFacilitator } from "@allotrxyz/server";

const facilitator = httpFacilitator("https://facilitator.allotr.xyz", { apiKey: process.env.ALLOTR_FACILITATOR_KEY });

const app = new Hono();
app.use(
  paymentMiddleware(facilitator, {
    "GET /api/data": { price: "0.01", payTo: "0xYOUR_WALLET", description: "Example paid data" },
  }),
);
app.get("/api/data", (c) => c.json({ ok: true }));
```

</div>
<div data-label="Cualquier lenguaje">

Llama directamente a los dos endpoints de abajo, en este orden: **verificar, hacer el trabajo, liquidar si salió bien**. Así nunca se cobra una solicitud fallida.

```bash
curl https://facilitator.allotr.xyz/supported
```

</div>
</div>

<a id="endpoints"></a>

## Los endpoints del facilitador

La dirección es `https://facilitator.allotr.xyz`. Funciona en Base (`eip155:8453`) con x402 versión 2 y el esquema `exact`.

| Endpoint | Clave | Qué hace |
|---|---|---|
| `POST /verify` | Recomendada | Comprueba un pago firmado sin enviarlo. Gratis |
| `POST /settle` | **Sí** | Envía el pago a la cadena y devuelve la transacción |
| `GET /supported` | No | Esquemas, redes y direcciones desde las que enviamos |
| `GET /pricing` | No | Tarifa actual y media de las últimas 24 horas |

`/verify` y `/settle` reciben el mismo cuerpo. Envía en ambos la cabecera `Authorization: Bearer alk_live_…`:

```json
{ "x402Version": 2, "paymentPayload": { }, "paymentRequirements": { } }
```

`/verify` también responde sin clave. Si envías la tuya, se aplican tus propios límites, y un pago que no podríamos liquidar para ti (dirección fuera de tu lista, crédito de tarifas insuficiente) se rechaza antes de que hagas el trabajo.

Un pago no válido no es un error HTTP: el estado es 200 y el motivo está en el cuerpo.

<div class="note">

**`settlement_pending` y `settlement_in_progress` no son errores.** El pago está en camino o todavía no se ha podido enviar. Repite la misma solicitud al cabo de unos segundos; si la respuesta vino de `/verify`, vuelve a consultar antes de hacer el trabajo. Todas las respuestas: [Errores y límites](/es/docs/sellers/errors).

</div>

Ejemplos de cada endpoint: [API del facilitador](/es/docs/facilitator-api).

<a id="cost"></a>

## Cuánto cuesta

Por cada liquidación correcta pagas el costo real del gas × 1.25, con un mínimo de 0.001 USDC. Las comprobaciones, los pagos fallidos y las solicitudes rechazadas son gratis. Si un agente te paga 0.01 USDC, recibes 0.01 USDC. Cuando lo medimos, 1.000 liquidaciones costaron unos 1.60 USDC. Más en [Tarifas y crédito](/es/docs/sellers/fees).

<a id="security"></a>

## Seguridad

- **Una clave API no puede mover dinero:** solo autoriza la orden «liquida este pago». Aunque se filtre, las liquidaciones
  solo pueden ir a **tus direcciones permitidas**; quien la robe no puede liquidar pagos a su propia dirección y cargarte a
  ti la tarifa. Revócala en el panel en cuanto te des cuenta. Allotr solo guarda el hash SHA-256 de la clave.
- **El permiso de tarifas está limitado:** el cobrador de tarifas nunca retira más de lo que permiten los límites diario y total
  del permiso, y solo las tarifas acumuladas. El permiso está en la cadena; puedes revocarlo desde el panel o directamente en el
  contrato.
- **Cada vendedor va por separado:** los pagos fallidos se cuentan por vendedor y cualquier medida se aplica solo al vendedor afectado. Mientras dure, algunos pagos a ese vendedor pueden tardar unos segundos más, o puede que el comprador tenga que intentarlo de nuevo.

El resto, incluido el contrato por el que pasan algunos pagos, está en [Arquitectura y seguridad](/es/docs/security).

<a id="test"></a>

## Pruébalo sin dinero real

El mismo servicio funciona en Base Sepolia con USDC de prueba: panel
`https://testnet.allotr.xyz/app/`, facilitador `https://facilitator-testnet.allotr.xyz`, red `eip155:84532`. Allí las
claves empiezan por `alk_test_`.
