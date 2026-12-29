---
title: "错误与限制"
description: "结算服务对付款或请求的各种返回结果：该不该交付，以及何时重试。"
---

无效的付款不算 HTTP 错误：`/verify` 和 `/settle` 会返回 **200**，结果在响应体里。

- `/verify`：`isValid`，为 false 时还有 `invalidReason`。
- `/settle`：`success`，为 false 时还有 `errorReason`。

<div class="note care">

**只有 `success` 为 `true` 时才交付。** 如果请求已经处理完，但付款失败，请不要把结果交给买家。

</div>

<a id="again"></a>

## 需要重试

这笔付款可能没有问题。请重新发送同样的请求。

- **`settlement_pending`**：交易已发送，但尚未确认；交易哈希在 `transaction` 里。请在几秒后重新发送同样的 `/settle` 请求。
- **`settlement_in_progress`**：付款正在结算，或者暂时还没能发出。请在几秒后重新发送同样的请求。`/verify` 也可能返回这个结果；这时请先再查询一次，再处理请求。原因写在消息字段里（`errorMessage`，`/verify` 中为 `invalidMessage`）。
- **`unexpected_verify_error`** 或 **`unexpected_settle_error`**：我们无法确定结果，例如读不到链上数据。没有发送任何交易，同一笔付款可以稍后重试。
- **`invalid_exact_evm_facilitator_insufficient_balance`**：问题出在我们这边，付款本身没有问题。请稍后再试。

重复发送 `/settle` 请求是安全的：一笔已签名的付款只会转账一次，手续费也只收一次。

<a id="refused"></a>

## 付款被拒绝

- **`address_not_allowed`**：买家或你自己的地址在制裁名单上。请不要交付；重试也不会有别的结果。
- **`insufficient_funds`**：买家的 USDC 不够。请再次返回 402。
- **`invalid_exact_evm_payload_authorization_valid_before`**：已签名的付款过期了。请再次返回 402；如果你处理请求的时间较长，请调大 `maxTimeoutSeconds`。
- **`invalid_exact_evm_payload_authorization_value_mismatch`** 或 **`invalid_exact_evm_payload_recipient_mismatch`**：金额或地址与你要求的不一致。请不要交付，并检查你发给 `/verify` 和 `/settle` 的付款条件是否相同。
- **`invalid_exact_evm_nonce_already_used`** 或 **`duplicate_settlement`**：这笔付款已经用于之前的某个请求，并且结算过了。请不要重复交付。
- **`invalid_exact_evm_smart_wallet_unsupported`** 或 **`invalid_exact_evm_unsupported_signature`**：买家用的是智能钱包，我们暂时还不能结算这类付款。买家需要改用普通钱包付款。

<a id="http"></a>

## HTTP 错误

这些错误出在请求本身，与付款无关。

| 状态码 | `error` | 含义 | 怎么办 |
|---|---|---|---|
| 400 | — | 请求体格式错误（缺少 `x402Version`、`paymentPayload` 或 `paymentRequirements`） | 修正请求 |
| 401 | `api_key_required` | `/settle` 没带密钥，或密钥无效、已撤销 | 在面板里创建 / 检查密钥 |
| 402 | `fee_credit_insufficient` | 手续费额度不足：没有手续费授权、授权剩余额度不够，或已达到欠款上限 | 查看 `message` 字段；在面板里创建新的授权（配置，第 1 步）；如果是达到欠款上限，下一次收取手续费后就会恢复 |
| 403 | `pay_to_not_allowed` | `payTo` 不是允许的地址 | 在面板里添加该地址（配置，第 3 步） |
| 403 | `region_blocked` | 账户在[我们不提供服务的国家或地区](/zh/docs/troubleshooting#countries)使用已超过一周 | 从其他国家或地区打开面板 |
| 413 | — | 请求体超过 16 KB | — |
| 429 | `rate_limited` | 请求过于频繁；按 `Retry-After` 响应头给出的时间等待 | — |
| 500 | `internal_error` | 意外错误 | 重试；如果持续出现，请告诉我们 |
| 503 | `sanctions_unavailable` | 暂时无法读取制裁名单 | 一分钟后重试 |

<a id="limits"></a>

## 频率限制

每个 IP 每分钟 120 个请求（`/verify`、`/supported`、`/pricing`）；每个密钥每秒 10 笔、每分钟 300 笔结算（其中单个买家最多约每秒 8 笔、每分钟 240 笔）；使用无效密钥时，每个 IP 每分钟最多 30 次尝试。
请在 `/verify` 请求中也带上密钥：这样它的频率限制就与 `/settle` 相同；而且，如果有付款我们无法为你结算（地址不在允许列表中、手续费额度不足），在你开始处理之前就会被拒绝。

<a id="payment-limits"></a>

## 其他限制

| | |
|---|---|
| 每个账户的 API 密钥 | 20 |
| 每个账户的 Webhook 地址 | 5 |
| 每个账户的已验证域名 | 10 |
