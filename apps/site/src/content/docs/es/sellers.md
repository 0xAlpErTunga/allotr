---
title: "Para vendedores: pasarse al facilitador de Allotr"
description: "Configuración, integración, tarifas, códigos de error y webhooks para APIs que cobran con x402."
order: 10
group: sellers
---

Si tu API cobra con [x402](https://www.x402.org/) (HTTP 402 → el agente envía un pago firmado → tú lo liquidas), el
**facilitador de Allotr** puede encargarse de liquidar. Los pagos de los agentes van **directamente a tu billetera**;
nosotros enviamos la transacción a la cadena y pagamos su gas. Tu servidor no necesita infraestructura de cripto (RPC,
billetera de gas, gestión de nonces).

> **Beta abierta en Base:** Base (`eip155:8453`), USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`; cualquiera
> puede abrir una cuenta. Para probar con USDC de prueba: `https://facilitator-testnet.allotr.xyz`, `eip155:84532`, las
> claves empiezan por `alk_test_`.

| | |
|---|---|
| URL del facilitador | `https://facilitator.allotr.xyz` |
| Panel | `https://app.allotr.xyz/app/` → sección **Facilitador** |
| Protocolo | x402 v2, esquema `exact` (EIP-3009 `transferWithAuthorization`) |
| Tarifa | por cada liquidación correcta: **coste real de gas × 1.25, al menos 0.001 USDC**; la verificación es gratis |

Contenido: [Cómo funciona](#cómo-funciona) · [Configuración (panel)](#1-configuración-en-el-panel-una-vez) ·
[Conecta tu servidor](#2-conecta-tu-servidor) · [Que los agentes te encuentren](#que-los-agentes-te-encuentren) · [Tarifas y crédito](#tarifas-y-crédito) ·
[Códigos de error](#códigos-de-error) · [Webhooks](#webhooks) · [Seguridad](#seguridad) ·
[Preguntas frecuentes](#preguntas-frecuentes)

---

## Cómo funciona

```
agente ──(1) GET /api/data───────────────▶ tu servidor ──▶ 402 + condiciones de pago (precio, payTo = tu billetera)
agente ──(2) pago firmado (PAYMENT-SIGNATURE)▶ tu servidor ──(3) POST /verify ─▶ facilitador de Allotr
                                           tu servidor: hace el trabajo
                                           tu servidor ──(4) POST /settle + clave API ─▶ facilitador de Allotr ──▶ cadena
agente ◀──(5) datos + recibo (PAYMENT-RESPONSE)── tu servidor
                                           (después, opcional) Allotr ──webhook──▶ tu servidor
```

- El agente no sabe nada de Allotr y no le hace falta; paga con cualquier cliente x402.
- El dinero va del agente **directamente** a tu dirección `payTo`; Allotr nunca lo guarda.
- Nuestra tarifa no se descuenta del pago: si el agente paga 0.01, recibes 0.01. Las tarifas se apuntan como deuda y
  se cobran por lotes desde el **permiso de tarifas** que das ([abajo](#tarifas-y-crédito)).

---

## 1. Configuración (en el panel, una vez)

Entra en `https://app.allotr.xyz/app/`.

1. **Inicia sesión:** con un código por correo o una billetera (SIWE).
2. **Vincula tu billetera:** vincula la billetera que recibe los pagos (firma). Cada acción que mueve dinero o cambia
   ajustes necesita la firma de esta billetera; una sesión por correo sola no basta.
3. **Da un permiso de tarifas:** Facilitador → «Dar a Allotr un permiso de tarifas». Das al cobrador de tarifas de
   Allotr un permiso limitado (en la cadena, en el contrato SpendController) para retirar de tu billetera **solo las
   tarifas del facilitador acumuladas**.
   - Eliges los límites al darlo. Los valores que el panel rellena (como mucho 1 USDC al día, 5 USDC en total, 90 días)
     son solo una sugerencia; ajústalos a tu volumen de ventas (hay una fórmula aproximada [abajo](#tarifas-y-crédito)).
     Un permiso no se puede editar después en la cadena: para otros límites, da uno nuevo y revoca el anterior.
   - **Si el permiso se agota, las liquidaciones se detienen:** cuando se acaba el límite diario o total, el permiso
     vence o tu billetera se queda sin USDC, las nuevas liquidaciones se rechazan con 402 (`fee_credit_insufficient`)
     hasta que des uno nuevo. El webhook `fee_grant.low` te avisa antes. Puedes revocar el permiso desde el panel en
     cualquier momento (revocarlo también detiene tus liquidaciones).
   - Firmas dos veces (`permit` de USDC + el permiso); no hace falta ETH, Allotr envía la transacción. El permiso es
     gratis, pero tu billetera debe tener al menos **0.10 USDC** (contra el spam con claves vacías).
   - Consejo: dalo **desde la billetera que recibe los pagos**; cada venta lleva dinero a esa billetera y las tarifas se
     pagan desde ahí.
4. **Crea una clave API:** Facilitador → «Crear clave» (firma). La clave (`alk_live_…`) se muestra **una sola vez**;
   guárdala en los secretos de tu servidor (por ejemplo en la variable de entorno `ALLOTR_FACILITATOR_KEY`). Puedes
   crear una clave por servidor y revocarlas una a una.
5. **Direcciones de cobro permitidas (payTo):** solo se liquida a direcciones de esta lista. Cuando creas tu primera
   clave, las billeteras vinculadas de tu cuenta se añaden solas; añadir o quitar otra dirección necesita una firma.

Si falta alguno de estos pasos, verás un aviso arriba en la sección Facilitador.

---

## 2. Conecta tu servidor

Lo único que cambia en tu servidor es la **URL del facilitador** y la cabecera con la **clave API** que se añade a las
solicitudes `/settle`. Los precios, `payTo`, los endpoints de pago y el lado del agente siguen igual.

### Paquetes oficiales de x402 (`@x402/hono`) — probado

Verificado en vivo con `@x402/core` 2.31.0, `@x402/hono` 2.31.0 y `@x402/evm` 2.31.0:

```ts
import { Hono } from "hono";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { HTTPFacilitatorClient } from "@x402/core/server";

const facilitator = new HTTPFacilitatorClient({
  url: "https://facilitator.allotr.xyz",
  // /settle needs a key; /verify and /supported are open.
  createAuthHeaders: async () => ({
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

La dirección `payTo` tiene que estar en tu lista de **direcciones de cobro permitidas** del panel; si no, la liquidación
devuelve 403.

### Otros paquetes oficiales (`@x402/express`, `@x402/next` …)

Estos paquetes también hablan con el facilitador mediante `HTTPFacilitatorClient` de `@x402/core`: pasa `url` y
`createAuthHeaders` igual que arriba. Si tienes problemas, avísanos.

### Otro lenguaje / tu propio código x402

El facilitador ofrece la interfaz HTTP estándar de x402 v2:

| Endpoint | Clave | Descripción |
|---|---|---|
| `GET /supported` | no | esquemas/redes admitidos y la dirección del firmante |
| `POST /verify` | no | `{ x402Version, paymentPayload, paymentRequirements }` → `{ isValid, invalidReason?, invalidMessage?, payer? }` |
| `POST /settle` | **sí** | el mismo cuerpo → `{ success, transaction, network, payer?, amount?, errorReason?, errorMessage? }` |
| `GET /pricing` | no | precios actuales y la tarifa media de las últimas 24 horas |

Añade la cabecera `Authorization: Bearer alk_live_…` a las solicitudes `/settle`. Ejemplo:

```bash
curl https://facilitator.allotr.xyz/supported
curl https://facilitator.allotr.xyz/pricing
```

Orden recomendado (el flujo x402 por defecto): **verificar → hacer el trabajo → liquidar si salió bien**. No liquides
una solicitud fallida.

### `@allotrxyz/server`

Nuestro propio middleware para Hono. Los precios son importes en USDC; pon `ALLOTR_NETWORK=base` para la red principal
de Base (por defecto es Base Sepolia).

```bash
npm install @allotrxyz/server hono viem
```

```ts
import { Hono } from "hono";
import { paymentMiddleware, httpFacilitator } from "@allotrxyz/server";

const facilitator = httpFacilitator("https://facilitator.allotr.xyz", { apiKey: process.env.FACILITATOR_API_KEY });

const app = new Hono();
app.use(
  paymentMiddleware(facilitator, {
    "GET /api/data": { price: "0.01", payTo: "0xYOUR_WALLET", description: "Example paid data" },
  }),
);
app.get("/api/data", (c) => c.json({ ok: true }));
```

Verifica el pago, ejecuta tu handler y solo liquida si el handler terminó bien.

---

## Que los agentes te encuentren

El facilitador mantiene un **catálogo de servicios** público con los endpoints de pago que se liquidan a través de él. Los agentes que usan Allotr lo consultan con `list_services`, y también aparece en la página de servicios del panel. Es gratis y no requiere registro.

Para aparecer, describe el endpoint en su respuesta 402 con la [extensión `bazaar`](https://github.com/x402-foundation/x402/blob/main/specs/extensions/bazaar.md) de x402. Con `@allotrxyz/server`, añade `discovery` y `service` a la ruta:

```ts
"GET /api/weather": {
  price: "0.01", payTo: "0xYOUR_WALLET", description: "Weather for a city",
  discovery: {
    query: { city: { required: true, example: "istanbul", description: "City name" } },
    output: { example: { city: "istanbul", tempC: 14 } },
  },
  service: { serviceName: "Example Weather", tags: ["weather"] },
},
```

Cuando el primer pago con esta información se liquida con tu clave de API, el facilitador llama al endpoint una vez sin pagar. Se publica si responde 402 y pide el pago a una de las direcciones permitidas de tu cuenta. El precio, la descripción y el nombre se leen de esa respuesta, nunca del comprador.

- Solo se publican endpoints `GET` y `POST` en una dirección `https`. Los parámetros de consulta no forman parte de la entrada; una plantilla como `/users/:id` aparece una sola vez.
- El endpoint se comprueba de nuevo una vez al día. Tras tres comprobaciones fallidas seguidas, o 30 días sin pagos, sale de la lista y vuelve con el siguiente pago.
- En el panel puedes ver tus endpoints y por qué uno no está publicado, y ocultar uno o todos: **Facilitador → Directorio**.
- La respuesta de `/settle` lleva una cabecera `EXTENSION-RESPONSES` (JSON en base64) que indica si la información se aceptó.

Cualquiera puede leer el catálogo:

```bash
curl "https://facilitator.allotr.xyz/discovery/search?query=weather"
curl "https://facilitator.allotr.xyz/discovery/resources?limit=20"
```

Estar en el catálogo no es una verificación del vendedor; para aparecer como vendedor verificado, demuestra tu dominio en la misma página del panel.

---

## Tarifas y crédito

**Tarifa:** por cada liquidación correcta, el coste **real** de gas de esa transacción (ejecución en L2 + tarifa de
datos de L1, sacado del recibo) × ETH/USD (Chainlink) × **1.25**, al menos **0.001 USDC**. La verificación
(`/verify`), las liquidaciones fallidas y las solicitudes rechazadas son gratis. No hay cuota gratuita. Valores
actuales: `GET /pricing`.

El 25 % sobre el gas es el margen de Allotr. Ejemplo con una liquidación medida (unos 86k de gas, unos 0.00128 USDC de
gas cada una): 1.000 liquidaciones te cuestan unos **1.60 USDC**, de los que 1.28 USDC son gas pagado a la red y
**0.32 USDC** se quedan en Allotr. Los precios del gas cambian, y con ellos estas cifras; cuando el gas cuesta menos de
0.0008 USDC, se aplica el mínimo de 0.001 y 1.000 liquidaciones cuestan 1 USDC.

**Cobro:** las tarifas se acumulan primero como deuda; cuando la deuda supera el **umbral de cobro** (al menos
0.10 USDC, más si sube el gas) o la tarifa más antigua cumple 24 horas, el cobrador de tarifas la retira de tu permiso de
tarifas en una sola transacción. Allotr envía la retirada con su propio gas. Ejemplo: un vendedor con 1000 liquidaciones
al día ve ~16 retiradas al día; uno con 20 liquidaciones al día ve una.

**Comprobación de crédito:** antes de cada `/settle`, comprobamos que tu deuda pendiente + la mayor tarifa posible de
esta liquidación cabe en el menor de estos valores:

- lo que ahora se puede retirar de tus permisos de tarifas (límite del permiso, USDC en tu billetera, la autorización
  que diste al contrato),
- el **tope de deuda:** 1.25 × el umbral para una cuenta nueva; al menos 1 USDC (3 × el umbral) para una cuenta que ha
  pagado al menos 1 USDC, tiene 7 días y cuya última retirada no falló.

Si no cabe, la liquidación **no se envía** y se devuelve 402 (abajo). Dicho de otro modo, si tu permiso de tarifas se
agota o vence, tus ventas se detienen; mantén el límite holgadamente por encima de tu volumen y atiende a
`fee_grant.low`. No ajustes demasiado el límite del permiso: el límite es un techo, no una factura; solo se retiran las
tarifas acumuladas de verdad. Aproximadamente: límite diario ≈ liquidaciones al día × tarifa media (`/pricing`) × 3, al
menos 1 USDC (por ejemplo 1000 liquidaciones al día × ~0.0015 → ~5 USDC).

---

## Códigos de error

En `/settle` y `/verify`, un pago no válido no es un error HTTP: la respuesta es **200** y el resultado está en los
campos `isValid` / `success` e `invalidReason` / `errorReason` del cuerpo. Los errores HTTP tienen que ver con la
propia solicitud:

| Código | `error` | Significado | Qué hacer |
|---|---|---|---|
| 400 | — | cuerpo mal formado (falta `x402Version`, `paymentPayload` o `paymentRequirements`) | corrige la solicitud |
| 401 | `api_key_required` | no hay clave en `/settle`, o la clave no es válida o está revocada | crea / revisa una clave en el panel |
| 402 | `fee_credit_insufficient` | no hay crédito de tarifas suficiente: sin permiso de tarifas, no queda bastante o se llegó al tope de deuda | lee el campo `message`; da un permiso / sube el límite en el panel; en el tope de deuda se libera tras la siguiente retirada |
| 403 | `pay_to_not_allowed` | `payTo` no es una dirección permitida | añade la dirección en el panel |
| 413 | — | cuerpo de más de 16 KB | — |
| 429 | `rate_limited` | límite de frecuencia; espera lo que diga la cabecera `Retry-After` | — |
| 500 | `internal_error` | error inesperado | vuelve a intentarlo; si sigue, avísanos |

**Límites de frecuencia:** 120 solicitudes por minuto por IP (`/verify`, `/supported`, `/pricing`); 10 liquidaciones
por segundo y 300 por minuto por clave; 30 intentos por minuto por IP con una clave no válida.

---

## Webhooks

Opcional. Cuando ocurre un evento, Allotr envía por POST un cuerpo JSON firmado a la URL **https** que fijes en el
panel. Los webhooks no afectan al flujo de pago del agente: tu servidor ya conoce al momento el resultado de la
liquidación por la respuesta de `/settle`; los webhooks son para contabilidad, registro de pedidos y alertas.

Panel → Facilitador → **Webhooks** → URL + eventos → «Añadir URL (firma)». El **secreto de firma** (`whsec_…`) se
muestra una vez. «Enviar prueba» entrega un evento `ping`.

| Evento | Cuándo | `data` |
|---|---|---|
| `settlement.succeeded` | la liquidación está en la cadena; se envía cuando se ha calculado la tarifa (unos segundos). Si la tarifa no se puede calcular en 2 minutos, `fee: null` | `transaction`, `payer`, `payTo`, `amount`, `fee`, `settledAt` |
| `settlement.failed` | `/settle` devolvió un fallo (pago no válido, sin saldo…) | `payer`, `payTo`, `amount`, `reason`, `transaction` |
| `settlement.rejected` | no se intentó liquidar porque no había crédito suficiente (402); como mucho una vez cada 10 minutos por cuenta | `payTo`, `amount`, `reason` |
| `fees.collected` | se retiraron tarifas acumuladas de tu permiso de tarifas | `collection`, `grantId`, `amount`, `transaction`, `charges` |
| `fee_grant.low` | lo que se puede retirar de tus permisos de tarifas se está agotando (menos de 2 × el tope de deuda; una vez) | `collectable`, `debtCap`, `grants` |
| `ping` | prueba desde el panel | `message` |

Los importes son cadenas en µUSDC (6 decimales): `"1000"` = 0.001 USDC.

**Cuerpo:**

```json
{
  "id": "evt_…",
  "type": "settlement.succeeded",
  "created": 1795948688,
  "network": "eip155:8453",
  "data": { "transaction": "0x…", "payer": "0x…", "payTo": "0x…", "amount": "1000", "fee": "1824", "settledAt": 1795948687 }
}
```

**Cabeceras:** `Allotr-Signature: t=<segundos unix>,v1=<hex>`, `Allotr-Event-Id`, `Allotr-Event-Type`.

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

**Reglas de entrega:**

- Devuelve **2xx** = entregado. Cualquier otra cosa (tiempo de espera de 10 s, incluido 3xx; no se siguen
  redirecciones) se reintenta: 30 s, 2 min, 10 min, 30 min, 1 h, 3 h, 6 h, 12 h (9 intentos en total, alrededor de un
  día).
- **Al menos una vez:** el mismo evento puede llegar más de una vez; elimina duplicados por `id`. El orden no está
  garantizado.
- Una URL que no recibe nada durante 3 días se desactiva; puedes volver a activarla en el panel. El panel muestra las
  entregas recientes y los motivos de fallo.
- La URL tiene que ser una dirección https pública (se rechazan direcciones locales o de red privada). Como mucho
  5 URL por cuenta.

---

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

---

## Preguntas frecuentes

**¿Allotr guarda el dinero?** No. El pago va del agente directamente a tu dirección `payTo`.

**¿Se descuenta la tarifa del pago?** No. Recibes el pago completo; las tarifas se retiran aparte, por lotes, de tu
permiso de tarifas.

**¿Por qué un permiso de tarifas en lugar de una factura?** Porque adelantamos el gas de la liquidación, el permiso
limita el riesgo de impago a una cantidad pequeña y conocida (el tope de deuda). Sin tarjeta ni factura; abrir una
cuenta lleva minutos.

**¿Los agentes tienen que usar Allotr?** No. Un agente paga con cualquier cliente x402 y no sabe quién es el
facilitador.

**¿Puedo volver a otro facilitador?** Sí: cambia la URL del facilitador en tu servidor. Antes de revocar tu permiso de
tarifas, espera a que se retiren las últimas tarifas (como mucho 24 horas; cuando «tarifas pendientes» en el panel esté
a cero) y luego revócalo desde el panel.

**¿Hay una red de prueba?** Sí. El mismo servicio funciona en Base Sepolia con USDC de prueba: panel
`https://testnet.allotr.xyz/app/`, facilitador `https://facilitator-testnet.allotr.xyz`, red `eip155:84532`. Allí las
claves empiezan por `alk_test_`.
