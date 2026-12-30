---
title: "接入你的服务器"
description: "给你的 API 加上 x402，用 Allotr 作为结算服务：账户、密钥、代码和上线前的检查。"
---

报价和处理请求由你的服务器完成。Allotr 负责检查付款、把付款发送到 Base 上，并支付 gas。

<ol class="flow">
<li data-from="智能体" data-to="你的服务器"><span>请求数据</span></li>
<li data-from="你的服务器" data-to="智能体"><span>返回 402，附上价格和你的地址</span></li>
<li data-from="智能体" data-to="你的服务器"><span>附上已签名的付款，再请求一次</span></li>
<li data-from="你的服务器" data-to="Allotr"><span>先 <code>/verify</code>，再处理请求，最后 <code>/settle</code></span></li>
<li data-from="你的服务器" data-to="智能体"><span>交付数据和回执</span></li>
</ol>

<a id="setup"></a>

## 设置账户

你需要一个能在浏览器里使用的加密钱包（扩展，或钱包应用自带的浏览器）。打开 `https://app.allotr.xyz/app/sellers`，用邮箱验证码、Google 或钱包登录，并关联用来收款的钱包。**配置**页面有四个步骤：

<ol class="steps">
<li>

### 手续费授权

点击“给 Allotr 一个手续费授权”，就会在链上的 SpendController 合约里创建一个有上限的授权，凭这个授权，我们的手续费收取地址**只能从你的钱包收取已累积的结算手续费**。

- 预填的值（每天最多 1 USDC、总共 5 USDC、90 天）只是建议；请按你的销量调整（[费用与额度](/zh/docs/sellers/fees)有粗略的公式）。授权创建后不能修改：想换限额，就创建一个新的，再撤销旧的。
- 需要签名两次（USDC 的 `permit` + 授权）；不需要 ETH。创建这个授权不收费，但你的钱包里至少要有 **0.10 USDC**（防止有人用没有余额的账户创建密钥、滥发请求）。
- 提示：最好**用收款的那个钱包**来创建授权：每次销售的钱都进入那里，手续费也从那里付。
- **授权用完后结算会停止：** 当某个限额用完、授权到期，或者钱包里的 USDC 不够时，新的结算会被拒绝并返回 402（`fee_credit_insufficient`），直到你创建新的授权。在这之前，`fee_grant.low` [webhook](/zh/docs/sellers/webhooks) 会提醒你。撤销授权后，你的结算也会停止。

</li>
<li>

### API 密钥

点击“创建密钥”并签名。密钥（`alk_live_…`）**只显示一次**；请保存到服务器的密钥配置里。下面的示例从环境变量 `ALLOTR_FACILITATOR_KEY` 读取它。请为每台服务器使用单独的密钥；最多可以有 20 个有效密钥，并可分别撤销。

</li>
<li>

### 收款地址（payTo）

只有付到这个列表里的地址的款项才会被结算。创建第一个密钥时，已关联的钱包会自动加入；添加或移除其他地址需要签名。

</li>
<li>

### 加到你的服务器

方法见下文。

</li>
</ol>

Allotr 在[部分国家和地区](/zh/docs/troubleshooting#countries)不可用。

<a id="connect"></a>

## 加入你的代码

你的服务器只需要做两处改动：换成我们的**结算服务地址**，并在 `/settle` 请求中加上带 **API 密钥**的请求头。价格、`payTo`、付费端点和智能体那一侧都不变。

<a id="official"></a>

### x402 官方包（`@x402/hono`）

已用 `@x402/core` 2.31.0、`@x402/hono` 2.31.0 和 `@x402/evm` 2.31.0 实际测试过：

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

`payTo` 地址必须在面板的**收款地址**列表里，否则结算会返回 403。

其他 x402 官方包同样通过 `@x402/core` 的 `HTTPFacilitatorClient` 与结算服务通信：像上面一样传入 `url` 和 `createAuthHeaders` 即可。遇到问题请告诉我们。

<a id="own-package"></a>

### `@allotrxyz/server`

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

它会验证付款、运行你的处理函数，并且只在处理函数成功时才结算。如果结算比平时慢，它会自动重试查询（最长 45 秒）。

每个收费路径都要从应用根路径开始写完整。不支持参数（`/users/:id`）和通配符（`/files/*`）：写了这样的路径，服务器不会启动，并会指出是哪一条有误。0.1.2 之前的版本会在未付款的情况下直接返回这类路径的内容，如果你用到了，请更新软件包。

<a id="any-language"></a>

### 其他语言 / 自己写的 x402 代码

在自己的代码里调用两个端点即可，[结算服务 API](/zh/docs/facilitator-api) 页面有这两个端点的示例。推荐的顺序（x402 的默认流程）：**验证 → 处理请求 → 成功后再结算**。不要结算失败的请求。

<a id="before-live"></a>

## 上线之前

- **先在测试网络上试。** 只需更改结算服务地址、网络和密钥：见[网络与地址](/zh/docs/networks)。
- **处理好“尚未完成”的情况。** `settlement_pending` 和 `settlement_in_progress` 不代表失败，几秒后再查询一次即可：见[错误与限制](/zh/docs/sellers/errors)。
- **给手续费授权留出余量。** 授权一旦用完，销售就会停止：见[费用与额度](/zh/docs/sellers/fees)。

**概览**页面显示最近 7 天的结算金额，如果配置还缺哪一步，也会提醒你。**结算**页面列出每一笔结算及其费用，以及被我们拒绝的结算和原因，并可导出为 CSV。

<a id="security"></a>

## 安全

- **API 密钥动不了钱：** 它只能用来请求“结算这笔付款”。即使泄露，款项也只能结算到**你允许的地址**；窃取者无法把款项结算到自己的地址，再让你承担手续费。一旦发现泄露，请立即在面板里撤销。Allotr 只保存密钥的 SHA-256 哈希。
- **手续费授权有上限：** 我们收取的金额最多不超过授权的每日限额和总限额，而且只收已累积的费用。授权在链上，你可以在面板里撤销，也可以直接通过合约撤销。
- **面板操作需要签名：** 修改密钥、payTo 和 webhook 地址都需要关联到你账户的钱包签名。即使邮箱被盗，也改不了这些。
- **智能体一方的风险：** 最坏情况下，智能体损失的也只是它签过名的那一笔钱；真正需要信任的，是你会不会交付。默认流程（验证 → 处理 → 结算）绝不会让智能体为失败的请求付钱。

<a id="faq"></a>

## 常见问题

### Allotr 会经手钱吗？

不会。付款从智能体直接转到你的 `payTo` 地址。

### 怎么给买家退款？

从你自己的钱包把 USDC 转回买家的地址（`/settle` 响应里的 `payer`）。这里没有银行卡那样的拒付机制：已结算的付款，买家和我们都无法收回。

### 智能体必须使用 Allotr 吗？

不用。智能体可以用任意 x402 客户端付款，也不需要知道你用的是哪家结算服务。

### 可以换成别的结算服务吗？

可以，在你的服务器上换掉结算服务地址就行。撤销手续费授权之前，请等最后一批手续费收取完（最多 24 小时；届时面板里的“未付手续费”会变为零）。
