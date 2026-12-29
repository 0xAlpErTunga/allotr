---
title: "Para desarrolladores: los paquetes de código abierto"
description: "Usa el cliente x402, el middleware de servidor, el núcleo del facilitador y el SDK del contrato en tu propio código, sin una cuenta de Allotr."
---

Las partes de Allotr que firman, comprueban y liquidan pagos son paquetes de código abierto en npm. Puedes usarlos en tu
propio código **sin una cuenta de Allotr**: tus claves se quedan contigo y nada llama a nuestros servidores, salvo que
elijas nuestro facilitador o nuestro relay. La licencia es Apache-2.0.

| Paquete | Qué hace |
|---|---|
| [`@allotrxyz/client`](https://www.npmjs.com/package/@allotrxyz/client) | para agentes: paga las respuestas 402 dentro de los límites que fijas (presupuesto, tope de precio, aprobación, lista de bloqueo) |
| [`@allotrxyz/server`](https://www.npmjs.com/package/@allotrxyz/server) | para APIs: cobra por un endpoint (middleware para Hono) |
| [`@allotrxyz/facilitator`](https://www.npmjs.com/package/@allotrxyz/facilitator) | para APIs: verifica y liquida pagos en tu propio proceso |
| [`@allotrxyz/spend-controller`](https://www.npmjs.com/package/@allotrxyz/spend-controller) | lee y firma para el [contrato SpendController](/es/docs/spend-controller) |
| [`@allotrxyz/delegation`](https://www.npmjs.com/package/@allotrxyz/delegation) | adaptadores opcionales para las delegaciones de MetaMask y los Spend Permissions de Coinbase |
| [`@allotrxyz/shared`](https://www.npmjs.com/package/@allotrxyz/shared) | lo que comparten los demás: redes, direcciones de USDC, tipos de x402 |

Los paquetes son módulos ES para Node 22 o posterior. Cada proceso trabaja con una sola red, que se elige con la variable de
entorno `ALLOTR_NETWORK`: `base`, o `base-sepolia` (el valor por defecto) para USDC de prueba. Defínela antes de que arranque
el proceso.

> Los paquetes están en la versión 0.1, así que algún detalle todavía puede cambiar entre versiones. Fija la versión que
> uses.

---

## ¿Cuál necesito?

- **Quiero que mi herramienta de IA pague APIs:** no necesitas ningún paquete. Conecta el
  [servidor MCP alojado](/es/docs/agents).
- **Estoy creando mi propio agente, que guarda su propia clave:** `@allotrxyz/client`.
- **Vendo una API:** `@allotrxyz/server` con un facilitador, o los paquetes oficiales de x402. Consulta la
  [guía para vendedores](/es/docs/sellers).
- **No quiero depender de un facilitador alojado:** `@allotrxyz/facilitator`, dentro de tu servidor.

---

## Un agente con su propia billetera

```bash
npm install @allotrxyz/client viem
```

```ts
import { privateKeyToAccount } from "viem/accounts";
import { createPaidFetch, PolicyRejectedError, usdc, USDC_ASSET } from "@allotrxyz/client";
import { JsonFileLedgerStore } from "@allotrxyz/client/node";

const paidFetch = createPaidFetch({
  signer: privateKeyToAccount(process.env.AGENT_PRIVATE_KEY as `0x${string}`),
  policy: {
    assets: [USDC_ASSET],
    maxPerRequest: usdc("0.05"),
    budget: { limit: usdc("1"), window: "24h" },
    confirmAbove: { threshold: usdc("0.02"), confirm: ({ url, amount }) => askSomeone(url, amount) },
  },
  ledgerStore: new JsonFileLedgerStore("data/ledger.json"),
});

try {
  const res = await paidFetch("https://demo.allotr.xyz/api/joke");
  console.log(await res.json());
} catch (e) {
  if (e instanceof PolicyRejectedError) console.log("not paid:", e.message);
  else throw e;
}

// Your own way of asking; anything but true means "don't pay".
async function askSomeone(url: string, amount: bigint) {
  return false;
}
```

Mantén solo una cantidad pequeña de USDC en la dirección del agente: aquí los límites están en tu programa, no en la cadena. No
hace falta ETH; el facilitador del vendedor paga el gas.

**Política**

| Opción | Qué hace |
|---|---|
| `assets` | los tokens y las redes que se pueden gastar (obligatorio) |
| `maxPerRequest` | lo máximo que puede costar un pago |
| `budget` | lo máximo en total (`"total"`) o en las últimas 24 horas (`"24h"`) |
| `confirmAbove` | pregunta a tu función antes de un pago por encima del umbral |
| `allowedHosts`, `allowedPayTo` | solo se paga a estos sitios o direcciones |
| `maxValiditySeconds` | cuánto tiempo es válido un pago firmado (120 por defecto) |

**Conviene saber**

- **El presupuesto se reserva antes de firmar.** Si el vendedor no confirma el pago, el importe sigue reservado hasta que
  caduca la firma, porque el vendedor aún podría usarla. Después, `paidFetch.reconcile()` consulta la cadena y lo libera.
  Para eso necesita poder leer la cadena; más abajo se explica cómo.
- **El registro de gastos se guarda en memoria por defecto.** Si lo guardas en un archivo, como arriba, el presupuesto se
  conserva al reiniciar.
- **No se siguen redirecciones,** para que una firma no pueda acabar en otro sitio.
- **Los vendedores que cobran sin entregar** acaban en una lista de bloqueo (`paidFetch.blocklist`): con dos faltas en 7 días quedan
  bloqueados 24 horas, luego 7 días y después para siempre.

Para comprobar los pagos en la cadena, pasa dos funciones creadas a partir de un cliente de viem:

```ts
import { createPublicClient, http, type Chain } from "viem";
import { base } from "viem/chains";
import { viemAuthorizationChecker, viemSettlementVerifier } from "@allotrxyz/client";

const chain = createPublicClient({ chain: base as Chain, transport: http() });
const checks = {
  isAuthorizationUsed: viemAuthorizationChecker(chain),
  verifySettlement: viemSettlementVerifier(chain),
};
// createPaidFetch({ ...checks, signer, policy })
```

---

## Una API de pago con su propio facilitador

`@allotrxyz/server` funciona con un facilitador alojado ([ejemplo](/es/docs/sellers/server#own-package)) o con uno que se
ejecuta dentro de tu proceso:

```bash
npm install @allotrxyz/server @allotrxyz/facilitator hono viem
```

```ts
import { Hono } from "hono";
import { paymentMiddleware } from "@allotrxyz/server";
import { createNodeFacilitator } from "@allotrxyz/facilitator/node";

const { facilitator } = createNodeFacilitator({
  privateKey: process.env.FACILITATOR_PRIVATE_KEY as `0x${string}`, // pays the gas: keep a little ETH on it
  dbPath: "data/settlements.db",
});

const app = new Hono();
app.use(
  paymentMiddleware(facilitator, {
    "GET /api/data": { price: "0.01", payTo: "0xYOUR_WALLET", description: "Example paid data" },
  }),
);
app.get("/api/data", (c) => c.json({ ok: true }));
```

Esta clave solo paga el gas; los pagos van directamente a `payTo`. Usa una clave aparte para esto, ejecuta un solo proceso por
clave y pon tu propia dirección RPC con `BASE_MAINNET_RPC_URL`. Esta parte necesita Node 24 o posterior (usa el SQLite
integrado).

Por defecto se verifica el pago, se ejecuta tu handler y el pago solo se liquida si el handler terminó bien. Si el trabajo
tiene un costo alto para ti, pon `flow: "upfront"` en una ruta y el pago se liquidará primero.

---

## Leer permisos

`@allotrxyz/spend-controller` incluye el ABI del contrato, funciones para leer permisos y los mensajes EIP-712 de cada acción
firmada:

```ts
import { createPublicClient, http } from "viem";
import { base } from "viem/chains";
import { availableToTopUp, readGrant } from "@allotrxyz/spend-controller";

const client = createPublicClient({ chain: base, transport: http() });
const grant = await readGrant(client, 1n);
console.log(grant.owner, grant.agent, await availableToTopUp(client, 1n)); // in µUSDC
```

---

## Ejecutar el servicio completo

Los servicios alojados (servidor MCP, panel, relay, facilitador) están en el mismo
[repositorio de GitHub](https://github.com/0xAlpErTunga/allotr) y se pueden ejecutar en tu propia máquina;
[Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md) (en inglés) explica lo que necesitan. Su
licencia (FSL-1.1-ALv2) no permite ofrecerlos como un servicio competidor; cada versión pasa a Apache-2.0 a los dos años.

¿Has encontrado un error o echas algo en falta? Abre un issue en GitHub. Para problemas de seguridad, escribe a
[security@allotr.xyz](mailto:security@allotr.xyz).
