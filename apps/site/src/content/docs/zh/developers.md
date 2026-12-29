---
title: "开发者指南：开源包"
description: "在自己的代码里使用 x402 客户端、服务器中间件、结算服务核心和合约 SDK，无需 Allotr 账户。"
---

Allotr 中负责签名、检查和结算付款的部分，都以开源包的形式发布在 npm 上。你可以在自己的代码里使用它们，**不需要 Allotr 账户**：密钥始终在你自己手里；除非你选用我们的结算服务或 relay，否则这些包不会调用我们的服务器。许可证为 Apache-2.0。

| 包 | 作用 |
|---|---|
| [`@allotrxyz/client`](https://www.npmjs.com/package/@allotrxyz/client) | 用于智能体：遇到 402 响应时，在你设定的限制（预算、单笔上限、批准、黑名单）内付款 |
| [`@allotrxyz/server`](https://www.npmjs.com/package/@allotrxyz/server) | 用于 API：为端点收费（Hono 中间件） |
| [`@allotrxyz/facilitator`](https://www.npmjs.com/package/@allotrxyz/facilitator) | 用于 API：在你自己的进程里验证和结算付款 |
| [`@allotrxyz/spend-controller`](https://www.npmjs.com/package/@allotrxyz/spend-controller) | 读取 [SpendController 合约](/zh/docs/spend-controller)，并为它生成签名 |
| [`@allotrxyz/delegation`](https://www.npmjs.com/package/@allotrxyz/delegation) | 可选的适配器，支持 MetaMask 的 delegation 和 Coinbase 的 spend permission |
| [`@allotrxyz/shared`](https://www.npmjs.com/package/@allotrxyz/shared) | 其他包共用的内容：网络、USDC 地址、x402 类型 |

这些包是 ES 模块，需要 Node 22 或更新版本。每个进程只能使用一个网络，由环境变量 `ALLOTR_NETWORK` 决定：可以是 `base`，也可以是使用测试 USDC 的 `base-sepolia`（默认）。请在进程启动前设置好。

> 这些包目前是 0.1 版，版本之间的细节可能会有变化。请锁定你使用的版本。

---

## 我需要哪一个？

- **想让我的 AI 工具为 API 付款：** 不需要任何包，连接[托管的 MCP 服务器](/zh/docs/agents)即可。
- **我在开发自己的智能体，由它自己持有密钥：** `@allotrxyz/client`。
- **我想出售 API：** `@allotrxyz/server` 加一个结算服务，或者 x402 的官方包。请看[卖家指南](/zh/docs/sellers)。
- **我不想依赖托管的结算服务：** 在你的服务器里使用 `@allotrxyz/facilitator`。

---

## 自带钱包的智能体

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

智能体的地址里请只放少量 USDC：这里的限额由你的程序执行，而不是在链上执行。不需要 ETH，gas 由卖家的结算服务支付。

**策略**

| 选项 | 作用 |
|---|---|
| `assets` | 可以花费的代币和网络（必填） |
| `maxPerRequest` | 单笔付款的最大金额 |
| `budget` | 累计（`"total"`）或最近 24 小时内（`"24h"`）最多能花的金额 |
| `confirmAbove` | 付款超过门槛时，先调用你的函数来确认 |
| `allowedHosts`、`allowedPayTo` | 只向这些网站或地址付款 |
| `maxValiditySeconds` | 已签名的付款的有效时间，单位为秒（默认 120） |

**值得了解**

- **预算在签名之前就会预留。** 如果卖家没有确认付款，这笔金额会一直预留到签名过期，因为在那之前，卖家仍然可以使用这个签名。过期后调用 `paidFetch.reconcile()`，它会检查链上记录并释放这笔金额。为此需要提供能读取链上数据的函数，见下文。
- **账本默认只保存在内存里。** 像上面那样改用文件存储，重启后预算记录仍会保留。
- **不跟随重定向，** 所以签名不会被转发到别的网站。
- **收了钱却不交付的卖家**会进入黑名单（`paidFetch.blocklist`）：7 天内有两次警告就封禁 24 小时，再犯封禁 7 天，之后永久封禁。

要在链上检查付款，请传入两个由 viem 客户端创建的函数：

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

## 自带结算服务的付费 API

`@allotrxyz/server` 既可以配合托管的结算服务使用（[示例](/zh/docs/sellers/server#own-package)），也可以配合在你自己的进程里运行的结算服务：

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

这把密钥只用来付 gas；付款直接进入 `payTo`。请为结算服务单独准备一把密钥，每把密钥只供一个进程使用，并用 `BASE_MAINNET_RPC_URL` 设置你自己的 RPC 地址。这一部分需要 Node 24 或更新版本（它使用内置的 SQLite）。

默认情况下，先验证付款，再运行你的处理函数，处理成功后才结算。如果处理本身成本很高，可以在路由上设置 `flow: "upfront"`，先结算再处理。

---

## 读取授权

`@allotrxyz/spend-controller` 包含合约的 ABI、读取授权的函数，以及每个签名操作的 EIP-712 消息：

```ts
import { createPublicClient, http } from "viem";
import { base } from "viem/chains";
import { availableToTopUp, readGrant } from "@allotrxyz/spend-controller";

const client = createPublicClient({ chain: base, transport: http() });
const grant = await readGrant(client, 1n);
console.log(grant.owner, grant.agent, await availableToTopUp(client, 1n)); // in µUSDC
```

---

## 运行整套服务

托管服务（MCP 服务器、面板、relay、结算服务）也在同一个 [GitHub 仓库](https://github.com/0xAlpErTunga/allotr)里，可以在你自己的机器上运行；[Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md)（英文）说明了需要准备什么。这些服务的许可证（FSL-1.1-ALv2）不允许用它们来提供与我们竞争的服务；每个版本在两年后转为 Apache-2.0。

发现了 bug，或者缺少什么功能？请在 GitHub 上提 issue。安全问题请不要提 issue，请写信到 [security@allotr.xyz](mailto:security@allotr.xyz)。
