---
title: "MCP 工具"
description: "Allotr 提供给 AI 工具的七个工具：各自的作用、输入和返回内容。"
---

这些工具不需要你自己调用。你给 AI 工具一个任务和预算，由它来使用。本页写给想了解过程，或编写提示词和智能体的人。

<a id="order"></a>

## 通常的顺序

```
start_task → list_services → paid_fetch → end_task
```

有多个子智能体时，在每个子智能体第一次付款前调用 `allocate_budget`，中途使用 `check_budget` 和 `release_budget`。

## `start_task`

带预算开启一个任务，返回一个任务编号，之后所有调用都要带上它。 此时资金尚未移动。

| 输入 | 含义 |
|---|---|
| `title` | 面板中显示的简短名称，最多 120 个字符 |
| `budget_usdc` | 任务总预算，以文本形式，例如 `"0.40"`。最多 5 USDC |

## `list_services`

列出付费服务和价格：示例 API 和已验证的卖家；带上 `query` 时，还会在 Allotr 结算服务的服务目录和 [x402 Bazaar](https://docs.cdp.coinbase.com/x402/bazaar) 里查找这个网络上可以付费的其他服务（由卖家自己登记，未经验证）。

| 输入 | 含义 |
|---|---|
| `query` | 可选。搜索词，最多 100 个字符 |

## `paid_fetch`

调用付费 API（`url`、`GET`/`POST`、可选的请求体），需要时通过 x402 付款。 返回内容包括 HTTP 状态、已付金额、剩余份额以及正文的前 4,000 个字符。

| 输入 | 含义 |
|---|---|
| `task_id` | 任务编号。只有一个打开的任务时可省略 |
| `agent` | 从谁的份额付款，即 `allocate_budget` 中使用的名称 |
| `url` | 付费 API 的完整 https 地址 |
| `path` | 代替 `url`，用于我们的示例 API：`/api/joke` |
| `method` | `GET` 或 `POST`。有正文时为 `POST` |
| `body` | `POST` 的文本，最多 16,000 个字符 |

<div class="note care">

**出现“Pending”时不要重复调用。** 付款已签名但尚未确认。约 2 分钟后我们会查询链上记录，如果资金没有移动，就会退回预算。

</div>

## `check_budget`

已花多少、还剩多少，以及各种提醒。 免费，可以放心重复调用。

| 输入 | 含义 |
|---|---|
| `task_id` | 任务编号。只有一个打开的任务时可省略 |

## `allocate_budget`

给子智能体分配任务预算的一部分，金额会加到它已有的份额上。资金不会移动，只是任务内的记账，最多 50 个子智能体。

| 输入 | 含义 |
|---|---|
| `task_id` | 任务编号。只有一个打开的任务时可省略 |
| `agent` | 子智能体的名称，最多 64 个字母、数字、`.`、`_` 或 `-` |
| `amount_usdc` | 要增加的金额，以文本形式：`"0.15"` |

## `release_budget`

收回子智能体未使用的份额，以便分给其他子智能体。已花费的金额和待确认的付款仍然计入。

| 输入 | 含义 |
|---|---|
| `task_id` | 任务编号。只有一个打开的任务时可省略 |
| `agent` | 子智能体的名称，最多 64 个字母、数字、`.`、`_` 或 `-` |

## `end_task`

关闭任务并给出报告；`refund: true` 时还会把备用的钱退还给你。 关闭的任务无法重新打开。闲置 24 小时的任务会自动关闭。

| 输入 | 含义 |
|---|---|
| `task_id` | 任务编号。只有一个打开的任务时可省略 |
| `refund` | 为 `true` 时，还会把智能体钱包中的余款退给你，每 24 小时一次。默认为 `false` |

## 须知

### API 必须使用 Allotr 吗？

不用。智能体用标准的签名转账向任何 x402 卖家付款。

### 我可以自己运行 MCP 服务器吗？

可以。同样的代码可以在本地运行；源代码在 [GitHub](https://github.com/0xAlpErTunga/allotr) 上，[Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md)（英文）说明了它需要什么。
