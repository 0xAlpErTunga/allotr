---
title: "按用量付费：从你的加密钱包里出预算"
description: "没有订阅，也没有交易次数限制。给智能体一个支出授权，连接 Claude、ChatGPT 或 Gemini，即可为 x402 API 付费。"
order: 1
group: agents
---

有了 Allotr，AI 智能体可以为通过 [x402](https://www.x402.org/) 收费的 API 付款，**但只能在你在链上设定的限额之内**。钱一直留在你的加密钱包里：你给的是一个有上限的授权（*grant*），而不是存款。本指南介绍不需要订阅的套餐。交易次数不受限制；唯一的持续费用是智能体花费金额的 0.25%，外加每创建一个授权收取的 0.01 USDC。子智能体、同时运行的任务和支出记录请看 [Pro](/zh/docs/pro)。

> **在 Base 上公开测试中：** Base（`eip155:8453`）和 USDC。任何人都可以开户，每个授权的总预算上限为 100 USDC，测试期间 Pro 功能免费。测试版（Base Sepolia、测试 USDC）运行在 `testnet.allotr.xyz`。

| | |
|---|---|
| MCP 服务器 | `https://app.allotr.xyz/mcp` |
| 面板 | `https://app.allotr.xyz/app/` |
| 合约 | [SpendController](/zh/docs/spend-controller)（每日限额、总限额、到期时间；没有所有者，不保管资金） |

---

## 工作原理

```
你的加密钱包 ──授权（链上限额）──▶ 智能体的付款钱包 ──x402──▶ 任意付费 API
```

- **授权：** 你在 SpendController 合约里签署一个授权：谁可以花（你账户的智能体）、每天最多多少、总共最多多少、到什么时候为止。合约会强制执行这些规则，任何人都绕不过去，包括我们。
- **付款钱包：** 智能体在自己的地址里放一小笔备用的钱（默认 2 USDC，可以在面板里修改），变少时就从你的授权里充值。它用标准的 EIP-3009 转账向卖家付款，所以**适用于任何 x402 卖家**。
- **不需要 ETH：** 你和智能体都不用付 gas。充值和退款由 Allotr 的 relay 发送；你也可以自己发送。

---

## 1. 给出支出授权

打开 `https://app.allotr.xyz/app/`。

1. 用邮箱验证码或加密钱包（SIWE）**登录**。
2. **关联一个加密钱包**，里面要有 Base 上的 USDC。可以关联多个并排好顺序；授权会按这个顺序使用。
3. 给你账户的智能体**一个授权**。你可以选择每日限额、总预算和期限。需要签名两次（USDC 的 `permit` 和授权本身），relay 会把它们放在一笔交易里发出，不需要 ETH。创建授权只收一次 0.01 USDC。

这只需要做一次。所有对话和任务都使用同一个授权，直到它用完或被你撤销。授权在链上不能修改：想改限额，就给一个新的授权，再撤销旧的。面板会显示每个授权还剩多少，签一次名就能撤销。

---

## 2. 连接你的 AI 工具

这是一个标准的远程 MCP 服务器（Streamable HTTP + OAuth 2.1）。请**原样**使用这个地址：`https://app.allotr.xyz/mcp`（末尾不要加句点或斜杠）。第一次连接时会打开登录页面：登录后，用已关联的加密钱包签名批准这次连接。

登录页面通常会自动打开。如果没有打开，请按最后一列的步骤操作。

| 客户端 | 如何添加 | 登录 |
|---|---|---|
| **Claude**（网页、桌面） | Settings → Connectors → Add custom connector → 上面的地址 | – |
| **Claude Code** | `claude mcp add --transport http allotr https://app.allotr.xyz/mcp` | `/mcp` |
| **ChatGPT**（网页） | [chatgpt.com/plugins](https://chatgpt.com/plugins) → + → Add custom MCP server → 上面的地址, OAuth → Create as a plugin | – |
| **ChatGPT**（桌面） | Plugins → Add → Connect to a custom MCP (Streamable HTTP) → 上面的地址 | Authenticate |
| **Codex** | `codex mcp add allotr --url https://app.allotr.xyz/mcp` | `codex mcp login allotr` |
| **Gemini**（应用） | 用上面的地址添加一个连接器 | – |
| **Google Antigravity** | Plugins → Installed → MCP Servers → + → Custom → 上面的地址<br>CLI: `agy mcp add --type http allotr https://app.allotr.xyz/mcp` | Authenticate<br>CLI: `/mcp` |
| **Hermes Agent** | `hermes mcp add allotr --url https://app.allotr.xyz/mcp --auth oauth` | `hermes mcp login allotr` |
| **OpenClaw** | `openclaw mcp set allotr '{"url":"https://app.allotr.xyz/mcp","transport":"streamable-http","auth":"oauth"}'` | `openclaw mcp login allotr` |
| **Cursor** | `~/.cursor/mcp.json` | – |
| **Grok Build** | `grok mcp add --transport http allotr https://app.allotr.xyz/mcp` | `/mcps` → `i` |
| **VS Code**（GitHub Copilot） | Chat: Open Customizations → MCP Servers → Add Server → HTTP → 上面的地址 | Authenticate |
| **GitHub Copilot CLI** | `copilot mcp add --transport http allotr https://app.allotr.xyz/mcp` | – |
| **OpenCode** | `opencode mcp add allotr --url https://app.allotr.xyz/mcp` | `opencode mcp auth allotr` |
| **Goose** | `goose configure` → Add Extension → Remote Extension (Streamable HTTP) → 上面的地址 | – |
| **Kiro** | `~/.kiro/settings/mcp.json` | – |
| **Devin**（原名 Windsurf） | `devin mcp add allotr https://app.allotr.xyz/mcp` | `devin mcp login allotr` |
| **Zed** | Settings → AI → MCP Servers → Add Server → Add Remote Server → 上面的地址 | – |
| **Perplexity** | [Plugins](https://www.perplexity.ai/computer/plugins) → Add custom → Add MCP connector → Remote → 上面的地址 | Connect |

对于 Cursor 和 Kiro，在文件中写入：

```json
{ "mcpServers": { "allotr": { "url": "https://app.allotr.xyz/mcp" } } }
```

---

## 3. 开始使用

给你的 AI 工具一个任务和预算，例如：*“从付费来源获取今天的天气预报。预算 0.05 USDC。”* 它会用到这些工具：

| 工具 | 作用 |
|---|---|
| `start_task` | 带预算开启一个任务，返回一个任务编号，之后所有调用都要带上它 |
| `list_services` | 列出付费服务和价格：示例 API 和已验证的卖家；带上 `query` 时，还会在 Allotr 结算服务的服务目录和 [x402 Bazaar](https://docs.cdp.coinbase.com/x402/bazaar) 里查找这个网络上可以付费的其他服务（由卖家自己登记，未经验证） |
| `paid_fetch` | 调用付费 API（`url`、`GET`/`POST`、可选的请求体），需要时通过 x402 付款 |
| `check_budget` | 已花多少、还剩多少，以及各种提醒 |
| `end_task` | 关闭任务并给出报告；`refund: true` 时还会把备用的钱退还给你 |

任务预算是 MCP 服务器里的一个限额，设置它不花钱。授权是所有任务之上的硬上限：如果你给的是每天 1 USDC，那么当天你所有对话加起来也花不到 1 USDC 以上。

---

## 所有套餐都有的保护

这些都在 MCP 服务器上运行。链上的授权始终是最后一道防线。

- **大额付款需要批准：** 超过阈值的单笔付款（默认开启，为任务预算的 25%；可以在面板设置里改成 1%–100%，或关闭）不会直接付出。它会在面板的“批准”里等待，直到你用钱包签名批准，然后智能体重新发起同一个调用。没有回应就不付款。批准会过期（待批准的 1 小时后，已批准的 15 分钟后），并且只能用一次。关闭它同样需要钱包签名；关闭后，限额就是任务预算和链上的授权，暂停中的子智能体的付款仍然要等待批准。
- **你自己的黑名单：** 收了钱却不交付的卖家会被记一次警告（在链上有证据）；屡次如此会被封禁 24 小时，然后 7 天，之后永久封禁。
- **共享信誉：** 所有账户黑名单里的证据会汇总在一起。30 天内有 10 个不同账户举报同一个卖家时，在核查之前它会对所有人显示标记。
- **已验证的卖家：** 卖家可以在 Allotr 的目录里证明自己的域名和收款地址，智能体在付款前就能看到卖家是否已验证。在默认的*开放*模式下，你可以选择如何对待被暂停或被标记的卖家：提醒、需要批准（默认）或屏蔽。在*已验证*模式下，智能体只向已验证的卖家付款。两个选项都在面板设置里。
- **安全的请求：** 付费调用只会发往公开的 https 地址，并且从不跟随重定向，所以付款签名不会被转到别的网站。
- **提示注入：** 列表和错误信息里来自卖家的文字会被清理，付款限额也从不取决于模型的判断。

---

## 备用的钱与退款

- 当智能体的付款钱包低于阈值时，会被充值到**目标金额**（默认 2 USDC，最少 1；可以在面板里签名修改）。每次充值至少 1 USDC（或授权今天还能给的金额），这样使用费才能覆盖它的 gas。比备用金额更大的单笔付款也能处理，最高 10 USDC。阈值默认是 0.05 USDC，并且不能低于备用金额的 0.25%，所以钱包里总会留下足够支付使用费的钱。
- 任务结束后，备用的钱会留给下一个任务，下一个任务开始时不用充值。24 小时没有活动，或者你主动要求时（`end_task` 带 `refund: true`），剩下的钱会退回到它原来的加密钱包。主动退款每 24 小时可以申请一次（默认）；24 小时无活动后的自动退款不受限制。每次充值和退款的 gas 都由 relay 支付；这个限制和下面的退款最低费用，可以防止有人用“付一分钱、退款、再重复”的循环把它烧光。

---

## 费用

| | 按用量付费 |
|---|---|
| 使用费（relay 从你的授权向智能体的付款钱包发送充值，并支付 gas） | 智能体花费金额的 0.25%，没有最低额 |
| 给出支出授权（每个授权一次） | 0.01 USDC |
| 撤销 | 免费 |
| 退款 | 自上次退款以来已付的费用达到 0.01 USDC（相当于花了 4 USDC）时免费；不足的部分会和未付的使用费一起从退款中扣除 |
| 你自己发送的交易 | 免费（gas 由你付） |
| 交易次数 | 不限 |

使用费只按智能体实际付给服务的钱计算：花 10 USDC 收 0.025 USDC。在付款钱包里等待的钱和退回给你的钱都不收费。relay 会从链上读取离开智能体钱包的转账（退回给你的不算，不管是谁发送的），并在下次充值时从你的授权里收取其余部分的 0.25%。如果你停止使用、剩余的钱被退回，未付的部分会从退款中扣除。

费用是你签名的消息的一部分，客户端不会签署超过其上限的费用（默认情况下，使用费最多是 relay 报告的支出金额的 1%；如果用你自己的客户端，可以修改这个上限）。relay 拿不走比你签署的更多的钱。

---

## 安全

- **我们从不保管你的钱包私钥。** 服务器保存的是智能体的会话密钥，并且经过加密。它只能在你的授权范围内花钱；即使泄露，损失也被你的每日限额限制，而且签一次名就能撤销授权。
- **动钱的操作需要你的加密钱包。** 关联钱包、连接 AI 工具、批准付款和修改设置，都需要已关联钱包的签名；只靠邮箱登录是不够的。
- 更多细节：[架构与安全](/zh/docs/security) 和 [SpendController 合约](/zh/docs/spend-controller)。

---

## 常见问题

**Allotr 会保管我的钱吗？** 不会。钱在花出去之前都留在你的加密钱包里，只有智能体付款钱包里那一小笔备用的钱除外，而它也会退回给你。

**每个对话都需要单独的授权吗？** 不需要。给一次就行；所有对话和任务都使用同一个授权。

**API 必须使用 Allotr 吗？** 不用。智能体用标准的签名转账向任何 x402 卖家付款。

**我可以自己运行 MCP 服务器吗？** 可以。同样的代码可以在本地运行；源代码在 [GitHub](https://github.com/0xAlpErTunga/allotr) 上，[Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md)（英文）说明了它需要什么。
