---
title: "卖家指南：改用 Allotr 结算服务"
description: "为通过 x402 收费的 API 准备的设置、接入、费用、错误码和 webhook 说明。"
---

如果你的 API 通过 [x402](https://www.x402.org/) 收费（HTTP 402 → 智能体发送签名付款 → 你来结算），可以把结算交给 **Allotr 结算服务**。智能体的付款会**直接进入你的钱包**；由我们把交易发上链并支付 gas。你的服务器不需要任何加密基础设施（RPC、gas 钱包、nonce 管理）。

> **在 Base 上公开测试中：** Base（`eip155:8453`），USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`；任何人都可以开户。想用测试 USDC 试试：`https://facilitator-testnet.allotr.xyz`，`eip155:84532`，密钥以 `alk_test_` 开头。

| | |
|---|---|
| 结算服务地址 | `https://facilitator.allotr.xyz` |
| 面板 | `https://app.allotr.xyz/app/sellers` |
| 协议 | x402 v2，`exact` 方案（EIP-3009 `transferWithAuthorization`） |
| 费用 | 每次成功结算：**实际 gas 成本 × 1.25，最低 0.001 USDC**；验证免费 |

目录：[工作原理](#工作原理) · [设置（面板）](#1-设置在面板里只需一次) · [接入你的服务器](#2-接入你的服务器) · [让智能体找到你](#让智能体找到你) · [成为已验证卖家](#成为已验证卖家) · [费用与信用](#费用与信用) · [结果与错误](#结果与错误码) · [Webhook](#webhook) · [安全](#安全) · [常见问题](#常见问题)

---

## 工作原理

```
智能体 ──(1) GET /api/data──────────────▶ 你的服务器 ──▶ 402 + 付款条件（价格，payTo = 你的钱包）
智能体 ──(2) 签名付款 (PAYMENT-SIGNATURE)▶ 你的服务器 ──(3) POST /verify ─▶ Allotr 结算服务
                                        你的服务器：处理请求
                                        你的服务器 ──(4) POST /settle + API 密钥 ─▶ Allotr 结算服务 ──▶ 链上
智能体 ◀──(5) 数据 + 回执 (PAYMENT-RESPONSE)── 你的服务器
                                        （之后，可选）Allotr ──webhook──▶ 你的服务器
```

- 智能体对 Allotr 一无所知，也不需要知道；它用任意 x402 客户端付款。
- 钱从智能体**直接**转到你的 `payTo` 地址；Allotr 从不经手。
- 我们的费用不从付款里扣：智能体付 0.01，你就收到 0.01。费用会记为欠款，再从你给的**手续费授权**里批量收取（[见下文](#费用与信用)）。

---

## 1. 设置（在面板里，只需一次）

你需要一个能在浏览器里使用的加密钱包（扩展，或钱包应用自带的浏览器）。打开 `https://app.allotr.xyz/app/sellers`，用邮箱验证码、Google 或钱包登录，并关联用来收款的钱包。**配置**页面有四个步骤：

Allotr 在 [部分国家和地区](/zh/docs/troubleshooting#countries)不可用。

1. **手续费授权。** “给 Allotr 一个手续费授权”会给我们的费用收取者一个有上限的授权（在链上，SpendController 合约里），让它**只能从你的钱包收取已累积的结算服务费用**。
   - 预填的值（每天最多 1 USDC、总共 5 USDC、90 天）只是建议；请按你的销量调整（[下文](#费用与信用)有粗略的公式）。授权事后不能修改：想要不同的限额，就给一个新的，再撤销旧的。
   - 需要签名两次（USDC 的 `permit` + 授权）；不需要 ETH。这个授权免费，但你的钱包里至少要有 **0.10 USDC**（防止用空密钥刷垃圾请求）。
   - 提示：**用收款的那个钱包**来给授权；每次卖出都有钱进入那里，费用也从那里付。
   - **授权用完后结算会停止：** 当某个限额用完、授权到期，或者钱包里 USDC 不够时，新的结算会被 402（`fee_credit_insufficient`）拒绝，直到你给出新的授权。在那之前，`fee_grant.low` [webhook](#webhook) 会提醒你。撤销授权也会停止你的结算。
2. **API 密钥。** “创建密钥”（签名）。密钥（`alk_live_…`）**只显示一次**；请保存到服务器的密钥配置里。下面的示例从环境变量 `ALLOTR_FACILITATOR_KEY` 读取它。请为每台服务器使用单独的密钥；最多可以有 20 个有效密钥，并可分别撤销。
3. **收款地址（payTo）。** 只有发往这个列表里地址的付款才会被结算。创建第一个密钥时，已关联的钱包会自动加入；添加或移除其他地址需要签名。
4. **加到你的服务器。** 见下一节。

**概览**页面显示最近 7 天的结算金额，缺了哪一步时会提醒你。**结算**页面列出每一笔结算及其费用，以及被我们拒绝的结算和原因，并可导出为 CSV。

---

## 2. 接入你的服务器

你的服务器上只需要改**结算服务地址**，以及给 `/settle` 请求加上带 **API 密钥**的请求头。价格、`payTo`、付费端点和智能体那一侧都不变。

### x402 官方包（`@x402/hono`）

已用 `@x402/core` 2.31.0、`@x402/hono` 2.31.0 和 `@x402/evm` 2.31.0 实际验证：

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

`payTo` 地址必须在面板的**收款地址**列表里，否则结算会返回 403。

### 其他官方包（`@x402/express`、`@x402/next` …）

这些包同样通过 `@x402/core` 的 `HTTPFacilitatorClient` 与结算服务通信：像上面一样传入 `url` 和 `createAuthHeaders` 即可。遇到问题请告诉我们。

### 其他语言 / 自己写的 x402 代码

结算服务提供标准的 x402 v2 HTTP 接口：

| 端点 | 密钥 | 说明 |
|---|---|---|
| `GET /supported` | 不需要 | 支持的方案/网络和签名者地址 |
| `POST /verify` | 不需要 | `{ x402Version, paymentPayload, paymentRequirements }` → `{ isValid, invalidReason?, invalidMessage?, payer? }` |
| `POST /settle` | **需要** | 同样的请求体 → `{ success, transaction, network, payer?, amount?, errorReason?, errorMessage? }` |
| `GET /pricing` | 不需要 | 当前价格和过去 24 小时的平均费用 |

给 `/settle` 请求加上 `Authorization: Bearer alk_live_…` 请求头。示例：

```bash
curl https://facilitator.allotr.xyz/supported
curl https://facilitator.allotr.xyz/pricing
```

推荐的顺序（x402 的默认流程）：**验证 → 处理请求 → 成功后再结算**。不要结算失败的请求。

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

它会验证付款、运行你的处理函数，并且只在处理函数成功时才结算。如果结算比平时慢，它会自动再次询问（最长 45 秒）。

---

## 让智能体找到你

结算服务维护一个公开的**服务目录**，收录通过它结算的付费端点。使用 Allotr 的智能体用 `list_services` 搜索这个目录，面板的服务页面也会显示它。免费，无需注册。

要被收录，请在端点的 402 响应中用 x402 的 [`bazaar` 扩展](https://github.com/x402-foundation/x402/blob/main/specs/extensions/bazaar.md)描述它。使用 `@allotrxyz/server` 时，在路由中添加 `discovery` 和 `service`：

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

第一笔带有这些信息的付款用你的 API 密钥结算后，结算服务会在不付款的情况下调用该端点一次。如果它返回 402，并且要求付款到你账户允许的某个地址，就会被收录。价格、描述和名称都取自这个响应，绝不采用买家发来的内容。

- 只收录 `https` 地址上的 `GET` 和 `POST` 端点。查询参数不计入条目；`/users/:id` 这样的路由模板只算一条。
- 赌博、博彩（包括赔率和预测市场）和成人内容类服务不会收录，既不会出现在这里，也不会出现在已验证卖家中。
- 端点每天重新检查一次。连续三次检查失败，或 30 天没有付款，就会从目录中移除，下次付款后恢复。
- 在面板的**卖家 → 目录**中，可以查看你的端点和未被收录的原因，也可以隐藏其中一个或全部。
- `/settle` 的响应带有 `EXTENSION-RESPONSES` 头（base64 编码的 JSON），说明这些信息是否被接受。

任何人都可以读取目录：

```bash
curl "https://facilitator.allotr.xyz/discovery/search?query=weather"
curl "https://facilitator.allotr.xyz/discovery/resources?limit=20"
```

被收录不代表卖家已经过验证。要成为已验证卖家，请看下一节。

---

## 成为已验证卖家

已验证卖家证明了某个域名和它的收款地址属于同一方。好处是：你会出现在 `list_services` 和服务页面的已验证卖家里，智能体付款给你之前不会看到“不在目录中”的提示，**只向已验证卖家付款**的智能体也可以付款给你。它是免费的，也不要求你使用我们的结算服务。

在面板里打开**卖家 → 目录**，输入你的域名和收款地址。然后：

1. 把面板显示的文件放到 `https://<你的域名>/.well-known/allotr.json`：

   ```json
   {
     "allotr": 1,
     "account": "<your account id, shown in the panel>",
     "payTo": ["0xYOUR_WALLET"],
     "serviceName": "Example Weather",
     "description": "Weather for any city"
   }
   ```

   它必须能通过 https 直接打开，不经过重定向。`serviceName`（最多 80 个字符）和 `description`（最多 400 个字符）是可选的。
2. 用每个收款地址对应的钱包签名。如果是 Safe，请使用“用 Safe 签名”，并粘贴它给出的代码。
3. 点击“验证并加入目录”。不需要等待审核。

- 一个账户最多可以有 10 个域名，每个域名最多 5 个收款地址。子域名算作单独的域名：请登记付费端点所在的那个。
- 文件每天检查一次。连续三次检查失败后，该域名会被暂停，我们会发邮件通知你；文件恢复正确后，暂停就会解除。
- **已验证说明的是身份，而不是质量。** 如果 30 天内有 10 个不同账户举报你收了钱却没有交付，你会对所有 Allotr 用户显示标记。你可以在同一个页面申诉，由我们复核。

---

## 费用与信用

**费用：** 每次成功结算，收取该笔交易的**实际** gas 成本（L2 执行 + L1 数据费，取自回执）× ETH/USD（Chainlink）× **1.25**，最低 **0.001 USDC**。验证（`/verify`）、失败的结算和被拒绝的请求都免费。没有免费额度。当前数值：`GET /pricing`。

在 gas 之上多收的 25% 是 Allotr 的收入。以一笔实测的结算为例（约 86k gas，每笔 gas 约 0.00128 USDC）：1,000 笔结算大约花你 **1.60 USDC**，其中 1.28 USDC 是付给网络的 gas，**0.32 USDC** 归 Allotr。gas 价格会变，这些数字也会跟着变；当 gas 低于 0.0008 USDC 时按最低 0.001 收取，1,000 笔结算就是 1 USDC。

**收取：** 费用先累积为欠款；当欠款超过**收取阈值**（至少 0.10 USDC，新账户从 0.02 USDC 起，gas 上涨时会更高），或者最早的一笔费用满 24 小时，费用收取者就会用一笔交易从你的手续费授权里收走。这笔交易由 Allotr 自己付 gas 发送。例如：每天 1000 笔结算的卖家，每天大约收取 16 次；每天 20 笔的卖家，每天收取一次。

**信用检查：** 每次 `/settle` 之前，我们会检查你的未付欠款 + 这笔结算可能产生的最大费用，是否不超过下面几项中最小的那个：

- 目前能从你的手续费授权里收取的金额（授权的限额、你钱包里的 USDC、你给合约的 allowance），
- **欠款上限：** 新账户至少为 0.50 USDC（阈值的 1.25 倍），但会逐步达到：从约 0.06 USDC 开始，每次收取后增加；已付至少 1 USDC、开户满 7 天、且最近一次收取没有失败的账户，至少为 1 USDC（阈值的 3 倍）。

如果超出，结算**根本不会发出**，并返回 402（见下文）。换句话说，手续费授权用完或到期时，你的销售就会停下；请把限额设得明显高于你的销量，并留意 `fee_grant.low`。不要把授权的限额卡得太紧：限额是上限而不是账单；收走的只有真正累积的费用。粗略估算：每日限额 ≈ 每天结算笔数 × 平均费用（`/pricing`）× 3，至少 1 USDC（例如每天 1000 笔 × ~0.0015 → ~5 USDC）。

---

## 结果与错误码

无效的付款不算 HTTP 错误：`/verify` 和 `/settle` 会返回 **200**，结果在响应体里。

- `/verify`：`isValid`，为 false 时还有 `invalidReason`。
- `/settle`：`success`，为 false 时还有 `errorReason`。

最常见的原因：

- **`address_not_allowed`**：买家或你自己的地址在制裁名单上。请不要交付；再次请求结果也一样。
- **`insufficient_funds`**：买家的 USDC 不够。请再次返回 402。
- **`invalid_exact_evm_payload_authorization_valid_before`**：已签名的付款过期了。请再次返回 402；如果你的处理时间较长，请调大 `maxTimeoutSeconds`。
- **`invalid_exact_evm_payload_authorization_value_mismatch`** 或 **`invalid_exact_evm_payload_recipient_mismatch`**：金额或地址和你要求的不一致。不要交付，并检查你发给 `/verify` 和 `/settle` 的付款条件是否相同。
- **`invalid_exact_evm_nonce_already_used`** 或 **`duplicate_settlement`**：这笔付款已经为之前的某个请求结算过了。不要重复交付。
- **`settlement_pending`**：交易已发送但尚未确认；它的哈希在 `transaction` 里。几秒钟后再次发送同样的 `/settle` 请求。
- **`settlement_in_progress`**：同一笔付款正在结算。几秒钟后再次发送同样的 `/settle` 请求。
  它也可能表示我们现在无法发送这位买家的付款（也会作为 `/verify` 的 `invalidReason` 返回）；这种情况下资金没有移动。
- **`invalid_exact_evm_facilitator_insufficient_balance`**：是我们这边的问题，付款本身没有问题。请稍后再试。

重复发送 `/settle` 请求是安全的：一笔已签名的付款只能动一次钱，也只收你一次费用。

HTTP 错误针对的是请求本身：

| 状态码 | `error` | 含义 | 怎么办 |
|---|---|---|---|
| 400 | — | 请求体格式错误（缺少 `x402Version`、`paymentPayload` 或 `paymentRequirements`） | 修正请求 |
| 401 | `api_key_required` | `/settle` 没带密钥，或密钥无效、已撤销 | 在面板里创建 / 检查密钥 |
| 402 | `fee_credit_insufficient` | 费用信用不足：没有手续费授权、剩余不够，或已达到欠款上限 | 查看 `message` 字段；在面板里给出新的授权（配置，第 1 步）；如果是欠款上限，下一次收取后会解除 |
| 403 | `pay_to_not_allowed` | `payTo` 不是允许的地址 | 在面板里添加该地址（配置，第 3 步） |
| 403 | `region_blocked` | 账户超过一周在[我们不提供服务的国家或地区](/zh/docs/troubleshooting#countries)使用 | 从其他国家或地区打开面板 |
| 413 | — | 请求体超过 16 KB | — |
| 429 | `rate_limited` | 频率限制；按 `Retry-After` 请求头等待 | — |
| 500 | `internal_error` | 意外错误 | 重试；如果持续出现，请告诉我们 |
| 503 | `sanctions_unavailable` | 暂时无法读取制裁名单 | 一分钟后重试 |

**频率限制：** 每个 IP 每分钟 120 个请求（`/verify`、`/supported`、`/pricing`）；每个密钥每秒 10 笔、每分钟 300 笔结算（单个买家最多约 8 笔和 240 笔）；使用无效密钥时，每个 IP 每分钟最多 30 次尝试。
请在 `/verify` 请求中也带上密钥：这样它与 `/settle` 的限制相同，而且我们无法为你结算的付款（地址不在允许列表、手续费额度不足）会在你开始处理之前就被拒绝。

---

## Webhook

可选。发生事件时，Allotr 会向你在面板里设置的 **https** 地址 POST 一个签名的 JSON 请求体。Webhook 不影响智能体的付款流程：你的服务器从 `/settle` 的响应里就能立刻知道结算结果；webhook 用于记账、订单记录和提醒。

在面板里打开**卖家 → 配置 → Webhook**，填写地址并选择事件，然后点击“添加 URL（签名）”。**签名密钥**（`whsec_…`）只显示一次。点击“发送测试”会投递一个 `ping` 事件。

| 事件 | 时机 | `data` |
|---|---|---|
| `settlement.succeeded` | 结算已上链；算出费用后发送（几秒钟）。如果 2 分钟内算不出费用，`fee: null` | `transaction`, `payer`, `payTo`, `amount`, `fee`, `settledAt` |
| `settlement.failed` | `/settle` 返回失败（付款无效、余额不足…） | `payer`, `payTo`, `amount`, `reason`, `transaction` |
| `settlement.rejected` | 因信用不足没有尝试结算（402）；每个账户每 10 分钟最多一次 | `payTo`, `amount`, `reason` |
| `fees.collected` | 已从你的手续费授权里收取累积的费用 | `collection`, `grantId`, `amount`, `transaction`, `charges` |
| `fee_grant.low` | 能从你的手续费授权里收取的金额快不够了（低于欠款上限的 2 倍；只发一次） | `collectable`, `debtCap`, `grants` |
| `ping` | 来自面板的测试 | `message` |

金额是 µUSDC（6 位小数）字符串：`"1000"` = 0.001 USDC。

**请求体：**

```json
{
  "id": "evt_…",
  "type": "settlement.succeeded",
  "created": 1795948688,
  "network": "eip155:8453",
  "data": { "transaction": "0x…", "payer": "0x…", "payTo": "0x…", "amount": "1000", "fee": "1824", "settledAt": 1795948687 }
}
```

**请求头：** `Allotr-Signature: t=<unix 秒>,v1=<hex>`、`Allotr-Event-Id`、`Allotr-Event-Type`。

**验证签名**（`v1` = HMAC-SHA256(密钥, `"<t>.<原始请求体>"`)）。请在解析 JSON **之前用原始文本**验证；如果 `t` 早于 5 分钟就拒绝（防重放）：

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

**投递规则：**

- 返回 **2xx** = 已送达。其他情况（10 秒超时，包括 3xx；不跟随重定向）都会重试：30 秒、2 分钟、10 分钟、30 分钟、1 小时、3 小时、6 小时、12 小时（共 9 次，大约一天）。
- **至少一次：** 同一个事件可能到达不止一次；请按 `id` 去重。不保证顺序。
- 连续 3 天什么都收不到的地址会被停用；你可以在面板里重新启用。面板会显示最近的投递记录和失败原因。
- 地址必须是公开的 https 地址（本地或私有网络地址会被拒绝）。每个账户最多 5 个地址。

---

## 安全

- **API 密钥动不了钱：** 它只允许“结算这笔付款”。即使泄露，结算也只能发往**你允许的地址**；窃取者无法结算到自己的地址再让你付费用。一发现就在面板里撤销。Allotr 只保存密钥的 SHA-256 哈希。
- **手续费授权有上限：** 收取者最多只能收走授权的每日和总限额，而且只收已累积的费用。授权在链上；可以在面板里或直接在合约里撤销。
- **面板操作需要签名：** 修改密钥、payTo 和 webhook 地址都需要关联到你账户的钱包签名。即使邮箱被盗，也改不了这些。
- **智能体一方的风险：** 最坏情况下，智能体损失的也只是它签过的一笔金额；真正的信任问题在于你是否交付。默认流程（验证 → 处理 → 结算）绝不会让智能体为失败的请求付钱。

---

## 常见问题

**Allotr 会经手钱吗？** 不会。付款从智能体直接转到你的 `payTo` 地址。

**费用会从付款里扣吗？** 不会。你收到全额付款；费用另外从你的手续费授权里批量收取。

**为什么用手续费授权而不是账单？** 因为我们先垫付结算的 gas，授权能把欠款风险限制在一个小而明确的金额内（欠款上限）。不需要银行卡，也没有账单；几分钟就能开好账户。

**怎么给买家退款？** 从你自己的钱包把 USDC 转回买家的地址（`/settle` 响应里的 `payer`）。这里没有拒付：已结算的付款，买家和我们都无法收回。

**智能体必须使用 Allotr 吗？** 不用。智能体用任意 x402 客户端付款，也不知道结算服务是谁。

**可以换成别的结算服务吗？** 可以：在你的服务器上改结算服务地址就行。撤销手续费授权之前，请等最后的费用收取完（最多 24 小时；届时面板里的“未付手续费”会变为零）。

**有测试网络吗？** 有。同样的服务也运行在 Base Sepolia 上，使用测试 USDC：面板 `https://testnet.allotr.xyz/app/`，结算服务 `https://facilitator-testnet.allotr.xyz`，网络 `eip155:84532`。那里的密钥以 `alk_test_` 开头。
