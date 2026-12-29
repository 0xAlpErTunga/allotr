---
title: "向 AI 智能体收费"
description: "按次向智能体收取 USDC，钱直接进你的钱包。本页介绍两种方式，以及背后的结算服务端点。"
---

智能体需要你的数据时，会请求你的 API，得知价格后付款，然后拿到数据。这套协议叫 [x402](https://www.x402.org/)。区块链部分由 Allotr 处理：检查每笔付款、把它发送到 Base 上，并支付 gas。钱从智能体直接到你的地址，我们从不保管。

<a id="two-ways"></a>

## 两种销售方式

<div class="ways">
<div>

### 无代码

适合已有一个用密钥访问的 API 的情况。你在面板中定价，智能体通过我们提供的地址调用。

- 服务器无需改动
- 返回 JSON 的 `GET` 端点
- 每次调用 0.01 USDC 起
- 每笔销售额的 2%，另加结算手续费

[无代码销售 →](/zh/docs/sellers/no-code)

</div>
<div>

### 在你的服务器上

用几行代码给 API 加上 x402，并把 Allotr 用作结算服务。

- 任何方法、任何返回类型
- 用自己的地址，按自己的规则
- 价格自定
- 只收结算手续费

[接入你的服务器 →](/zh/docs/sellers/server)

</div>
</div>

两种方式共用一个卖家账户、同一组收款地址和同一个手续费授权。你可以先从无代码开始，以后再迁到自己的服务器。

<a id="account"></a>

## 设置账户

打开 [app.allotr.xyz/app/sellers](https://app.allotr.xyz/app/sellers)，登录并关联收款钱包。然后在**配置**页面：

<ol class="steps">
<li>

### 创建手续费授权

手续费不会从你的销售额中扣除，而是先累积，再从这个小额授权中收取。建议设为每天 1 USDC、总共 5 USDC、有效期 90 天。创建时需要签名两次，不收费，也不需要 ETH，但钱包里至少要有 0.10 USDC。

</li>
<li>

### 创建 API 密钥

你的服务器在结算付款时要带上这个密钥。它以 `alk_live_` 开头，只显示一次，请保存到服务器的密钥配置中。无代码销售不需要密钥。

</li>
<li>

### 核对收款地址

我们只向这个列表中的地址结算。创建第一个密钥时，你已关联的钱包会自动加入列表。即使密钥被盗，也没人能把你的收入转到别处。

</li>
</ol>

<div class="note care">

**手续费授权用完后，销售就会停止。** 达到限额、授权到期或钱包里的 USDC 不足，都会导致这种情况。请把每日限额设得明显高于预计的手续费。限额只是上限，我们只收取实际产生的费用。

</div>

<a id="connect"></a>

## 接入你的服务器

定价方式和智能体那一侧仍是标准的 x402，你只需加上结算服务的地址和密钥。分步说明见[接入你的服务器](/zh/docs/sellers/server)。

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

我们自己的 Hono 中间件。价格是 USDC 金额；在 Base 主网上请设置 `ALLOTR_NETWORK=base`（默认是 Base Sepolia）。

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
<div data-label="任何语言">

自己调用下面两个端点，顺序是：**验证、处理请求、成功后结算**。这样，失败的请求永远不会收费。

```bash
curl https://facilitator.allotr.xyz/supported
```

</div>
</div>

<a id="endpoints"></a>

## 结算服务端点

地址是 `https://facilitator.allotr.xyz`。它在 Base（`eip155:8453`）上运行，采用 x402 第 2 版和 `exact` 方案。

| 端点 | 密钥 | 作用 |
|---|---|---|
| `POST /verify` | 建议带上 | 检查已签名的付款，但不发送。免费 |
| `POST /settle` | **需要** | 将付款发送到链上并返回交易 |
| `GET /supported` | 不需要 | 方案、网络和发送地址 |
| `GET /pricing` | 不需要 | 当前费用和过去 24 小时的平均值 |

`/verify` 和 `/settle` 使用相同的请求体。两者都请带上 `Authorization: Bearer alk_live_…` 请求头：

```json
{ "x402Version": 2, "paymentPayload": { }, "paymentRequirements": { } }
```

`/verify` 不带密钥也会响应。带上密钥后，会按你自己的频率限制计算；而且，如果有付款我们无法为你结算（地址不在列表中、手续费额度不足），在你处理请求之前就会被拒绝。

付款无效不算 HTTP 错误：状态码仍是 200，原因写在返回内容里。

<div class="note">

**`settlement_pending` 和 `settlement_in_progress` 不是错误。** 付款正在处理，或者暂时还没能发出。请在几秒后重新发送同样的请求；如果是 `/verify` 返回的，请先再查询一次，再处理请求。所有返回结果见[错误与限制](/zh/docs/sellers/errors)。

</div>

每个端点的示例：[结算服务 API](/zh/docs/facilitator-api)。

<a id="cost"></a>

## 费用

每次成功结算收取实际 gas 成本 × 1.25，最低 0.001 USDC。检查付款、失败的付款和被拒绝的请求都不收费。智能体付 0.01 USDC，你就收到 0.01 USDC。按我们的实测，1,000 笔结算大约花费 1.60 USDC。详见[费用与额度](/zh/docs/sellers/fees)。

<a id="security"></a>

## 安全

- **API 密钥动不了钱：** 它只能用来请求“结算这笔付款”。即使泄露，款项也只能结算到**你允许的地址**；窃取者无法把款项结算到自己的地址，再让你承担手续费。一旦发现泄露，请立即在面板里撤销。Allotr 只保存密钥的 SHA-256 哈希。
- **手续费授权有上限：** 我们收取的金额最多不超过授权的每日限额和总限额，而且只收已累积的费用。授权在链上，你可以在面板里撤销，也可以直接通过合约撤销。
- **卖家之间互不影响：** 失败的付款按卖家分别记录，采取措施时也只针对相关卖家。在此期间，该卖家的部分付款可能要多等几秒，或者需要买家再试一次。

其他内容，包括部分付款会经过的合约，见[架构与安全](/zh/docs/security)。

<a id="test"></a>

## 不用真钱试一试

Base Sepolia 上也有一套同样的服务，使用测试 USDC：面板 `https://testnet.allotr.xyz/app/`，结算服务 `https://facilitator-testnet.allotr.xyz`，网络 `eip155:84532`。那里的密钥以 `alk_test_` 开头。
