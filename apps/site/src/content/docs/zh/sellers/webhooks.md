---
title: "Webhook"
description: "付款结算成功、结算失败或手续费授权快用完时，发送到你服务器的签名消息。"
---

Webhook 是可选功能。发生事件时，Allotr 会向你在面板里设置的 **https** 地址 POST 一段带签名的 JSON。Webhook 不影响智能体的付款流程：你的服务器从 `/settle` 的响应里就能立刻知道结算结果；webhook 适合用来记账、记录订单和发送提醒。

<a id="setup"></a>

## 设置

在面板里打开**卖家 → 配置 → Webhook**，填写地址并选择事件，然后点击“添加 URL（签名）”。**签名密钥**（`whsec_…`）只显示一次。点击“发送测试”会发送一个 `ping` 事件。

<a id="events"></a>

## 事件

| 事件 | 时机 | `data` |
|---|---|---|
| `settlement.succeeded` | 结算已上链；算出手续费后发送（几秒钟）。如果 2 分钟内算不出手续费，则为 `fee: null` | `transaction`、`payer`、`payTo`、`amount`、`fee`、`settledAt` |
| `settlement.failed` | `/settle` 返回失败（付款无效、余额不足…） | `payer`、`payTo`、`amount`、`reason`、`transaction` |
| `settlement.rejected` | 因手续费额度不足，没有尝试结算（402）；每个账户每 10 分钟最多一次 | `payTo`、`amount`、`reason` |
| `fees.collected` | 已从你的手续费授权里收取累积的手续费 | `collection`、`grantId`、`amount`、`transaction`、`charges` |
| `fee_grant.low` | 手续费授权的剩余额度快不够了（低于欠款上限的 2 倍；只发一次） | `collectable`、`debtCap`、`grants` |
| `ping` | 来自面板的测试 | `message` |

<div class="note good">

如果只选一个事件，就选 `fee_grant.low`：它会在销售中断之前提醒你。

</div>

<a id="body"></a>

## 收到的内容

```json
{
  "id": "evt_…",
  "type": "settlement.succeeded",
  "created": 1795948688,
  "network": "eip155:8453",
  "data": { "transaction": "0x…", "payer": "0x…", "payTo": "0x…", "amount": "1000", "fee": "1824", "settledAt": 1795948687 }
}
```

金额是以 µUSDC（6 位小数）为单位的字符串：`"1000"` = 0.001 USDC。

**请求头：** `Allotr-Signature: t=<unix 秒>,v1=<hex>`、`Allotr-Event-Id`、`Allotr-Event-Type`。

<a id="verify"></a>

## 验证签名

**验证签名**（`v1` = HMAC-SHA256(密钥, `"<t>.<原始请求体>"`)）。请在解析 JSON **之前用原始文本**验证；如果 `t` 是 5 分钟以前的，请拒绝（防重放）：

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

<a id="delivery"></a>

## 投递与重试

- 返回 **2xx** = 已送达。其他情况（包括 10 秒超时和 3xx；我们不跟随重定向）都会重试：30 秒、2 分钟、10 分钟、30 分钟、1 小时、3 小时、6 小时、12 小时（共 9 次，大约一天）。
- **至少一次：** 同一个事件可能会送达多次，请按 `id` 去重。我们不保证送达顺序。
- 如果连续 3 天都无法送达，该地址会被停用；你可以在面板里重新开启。面板会显示最近的投递记录和失败原因。
- 地址必须是公开的 https 地址（本机或私有网络地址会被拒绝）。每个账户最多 5 个地址。
