---
title: "Conecta tu servidor"
description: "Añade x402 a tu API con Allotr como facilitador: cuenta, clave, código y qué revisar antes de publicar."
---

Tu servidor pone el precio y hace el trabajo. Allotr comprueba el pago, lo envía a Base y paga el gas.

<ol class="flow">
<li data-from="Agente" data-to="Tu servidor"><span>Pide los datos</span></li>
<li data-from="Tu servidor" data-to="Agente"><span>Responde 402 con el precio y tu dirección</span></li>
<li data-from="Agente" data-to="Tu servidor"><span>Vuelve a pedirlos con un pago firmado</span></li>
<li data-from="Tu servidor" data-to="Allotr"><span><code>/verify</code>, luego tu trabajo, luego <code>/settle</code></span></li>
<li data-from="Tu servidor" data-to="Agente"><span>Entrega los datos y un recibo</span></li>
</ol>

<a id="setup"></a>

## Configura tu cuenta

Necesitas una billetera cripto que funcione en el navegador (una extensión o el navegador integrado en la app de una
billetera). Entra en `https://app.allotr.xyz/app/sellers`, inicia sesión con un código por correo, Google o una billetera y
vincula la billetera que recibe tus pagos. La página **Configuración** tiene cuatro pasos:

<ol class="steps">
<li>

### Permiso de tarifas

Con «Dar a Allotr un permiso de tarifas», nuestro cobrador de tarifas recibe un permiso limitado (en la
cadena, en el contrato SpendController) para retirar de tu billetera **solo las tarifas del facilitador acumuladas**.

- Los valores que ya aparecen rellenados (como mucho 1 USDC al día, 5 USDC en total, 90 días) son una sugerencia; ajústalos a
tu volumen de ventas (hay una fórmula aproximada [en Tarifas y crédito](/es/docs/sellers/fees)). Un permiso no se puede editar después:
para otros límites, da uno nuevo y revoca el anterior.
- Firmas dos veces (`permit` de USDC + el permiso); no hace falta ETH. Este permiso es gratis, pero tu billetera debe
tener al menos **0.10 USDC** (una medida contra el spam con claves vacías).
- Consejo: dalo **desde la billetera que recibe los pagos**; el dinero de cada venta llega ahí, y de ahí se pagan las tarifas.
- **Si el permiso se agota, las liquidaciones se detienen:** cuando se agota un límite, el permiso vence o a tu billetera
le faltan USDC, las nuevas liquidaciones se rechazan con 402 (`fee_credit_insufficient`) hasta que des uno nuevo. El
[webhook](/es/docs/sellers/webhooks) `fee_grant.low` te avisa antes de que ocurra. Revocar el permiso también detiene tus liquidaciones.

</li>
<li>

### Clave API

Pulsa «Crear clave (firma)». La clave (`alk_live_…`) se muestra **una sola vez**; guárdala en los secretos de tu
servidor. Los ejemplos de abajo la leen de la variable de entorno `ALLOTR_FACILITATOR_KEY`. Usa una clave distinta por
servidor; puedes tener hasta 20 claves activas y revocarlas una a una.

</li>
<li>

### Direcciones de pago (payTo)

Solo se liquida a direcciones de esta lista. Cuando creas tu primera clave, tus
billeteras vinculadas se añaden automáticamente; para añadir o quitar otra dirección hace falta una firma.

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

Probado en vivo con `@x402/core` 2.31.0, `@x402/hono` 2.31.0 y `@x402/evm` 2.31.0:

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

Los demás paquetes oficiales de x402 también se comunican con el facilitador mediante `HTTPFacilitatorClient` de `@x402/core`: pasa `url` y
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

El middleware verifica el pago, ejecuta tu handler y solo liquida si el handler terminó bien. Si una liquidación tarda más de lo
normal, vuelve a preguntar por sí solo (durante 45 segundos como máximo).

Escribe cada ruta de pago con su dirección exacta, desde la raíz de la aplicación. No se admiten parámetros (`/users/:id`)
ni comodines (`/files/*`): el servidor no arranca y te dice qué ruta está mal. Las versiones anteriores a la 0.1.2 servían
esas rutas sin cobrar; si usas alguna, actualiza el paquete.

<a id="any-language"></a>

### Otro lenguaje o tu propio código x402

Llama a dos endpoints desde tu código. La página [API del facilitador](/es/docs/facilitator-api) los muestra con ejemplos. Orden recomendado (el flujo x402 por defecto): **verificar → hacer el trabajo → liquidar si salió bien**. No liquides
una solicitud fallida.

<a id="before-live"></a>

## Antes de publicar

- **Prueba primero en la red de pruebas.** Solo cambian la dirección del facilitador, la red y la clave: [Redes y direcciones](/es/docs/networks).
- **Ten en cuenta el «todavía no».** `settlement_pending` y `settlement_in_progress` significan que debes volver a preguntar al cabo de unos segundos, no que el pago haya fallado: [Errores y límites](/es/docs/sellers/errors).
- **Deja margen en el permiso de tarifas.** Si se agota, tus ventas se detienen: [Tarifas y crédito](/es/docs/sellers/fees).

La página **Resumen** muestra lo que se liquidó en los últimos 7 días y te avisa si falta un paso. En **Liquidaciones** ves
cada liquidación con su tarifa, además de las que rechazamos, con el motivo, y puedes exportarlas en CSV.

<a id="security"></a>

## Seguridad

- **Una clave API no puede mover dinero:** solo autoriza la orden «liquida este pago». Aunque se filtre, las liquidaciones
  solo pueden ir a **tus direcciones permitidas**; quien la robe no puede liquidar pagos a su propia dirección y cargarte a
  ti la tarifa. Revócala en el panel en cuanto te des cuenta. Allotr solo guarda el hash SHA-256 de la clave.
- **El permiso de tarifas está limitado:** el cobrador de tarifas nunca retira más de lo que permiten los límites diario y total
  del permiso, y solo las tarifas acumuladas. El permiso está en la cadena; puedes revocarlo desde el panel o directamente en el
  contrato.
- **Acciones firmadas en el panel:** los cambios de claves, payTo y URL de webhooks necesitan la firma de una billetera
  vinculada a tu cuenta. Aunque alguien entre en tu correo, no podrá cambiarlos.
- **El riesgo del agente:** en el peor de los casos, un agente pierde el importe que firmó, y solo una vez; donde de verdad
  tiene que confiar en ti es en la entrega. Con el flujo por defecto (verificar → trabajar → liquidar), un agente nunca paga
  por una solicitud fallida.

<a id="faq"></a>

## Preguntas frecuentes

### ¿Allotr guarda el dinero?

No. El pago va del agente directamente a tu dirección `payTo`.

### ¿Cómo devuelvo el dinero a un comprador?

Envía los USDC desde tu propia billetera a la dirección del comprador (`payer`
en la respuesta de `/settle`). No hay contracargos: ni el comprador ni nosotros podemos recuperar un pago ya liquidado.

### ¿Los agentes tienen que usar Allotr?

No. Un agente paga con cualquier cliente x402 y no sabe quién es el
facilitador.

### ¿Puedo cambiar a otro facilitador?

Sí: cambia la URL del facilitador en tu servidor. Antes de revocar tu permiso de
tarifas, espera a que se retiren las últimas tarifas (como mucho 24 horas; para
entonces, «Tarifa sin pagar» mostrará cero en el panel).
