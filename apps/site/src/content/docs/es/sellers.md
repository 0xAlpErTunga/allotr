---
title: "Para vendedores: pasarse al facilitador de Allotr"
description: "Configuración, integración, tarifas, códigos de error y webhooks para APIs que cobran con x402."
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
| Panel | `https://app.allotr.xyz/app/sellers` |
| Protocolo | x402 v2, esquema `exact` (EIP-3009 `transferWithAuthorization`) |
| Tarifa | por cada liquidación correcta: **coste real de gas × 1.25, al menos 0.001 USDC**; la verificación es gratis |

Contenido: [Cómo funciona](#cómo-funciona) · [Configuración (panel)](#1-configuración-en-el-panel-una-vez) ·
[Conecta tu servidor](#2-conecta-tu-servidor) · [Que los agentes te encuentren](#que-los-agentes-te-encuentren) ·
[Conviértete en vendedor verificado](#conviértete-en-vendedor-verificado) · [Tarifas y crédito](#tarifas-y-crédito) ·
[Resultados y errores](#resultados-y-códigos-de-error) · [Webhooks](#webhooks) · [Seguridad](#seguridad) ·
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
  se cobran por lotes desde el **permiso de tarifas** que nos das ([abajo](#tarifas-y-crédito)).

---

## 1. Configuración (en el panel, una vez)

Necesitas una billetera de cripto que funcione en el navegador (una extensión o el navegador que lleva la app de una
billetera). Entra en `https://app.allotr.xyz/app/sellers`, inicia sesión con un código por correo, Google o una billetera y
vincula la billetera que recibe tus pagos. La página **Configuración** tiene cuatro pasos:

Allotr no está disponible en [algunos países](/es/docs/troubleshooting#countries).

1. **Permiso de tarifas.** «Dar a Allotr un permiso de tarifas» da a nuestro cobrador de tarifas un permiso limitado (en la
   cadena, en el contrato SpendController) para retirar de tu billetera **solo las tarifas del facilitador acumuladas**.
   - Los valores que vienen rellenados (como mucho 1 USDC al día, 5 USDC en total, 90 días) son una sugerencia; ajústalos a
     tu volumen de ventas (hay una fórmula aproximada [abajo](#tarifas-y-crédito)). Un permiso no se puede editar después:
     para otros límites, da uno nuevo y revoca el anterior.
   - Firmas dos veces (`permit` de USDC + el permiso); no hace falta ETH. Este permiso es gratis, pero tu billetera debe
     tener al menos **0.10 USDC** (contra el spam con claves vacías).
   - Consejo: dalo **desde la billetera que recibe los pagos**; cada venta lleva dinero allí y las tarifas se pagan de ahí.
   - **Si el permiso se agota, las liquidaciones se detienen:** cuando se acaba un límite, el permiso vence o a tu billetera
     le faltan USDC, las nuevas liquidaciones se rechazan con 402 (`fee_credit_insufficient`) hasta que des uno nuevo. El
     [webhook](#webhooks) `fee_grant.low` te avisa antes de que pase. Revocar el permiso también detiene tus liquidaciones.
2. **Clave API.** «Crear clave» (firma). La clave (`alk_live_…`) se muestra **una sola vez**; guárdala en los secretos de tu
   servidor. Los ejemplos de abajo la leen de la variable de entorno `ALLOTR_FACILITATOR_KEY`. Usa una clave distinta por
   servidor; puedes tener hasta 20 claves activas y revocarlas una a una.
3. **Direcciones de pago (payTo).** Solo se liquida a direcciones de esta lista. Cuando creas tu primera clave, tus
   billeteras vinculadas se añaden solas; añadir o quitar otra dirección necesita una firma.
4. **Añádelo a tu servidor.** Es la sección siguiente.

La página **Resumen** muestra lo que se liquidó en los últimos 7 días y te avisa si falta un paso. **Liquidaciones** lista
cada liquidación con su tarifa y las que rechazamos, con el motivo, y las exporta en CSV.

---

## 2. Conecta tu servidor

Lo único que cambia en tu servidor es la **URL del facilitador** y la cabecera con la **clave API** que se añade a las
solicitudes `/settle`. Los precios, `payTo`, los endpoints de pago y el lado del agente siguen igual.

### Paquetes oficiales de x402 (`@x402/hono`)

Verificado en vivo con `@x402/core` 2.31.0, `@x402/hono` 2.31.0 y `@x402/evm` 2.31.0:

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

La dirección `payTo` tiene que estar en tu lista **Direcciones de pago** del panel; si no, la liquidación devuelve 403.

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

---

## Que los agentes te encuentren

El facilitador mantiene un **catálogo de servicios** público con los endpoints de pago que se liquidan a través de él. Los agentes que usan Allotr lo consultan con `list_services`, y también aparece en la página Servicios del panel. Es gratis y no requiere registro.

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
- Los servicios de juegos de azar, apuestas (incluidas las cuotas y los mercados de predicción) o contenido para adultos no se listan, ni aquí ni entre los vendedores verificados.
- El endpoint se comprueba de nuevo una vez al día. Tras tres comprobaciones fallidas seguidas, o 30 días sin pagos, sale de la lista y vuelve con el siguiente pago.
- En el panel puedes ver tus endpoints y por qué uno no está publicado, y ocultar uno o todos: **Vendedores → Directorio**.
- La respuesta de `/settle` lleva una cabecera `EXTENSION-RESPONSES` (JSON en base64) que indica si la información se aceptó.

Cualquiera puede leer el catálogo:

```bash
curl "https://facilitator.allotr.xyz/discovery/search?query=weather"
curl "https://facilitator.allotr.xyz/discovery/resources?limit=20"
```

Estar en el catálogo no es una verificación del vendedor. Para eso, mira la sección siguiente.

---

## Conviértete en vendedor verificado

Un vendedor verificado ha demostrado que un dominio y sus direcciones de pago van juntos. Qué te aporta: apareces entre los
vendedores verificados en `list_services` y en la página Servicios, los agentes no reciben el aviso de que no estás en el
directorio antes de pagarte, y también pueden pagarte los agentes que pagan **solo a vendedores verificados**. Es gratis y
no tienes que usar nuestro facilitador.

En el panel, entra en **Vendedores → Directorio** y escribe tu dominio y tus direcciones de pago. Después:

1. Pon el archivo que te muestra el panel en `https://<tu-dominio>/.well-known/allotr.json`:

   ```json
   {
     "allotr": 1,
     "account": "<your account id, shown in the panel>",
     "payTo": ["0xYOUR_WALLET"],
     "serviceName": "Example Weather",
     "description": "Weather for any city"
   }
   ```

   Tiene que abrirse directamente por https, sin redirección. `serviceName` (hasta 80 caracteres) y `description` (hasta 400)
   son opcionales.
2. Firma con la billetera de cada dirección de pago. Para un Safe, usa «Firmar con Safe» y pega el código que te da.
3. Pulsa «Verificar y añadir al directorio». No hay que esperar ninguna aprobación.

- Una cuenta puede tener hasta 10 dominios, con hasta 5 direcciones de pago cada uno. Un subdominio cuenta como un dominio
  propio: registra aquel en el que están tus endpoints de pago.
- El archivo se comprueba una vez al día. Tras tres comprobaciones fallidas seguidas, el dominio se suspende y te avisamos
  por correo; vuelve en cuanto el archivo esté bien de nuevo.
- **Verificado significa identidad, no calidad.** Si 10 cuentas distintas denuncian en 30 días que cobraste un pago sin
  entregar, se te marca para todos los usuarios de Allotr. Puedes apelar en la misma página y lo revisamos.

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
0.10 USDC, desde 0.02 USDC en una cuenta nueva, más si sube el gas) o la tarifa más antigua cumple 24 horas, el cobrador de tarifas la retira de tu permiso de
tarifas en una sola transacción. Allotr envía la retirada con su propio gas. Ejemplo: un vendedor con 1000 liquidaciones
al día ve ~16 retiradas al día; uno con 20 liquidaciones al día ve una.

**Comprobación de crédito:** antes de cada `/settle`, comprobamos que tu deuda pendiente + la mayor tarifa posible de
esta liquidación cabe en el menor de estos valores:

- lo que ahora se puede retirar de tus permisos de tarifas (límite del permiso, USDC en tu billetera, la autorización
  que diste al contrato),
- el **tope de deuda:** al menos 0.50 USDC (1.25 × el umbral) para una cuenta nueva, al que se llega paso a paso: empieza en unos 0.06 USDC y crece con cada retirada; al menos 1 USDC (3 × el umbral) para una cuenta que ha
  pagado al menos 1 USDC, tiene 7 días y cuya última retirada no falló.

Si no cabe, la liquidación **no se envía** y se devuelve 402 (abajo). Dicho de otro modo, si tu permiso de tarifas se
agota o vence, tus ventas se detienen; mantén el límite holgadamente por encima de tu volumen y atiende a
`fee_grant.low`. No ajustes demasiado el límite del permiso: el límite es un techo, no una factura; solo se retiran las
tarifas acumuladas de verdad. Aproximadamente: límite diario ≈ liquidaciones al día × tarifa media (`/pricing`) × 3, al
menos 1 USDC (por ejemplo 1000 liquidaciones al día × ~0.0015 → ~5 USDC).

---

## Resultados y códigos de error

Un pago no válido no es un error HTTP: `/verify` y `/settle` responden **200** y el resultado está en el cuerpo.

- `/verify`: `isValid`, e `invalidReason` cuando es false.
- `/settle`: `success`, y `errorReason` cuando es false.

Los motivos que verás con más frecuencia:

- **`address_not_allowed`**: la dirección del comprador o la tuya está en una lista de sanciones. No entregues; volver a preguntar no cambia nada.
- **`insufficient_funds`**: el comprador no tiene suficientes USDC. Responde 402 otra vez.
- **`invalid_exact_evm_payload_authorization_valid_before`**: el pago firmado ha caducado. Responde 402 otra vez; si tu
  trabajo tarda mucho, sube `maxTimeoutSeconds`.
- **`invalid_exact_evm_payload_authorization_value_mismatch`** o **`invalid_exact_evm_payload_recipient_mismatch`**: el
  importe o la dirección no son los que pediste. No entregues, y comprueba que envías las mismas condiciones de pago a
  `/verify` y a `/settle`.
- **`invalid_exact_evm_nonce_already_used`** o **`duplicate_settlement`**: este pago ya se liquidó para una solicitud
  anterior. No entregues por segunda vez.
- **`settlement_pending`**: la transacción se ha enviado pero aún no está confirmada; su hash está en `transaction`. Vuelve a
  enviar la misma solicitud `/settle` pasados unos segundos.
- **`settlement_in_progress`**: el mismo pago se está liquidando ahora mismo. Vuelve a enviar la misma solicitud `/settle`
  pasados unos segundos.
  También puede significar que ahora mismo no podemos enviar el pago de este comprador (también como `invalidReason` de `/verify`); en ese caso no se ha movido dinero.
- **`invalid_exact_evm_facilitator_insufficient_balance`**: un problema nuestro, el pago está bien. Vuelve a intentarlo
  dentro de un momento.

Repetir una solicitud `/settle` es seguro: un pago firmado solo puede mover dinero una vez y se te cobra una sola tarifa.

Los errores HTTP tienen que ver con la propia solicitud:

| Código | `error` | Significado | Qué hacer |
|---|---|---|---|
| 400 | — | cuerpo mal formado (falta `x402Version`, `paymentPayload` o `paymentRequirements`) | corrige la solicitud |
| 401 | `api_key_required` | no hay clave en `/settle`, o la clave no es válida o está revocada | crea / revisa una clave en el panel |
| 402 | `fee_credit_insufficient` | no hay crédito de tarifas suficiente: sin permiso de tarifas, no queda bastante o se llegó al tope de deuda | lee el campo `message`; da un permiso nuevo en el panel (Configuración, paso 1); en el tope de deuda se libera tras la siguiente retirada |
| 403 | `pay_to_not_allowed` | `payTo` no es una dirección permitida | añade la dirección en el panel (Configuración, paso 3) |
| 403 | `region_blocked` | la cuenta se usa desde hace más de una semana en un [país en el que no operamos](/es/docs/troubleshooting#countries) | abre el panel desde otro país |
| 413 | — | cuerpo de más de 16 KB | — |
| 429 | `rate_limited` | límite de frecuencia; espera lo que diga la cabecera `Retry-After` | — |
| 500 | `internal_error` | error inesperado | vuelve a intentarlo; si sigue, avísanos |
| 503 | `sanctions_unavailable` | ahora no se puede leer la lista de sanciones | inténtalo de nuevo en un minuto |

**Límites de frecuencia:** 120 solicitudes por minuto por IP (`/verify`, `/supported`, `/pricing`); 10 liquidaciones
por segundo y 300 por minuto por clave (un solo comprador, como máximo unas 8 y 240); 30 intentos por minuto por IP con una clave no válida.
Envía tu clave también con `/verify`: así tiene los mismos límites que `/settle`, y un pago que no podríamos liquidar para ti (dirección no permitida, crédito de tarifas insuficiente) se rechaza antes de que hagas el trabajo.

---

## Webhooks

Opcional. Cuando ocurre un evento, Allotr envía por POST un cuerpo JSON firmado a la URL **https** que fijes en el
panel. Los webhooks no afectan al flujo de pago del agente: tu servidor ya conoce al momento el resultado de la
liquidación por la respuesta de `/settle`; los webhooks son para contabilidad, registro de pedidos y alertas.

En el panel: **Vendedores → Configuración → Webhooks** → URL y eventos → «Añadir URL (firma)». El **secreto de firma**
(`whsec_…`) se muestra una vez. «Enviar prueba» entrega un evento `ping`.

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

**¿Cómo devuelvo el dinero a un comprador?** Envía los USDC desde tu propia billetera a la dirección del comprador (`payer`
en la respuesta de `/settle`). No hay contracargos: un pago liquidado no lo puede recuperar ni el comprador ni nosotros.

**¿Los agentes tienen que usar Allotr?** No. Un agente paga con cualquier cliente x402 y no sabe quién es el
facilitador.

**¿Puedo cambiar a otro facilitador?** Sí: cambia la URL del facilitador en tu servidor. Antes de revocar tu permiso de
tarifas, espera a que se retiren las últimas tarifas (como mucho 24 horas; «Tarifa sin pagar» en el panel estará entonces a
cero).

**¿Hay una red de prueba?** Sí. El mismo servicio funciona en Base Sepolia con USDC de prueba: panel
`https://testnet.allotr.xyz/app/`, facilitador `https://facilitator-testnet.allotr.xyz`, red `eip155:84532`. Allí las
claves empiezan por `alk_test_`.
