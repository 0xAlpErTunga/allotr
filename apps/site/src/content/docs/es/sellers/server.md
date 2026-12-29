---
title: "Conecta tu servidor"
description: "Añade x402 a tu API con Allotr como facilitador: cuenta, clave, código y qué revisar antes de publicar."
---

Tu servidor pone el precio y hace el trabajo. Allotr comprueba el pago, lo envía en Base y paga el gas.

<ol class="flow">
<li data-from="Agente" data-to="Tu servidor"><span>Pide los datos</span></li>
<li data-from="Tu servidor" data-to="Agente"><span>Responde 402 con el precio y tu dirección</span></li>
<li data-from="Agente" data-to="Tu servidor"><span>Vuelve a pedirlos con un pago firmado</span></li>
<li data-from="Tu servidor" data-to="Allotr"><span><code>/verify</code>, luego tu trabajo, luego <code>/settle</code></span></li>
<li data-from="Tu servidor" data-to="Agente"><span>Entrega los datos y un recibo</span></li>
</ol>

<a id="setup"></a>

## Configura tu cuenta

Necesitas una billetera de cripto que funcione en el navegador (una extensión o el navegador que lleva la app de una
billetera). Entra en `https://app.allotr.xyz/app/sellers`, inicia sesión con un código por correo, Google o una billetera y
vincula la billetera que recibe tus pagos. La página **Configuración** tiene cuatro pasos:

<ol class="steps">
<li>

### Permiso de tarifas

«Dar a Allotr un permiso de tarifas» da a nuestro cobrador de tarifas un permiso limitado (en la
cadena, en el contrato SpendController) para retirar de tu billetera **solo las tarifas del facilitador acumuladas**.

- Los valores que vienen rellenados (como mucho 1 USDC al día, 5 USDC en total, 90 días) son una sugerencia; ajústalos a
tu volumen de ventas (hay una fórmula aproximada [en Tarifas y crédito](/es/docs/sellers/fees)). Un permiso no se puede editar después:
para otros límites, da uno nuevo y revoca el anterior.
- Firmas dos veces (`permit` de USDC + el permiso); no hace falta ETH. Este permiso es gratis, pero tu billetera debe
tener al menos **0.10 USDC** (contra el spam con claves vacías).
- Consejo: dalo **desde la billetera que recibe los pagos**; cada venta lleva dinero allí y las tarifas se pagan de ahí.
- **Si el permiso se agota, las liquidaciones se detienen:** cuando se acaba un límite, el permiso vence o a tu billetera
le faltan USDC, las nuevas liquidaciones se rechazan con 402 (`fee_credit_insufficient`) hasta que des uno nuevo. El
[webhook](/es/docs/sellers/webhooks) `fee_grant.low` te avisa antes de que pase. Revocar el permiso también detiene tus liquidaciones.

</li>
<li>

### Clave API

«Crear clave» (firma). La clave (`alk_live_…`) se muestra **una sola vez**; guárdala en los secretos de tu
servidor. Los ejemplos de abajo la leen de la variable de entorno `ALLOTR_FACILITATOR_KEY`. Usa una clave distinta por
servidor; puedes tener hasta 20 claves activas y revocarlas una a una.

</li>
<li>

### Direcciones de pago (payTo)

Solo se liquida a direcciones de esta lista. Cuando creas tu primera clave, tus
billeteras vinculadas se añaden solas; añadir o quitar otra dirección necesita una firma.

</li>
<li>

### Añádelo a tu servidor

La sección de abajo muestra cómo.

</li>
</ol>

Allotr no está disponible en [algunos países](/es/docs/troubleshooting#countries).

<a id="connect"></a>

## Añádelo a tu código

Lo único que cambia en tu servidor es la **URL del facilitador** y la cabecera con la **clave API** que se añade a las
solicitudes `/settle`. Los precios, `payTo`, los endpoints de pago y el lado del agente siguen igual.

<a id="official"></a>

### Paquetes oficiales de x402 (`@x402/hono`)

Verificado en vivo con `@x402/core` 2.31.0, `@x402/hono` 2.31.0 y `@x402/evm` 2.31.0:

```ts
import { Hono } from "hono";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { HTTPFacilitatorClient } from "@x402/core/server";

const facilitator = new HTTPFacilitatorClient({
  url: "https://facilitator.allotr.xyz",
  // /settle needs a key; send it with /verify too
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

La dirección `payTo` tiene que estar en tu lista **Direcciones de pago** del panel; si no, la liquidación devuelve 403.

Estos paquetes también hablan con el facilitador mediante `HTTPFacilitatorClient` de `@x402/core`: pasa `url` y
`createAuthHeaders` igual que arriba. Si tienes problemas, avísanos.

<a id="own-package"></a>

### `@allotrxyz/server`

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

Verifica el pago, ejecuta tu handler y solo liquida si el handler terminó bien. Si una liquidación tarda más de lo
normal, vuelve a preguntar por sí solo (durante 45 segundos como máximo).

<a id="any-language"></a>

### Otro lenguaje / tu propio código x402

Llama a dos endpoints desde tu código. La página [API del facilitador](/es/docs/facilitator-api) los muestra con ejemplos. Orden recomendado (el flujo x402 por defecto): **verificar → hacer el trabajo → liquidar si salió bien**. No liquides
una solicitud fallida.

<a id="before-live"></a>

## Antes de publicar

- **Prueba primero en la red de pruebas.** Solo cambian la dirección del facilitador, la red y la clave: [Redes y direcciones](/es/docs/networks).
- **Contempla el «todavía no».** `settlement_pending` y `settlement_in_progress` significan volver a preguntar en unos segundos, no un fallo: [Errores y límites](/es/docs/sellers/errors).
- **Deja margen en el permiso de tarifas.** Si se agota, tus ventas se detienen: [Tarifas y crédito](/es/docs/sellers/fees).

La página **Resumen** muestra lo que se liquidó en los últimos 7 días y te avisa si falta un paso. **Liquidaciones** lista
cada liquidación con su tarifa y las que rechazamos, con el motivo, y las exporta en CSV.

<a id="security"></a>

## Seguridad

- **Una clave API no puede mover dinero:** solo autoriza «liquida este pago». Aunque se filtre, las liquidaciones solo
  pueden ir a **tus direcciones permitidas**; un ladrón no puede liquidar a su propia dirección y cargarte a ti la
  tarifa. Revócala en el panel cuando te des cuenta. Allotr solo guarda el hash SHA-256 de la clave.
- **El permiso de tarifas está limitado:** el cobrador retira como mucho el límite diario y total del permiso, y solo
  lo que se ha acumulado en tarifas. El permiso está en la cadena; revócalo desde el panel o directamente en el
  contrato.
- **Acciones firmadas en el panel:** los cambios de claves, payTo y URL de webhooks necesitan la firma de una billetera
  vinculada a tu cuenta. Aunque tu correo esté comprometido, no se pueden cambiar.
- **El riesgo del agente:** en el peor caso un agente pierde una vez el importe que firmó; la verdadera cuestión de
  confianza es tu entrega. El flujo por defecto (verificar → trabajar → liquidar) nunca hace pagar a un agente por una
  solicitud fallida.

<a id="faq"></a>

## Preguntas frecuentes

### ¿Allotr guarda el dinero?

No. El pago va del agente directamente a tu dirección `payTo`.

### ¿Cómo devuelvo el dinero a un comprador?

Envía los USDC desde tu propia billetera a la dirección del comprador (`payer`
en la respuesta de `/settle`). No hay contracargos: un pago liquidado no lo puede recuperar ni el comprador ni nosotros.

### ¿Los agentes tienen que usar Allotr?

No. Un agente paga con cualquier cliente x402 y no sabe quién es el
facilitador.

### ¿Puedo cambiar a otro facilitador?

Sí: cambia la URL del facilitador en tu servidor. Antes de revocar tu permiso de
tarifas, espera a que se retiren las últimas tarifas (como mucho 24 horas; «Tarifa sin pagar» en el panel estará entonces a
cero).
