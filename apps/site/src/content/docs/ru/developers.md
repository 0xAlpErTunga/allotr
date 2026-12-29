---
title: "Разработчикам: пакеты с открытым кодом"
description: "Клиент x402, middleware для сервера, ядро фасилитатора и SDK контракта в вашем собственном коде, без аккаунта Allotr."
---

Части Allotr, которые подписывают, проверяют и проводят платежи, — это пакеты с открытым кодом в npm. Их можно использовать
в своём коде **без аккаунта Allotr**: ключи остаются у вас, а к нашим серверам код обращается, только если вы сами
выберете наш фасилитатор или релей. Лицензия — Apache-2.0.

| Пакет | Что делает |
|---|---|
| [`@allotrxyz/client`](https://www.npmjs.com/package/@allotrxyz/client) | для агентов: оплачивает ответы 402 в пределах ваших лимитов (бюджет, предел цены, одобрение, чёрный список) |
| [`@allotrxyz/server`](https://www.npmjs.com/package/@allotrxyz/server) | для API: берёт плату за эндпоинт (middleware для Hono) |
| [`@allotrxyz/facilitator`](https://www.npmjs.com/package/@allotrxyz/facilitator) | для API: проверяет и проводит платежи в вашем собственном процессе |
| [`@allotrxyz/spend-controller`](https://www.npmjs.com/package/@allotrxyz/spend-controller) | чтение и подписи для [контракта SpendController](/ru/docs/spend-controller) |
| [`@allotrxyz/delegation`](https://www.npmjs.com/package/@allotrxyz/delegation) | необязательные адаптеры для делегирований MetaMask и spend permissions Coinbase |
| [`@allotrxyz/shared`](https://www.npmjs.com/package/@allotrxyz/shared) | общая часть для остальных пакетов: сети, адреса USDC, типы x402 |

Пакеты — это ES-модули для Node 22 и новее. Один процесс работает с одной сетью, она выбирается переменной окружения
`ALLOTR_NETWORK`: `base` или `base-sepolia` (по умолчанию) для тестовых USDC. Задайте её до запуска процесса.

> Сейчас версия пакетов — 0.1, поэтому от версии к версии детали ещё могут меняться. Зафиксируйте версию, которую используете.

---

## Какой пакет мне нужен?

- **Мой ИИ-инструмент должен платить за API:** пакет не нужен. Подключите [размещённый MCP-сервер](/ru/docs/agents).
- **Я пишу своего агента, и ключ хранится у него:** `@allotrxyz/client`.
- **Я продаю API:** `@allotrxyz/server` с фасилитатором или официальные пакеты x402. См.
  [руководство для продавцов](/ru/docs/sellers).
- **Я не хочу зависеть от размещённого фасилитатора:** `@allotrxyz/facilitator` внутри вашего сервера.

---

## Агент с собственным кошельком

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

Держите на адресе агента небольшую сумму USDC: здесь за лимитами следит ваша программа, а не блокчейн. ETH не нужен; за
газ платит фасилитатор продавца.

**Политика**

| Параметр | Что делает |
|---|---|
| `assets` | токены и сети, в которых можно тратить (обязательно) |
| `maxPerRequest` | максимальная сумма одного платежа |
| `budget` | сколько можно потратить всего (`"total"`) или за последние 24 часа (`"24h"`) |
| `confirmAbove` | перед платежом выше порога запрашивает подтверждение у вашей функции |
| `allowedHosts`, `allowedPayTo` | разрешает платить только этим сайтам или адресам |
| `maxValiditySeconds` | сколько действует подписанный платёж (по умолчанию 120) |

**Полезно знать**

- **Бюджет резервируется до подписи.** Если продавец не подтвердил платёж, сумма остаётся в резерве, пока не истечёт срок подписи: до этого
  продавец ещё может ею воспользоваться. Затем `paidFetch.reconcile()` проверяет блокчейн и
  освобождает её. Для этого нужен доступ к блокчейну, см. ниже.
- **По умолчанию журнал расходов хранится в памяти.** С файловым хранилищем, как в примере выше, бюджет сохраняется и
  после перезапуска.
- **Перенаправления не выполняются,** поэтому подпись нельзя переправить на другой сайт.
- **Продавцы, которые берут оплату и ничего не отдают,** попадают в чёрный список (`paidFetch.blocklist`): после двух
  предупреждений за 7 дней они блокируются на 24 часа, затем на 7 дней, а потом навсегда.

Чтобы проверять платежи в блокчейне, передайте две функции, созданные на основе клиента viem:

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

## Платный API со своим фасилитатором

`@allotrxyz/server` работает с размещённым фасилитатором ([пример](/ru/docs/sellers/server#own-package)) или с тем, который
запущен внутри вашего процесса:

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

Этот ключ только платит за газ; платежи идут прямо на `payTo`. Возьмите для него отдельный ключ, запускайте один процесс на
ключ и укажите свой адрес RPC в `BASE_MAINNET_RPC_URL`. Для этой части нужен Node 24 или новее (она использует встроенный
SQLite).

По умолчанию платёж сначала проверяется, затем запускается ваш обработчик, и только если он завершился успешно, платёж
проводится. Если сама работа стоит дорого, укажите в маршруте `flow: "upfront"`: тогда платёж проводится до её начала.

---

## Чтение разрешений

В `@allotrxyz/spend-controller` есть ABI контракта, функции для чтения разрешений и сообщения EIP-712 для каждого
подписываемого действия:

```ts
import { createPublicClient, http } from "viem";
import { base } from "viem/chains";
import { availableToTopUp, readGrant } from "@allotrxyz/spend-controller";

const client = createPublicClient({ chain: base, transport: http() });
const grant = await readGrant(client, 1n);
console.log(grant.owner, grant.agent, await availableToTopUp(client, 1n)); // in µUSDC
```

---

## Запуск всего сервиса у себя

Размещённые сервисы (MCP-сервер, панель, релей, фасилитатор) находятся в том же
[репозитории на GitHub](https://github.com/0xAlpErTunga/allotr), и их можно запустить на своей машине. Что для
этого нужно, описано в [Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md) (на английском).
Лицензия этих сервисов (FSL-1.1-ALv2) запрещает предлагать их как конкурирующий сервис; через два года каждая версия
переходит на Apache-2.0.

Нашли ошибку или чего-то не хватает? Откройте issue на GitHub. О проблемах безопасности пишите на
[security@allotr.xyz](mailto:security@allotr.xyz).
