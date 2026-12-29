---
title: "向 AI 智能体收费"
description: "按次向智能体收取 USDC，直接到你的钱包。两种方式，以及背后的结算服务端点。"
---

想要你数据的智能体会请求你的 API，得知价格，付款，然后拿到答案。这套协议叫 [x402](https://www.x402.org/)。区块链部分由 Allotr 处理：检查每笔付款，在 Base 上发送并支付 gas。钱从智能体直接到你的地址，我们从不经手保管。

<a id="two-ways"></a>

## 两种销售方式

<div class="ways">
<div>

### 无代码

你有一个用密钥访问的 API。在面板中定价，智能体通过我们提供的地址调用。

- 服务器无需改动
- 返回 JSON 的 `GET` 端点
- 每次调用 0.01 USDC 起
- 每笔销售额的 2%，另加结算费

[无代码销售 →](/zh/docs/sellers/no-code)

</div>
<div>

### 在你的服务器上

用几行代码给 API 加上 x402，并把 Allotr 用作结算服务。

- 任何方法、任何返回类型
- 自己的地址，自己的规则
- 价格自定
- 仅收结算费

[接入你的服务器 →](/zh/docs/sellers/server)

</div>
</div>

两种方式使用同一个卖家账户、同样的收款地址和同一个手续费授权。可以先从无代码开始，以后再迁到自己的服务器。

<a id="account"></a>

## 设置账户

打开 [app.allotr.xyz/app/sellers](https://app.allotr.xyz/app/sellers)，登录并关联收款钱包。然后在**配置**页面：

<ol class="steps">
<li>

### 给出手续费授权

费用不会从你的销售额中扣除，而是先累积，再从这个小额授权中收取。建议值为每天 1 USDC、总共 5 USDC、90 天。需要签名两次；免费且不需要 ETH，但钱包里至少要有 0.10 USDC。

</li>
<li>

### 创建 API 密钥

服务器结算付款时会发送它。它以 `alk_live_` 开头，只显示一次，请保存到服务器的密钥配置中。无代码销售不需要它。

</li>
<li>

### 核对收款地址

我们只向此列表中的地址结算。创建第一个密钥时会自动加入你关联的钱包。即使密钥被盗，也无法把你的收入转到别处。

</li>
</ol>

<div class="note care">

**手续费授权用完后，销售就会停止。** 达到限额、授权到期或钱包 USDC 不足时都会这样。请把每日限额设得明显高于预期费用。它只是上限，只会收取实际产生的费用。

</div>

<a id="connect"></a>

## 接入你的服务器

价格和智能体一侧仍是标准的 x402，你只需加入结算服务地址和密钥。分步说明见[接入你的服务器](/zh/docs/sellers/server)。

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

自己按以下顺序调用下面两个端点：**验证、处理请求、成功后结算**。这样失败的请求永远不会收费。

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
| `POST /verify` | 建议 | 检查已签名的付款但不发送。免费 |
| `POST /settle` | **需要** | 将付款发送到链上并返回交易 |
| `GET /supported` | 不需要 | 方案、网络和发送地址 |
| `GET /pricing` | 不需要 | 当前费用和过去 24 小时的平均值 |

`/verify` 和 `/settle` 使用相同的请求体。两者都请带上 `Authorization: Bearer alk_live_…` 请求头：

```json
{ "x402Version": 2, "paymentPayload": { }, "paymentRequirements": { } }
```

`/verify` 不带密钥也会响应。带上密钥后适用你自己的限制，而且我们无法为你结算的付款（地址不在列表中、手续费额度不足）会在你处理之前就被拒绝。

无效付款不是 HTTP 错误：状态码为 200，原因在返回内容里。

<div class="note">

**`settlement_pending` 和 `settlement_in_progress` 不是错误。** 付款正在途中，或者暂时还没能发送。几秒后重复同样的请求；如果是 `/verify` 返回的，请先再问一次，再处理请求。全部答复见[错误与限制](/zh/docs/sellers/errors)。

</div>

每个端点的示例：[结算服务 API](/zh/docs/facilitator-api)。

<a id="cost"></a>

## 费用

每次成功结算收取实际 gas 成本 × 1.25，最低 0.001 USDC。检查、失败的付款和被拒绝的请求免费。智能体付你 0.01 USDC，你就收到 0.01 USDC。按我们的测量，1,000 笔结算约花费 1.60 USDC。详见[费用与额度](/zh/docs/sellers/fees)。

<a id="security"></a>

## 安全

- **API 密钥动不了钱：** 它只允许“结算这笔付款”。即使泄露，结算也只能发往**你允许的地址**；窃取者无法结算到自己的地址再让你付费用。一发现就在面板里撤销。Allotr 只保存密钥的 SHA-256 哈希。
- **手续费授权有上限：** 收取者最多只能收走授权的每日和总限额，而且只收已累积的费用。授权在链上；可以在面板里或直接在合约里撤销。
- **卖家彼此分开：** 失败的付款按卖家分别记录，措施也只针对相关卖家。在此期间，该卖家的部分付款可能会多花几秒，或者买家需要再试一次。

其余内容，包括部分付款经过的合约，见[架构与安全](/zh/docs/security)。

<a id="test"></a>

## 不用真钱试一试

同样的服务也运行在 Base Sepolia 上，使用测试 USDC：面板 `https://testnet.allotr.xyz/app/`，结算服务 `https://facilitator-testnet.allotr.xyz`，网络 `eip155:84532`。那里的密钥以 `alk_test_` 开头。
