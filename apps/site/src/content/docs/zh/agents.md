---
title: "按用量付费：从你的加密钱包里出预算"
description: "没有订阅，也没有交易次数限制。给智能体一个支出授权，连接 Claude、ChatGPT 或 Gemini，即可为 x402 API 付费。"
order: 1
group: agents
---

有了 Allotr，AI 智能体可以为通过 [x402](https://www.x402.org/) 收费的 API 付款，**但只能在你在链上设定的限额之内**。钱一直留在你的加密钱包里：你给的是一个有上限的授权（*grant*），而不是存款。本指南介绍不需要订阅的套餐。交易次数不受限制；唯一的持续费用是智能体花费金额的 0.25%，外加每创建一个授权收取的 0.01 USDC。子智能体、同时运行的任务和支出记录请看 [Pro](/zh/docs/pro)。如果遇到问题，请看[故障排查](/zh/docs/troubleshooting)。

> **在 Base 上公开测试中：** Base（`eip155:8453`）和 USDC。任何人都可以开户，每个授权的总预算上限为 100 USDC，测试期间 Pro 功能免费。测试版（Base Sepolia、测试 USDC）运行在 `testnet.allotr.xyz`。

| | |
|---|---|
| MCP 服务器 | `https://app.allotr.xyz/mcp` |
| 面板 | `https://app.allotr.xyz/app/` |
| 运行状态 | `https://app.allotr.xyz/status` |
| 合约 | [SpendController](/zh/docs/spend-controller)（每日限额、总限额、到期时间；没有所有者，不保管资金） |

---

## 工作原理

```
你的加密钱包 ──授权（链上限额）──▶ 智能体钱包 ──x402──▶ 任意付费 API
```

- **授权：** 你在 SpendController 合约里签署一个授权：谁可以花（你账户的智能体）、每天最多多少、总共最多多少、到什么时候为止。合约会强制执行这些规则，任何人都越不过去，包括我们。
- **智能体钱包：** 智能体在自己的地址里放一小笔备用的钱（默认 2 USDC，可以在面板里修改），变少时就从你的授权里充值。它用标准的 EIP-3009 转账向卖家付款，所以**适用于任何 x402 卖家**。每个账户只有一个智能体钱包，你所有的 AI 工具和对话共用它。
- **不需要 ETH：** 你和智能体都不用付 gas。授权、充值、退款和撤销都由 Allotr 的 relay 发送。

---

## 1. 设定上限

你需要一个加密钱包，里面有 Base 上的 USDC。面板支持在浏览器里运行的钱包：MetaMask、Rabby、Coinbase Wallet 这类扩展，或者手机上钱包应用自带的浏览器。Base Account（不需要扩展的智能钱包）也可以。

Allotr 在 [部分国家和地区](/zh/docs/troubleshooting#countries)不可用。

打开 `https://app.allotr.xyz/app/`。

1. 用邮箱验证码、Google 或钱包**登录**。第一次登录会自动开户。
2. **关联一个钱包**，里面要有 Base 上的 USDC（如果你是用钱包登录的，它已经关联好了）。可以关联多个并排好顺序；它们的授权会按这个顺序使用。
3. **设定上限：** 在**钱包**页面点击**设定上限**，选择金额。需要签名两次（USDC 的 `permit` 和授权本身），relay 会把两者放在一笔交易里发出，不需要 ETH。创建授权只收一次 0.01 USDC。

| 项目 | 默认值（可以修改） | 含义 |
|---|---|---|
| 每天最多 | 5 USDC | 一天内最多能从你的钱包转到智能体钱包的金额 |
| 总共最多 | 20 USDC | 整个授权期间的最大金额（测试期间最高 100 USDC） |
| 有效期 | 30 天 | 过了这个时间，授权就不再有效 |

这只需要做一次。所有对话和任务都使用同一个授权，直到它结束或被你停止。

- **每日限额计算的是离开你钱包的钱，** 而不是每一笔付款。智能体钱包充值到 2 USDC 时，当天的限额就用掉 2 USDC，哪怕智能体到目前只花了 0.01；其余的钱留在智能体钱包里等着用。
- **一天从你创建授权的那一刻算起，** 之后每 24 小时更新一次，而不是在午夜更新。
- **授权在链上不能修改。** 想改限额，就给一个新的授权，再停止旧的。

---

## 2. 连接你的 AI 工具

这是一个标准的远程 MCP 服务器（Streamable HTTP + OAuth 2.1）。请**原样**使用这个地址：`https://app.allotr.xyz/mcp`（末尾不要加句点或斜杠）。第一次连接时会打开登录页面：登录后，用已关联的加密钱包签名批准这次连接。你可以在面板的**设置 → 已连接的 AI 工具**里查看已连接的工具，也可以断开它们。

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

**三个限额同时生效：**

1. **任务预算：** MCP 服务器里的一个限额，每个任务最多 5 USDC。设置它不花钱。
2. **批准：** 大额的单笔付款会等待你的签名（[见下文](#所有套餐都有的保护)）。
3. **你的授权：** 所有任务之上的硬上限，在链上强制执行。如果你给的是每天 5 USDC，那么当天你所有的对话加起来，也不能从你的钱包里取走超过 5 USDC。

你可以自己在面板的**服务**页面上查找服务，并复制一段现成的提示词交给你的 AI 工具。付了哪些钱，会在**动态**页面上按任务列出。

---

## 所有套餐都有的保护

这些都在 MCP 服务器上运行。无论哪种情况，链上的授权都是最后一道防线。

- **大额付款需要批准：** 超过阈值的单笔付款（默认是任务预算的 25%；可以在**设置**里改成 1%–100%，或关闭）不会直接付出。它会在**动态 → 批准**里等待，直到你用钱包签名批准。然后告诉你的 AI 工具你已经批准，它会重新发起同一个调用。没有回应就不付款。请求 1 小时后过期，批准 15 分钟后过期，每次批准只能用一次。有付款在等待时我们不会发邮件：你的 AI 工具会告诉你，面板里也会显示提示。关闭批准同样需要钱包签名；关闭后，限额就是任务预算和链上的授权。
- **你自己的黑名单：** 收了钱却不交付的卖家会被记一次警告（在链上有证据）；屡次如此会被封禁 24 小时，然后 7 天，之后永久封禁。
- **共享信誉：** 所有账户黑名单里的证据会汇总在一起。30 天内有 10 个不同账户举报同一个卖家时，在核查之前它会对所有人显示标记。
- **已验证的卖家：** 卖家可以在 Allotr 的目录里证明自己的域名和收款地址，智能体在付款前就能看到卖家是否已验证。在默认的*开放*模式下，你可以选择如何对待被暂停或被标记的卖家：提醒、需要批准（默认）或屏蔽。在*已验证*模式下，智能体只向已验证的卖家付款。两个选项都在面板的**设置**里。
- **安全的请求：** 付费调用只会发往公开的 https 地址，并且从不跟随重定向，所以付款签名不会被转到别的网站。
- **提示注入：** 列表和错误信息里来自卖家的文字会被清理，付款限额也从不取决于模型的判断。

---

## 备用的钱与退款

- **充值：** 智能体钱包低于充值阈值（默认 0.05 USDC）时，会充值到你设定的预备金额（默认 2 USDC，最少 1）。两者都可以在**设置**里签名修改。每次充值至少 1 USDC（或授权今天还能给的金额），最多 10 USDC。如果一笔付款比备用的钱还多，也会在同样的限额内为它充值。
- **任务结束后，** 备用的钱会留给下一个任务，所以下一个任务不用等待就能开始。
- **退款：** 剩下的钱会以三种方式退回到它原来的钱包：24 小时没有活动后自动退回；你让 AI 工具把钱退回来时（`end_task` 带 `refund: true`）；或者你在钱包页面点击**提取**时。主动退款每 24 小时一次，有任务未结束时不能操作。自动退款不受限制。
- **不是来自你授权的钱：** 如果有人误把 USDC 转到智能体的地址，它不会自动退回。钱包页面会单独显示这笔钱，你签名后就可以提取。

---

## 停止智能体

- 钱包页面上的**停止**只需签一次名就能撤销授权，免费。从那以后，不会再有钱通过这个授权离开你的钱包。
- 已经在智能体钱包里的钱仍然可能被花掉。点击**提取**把它取回。
- 只想断开某一个 AI 工具，请在**设置 → 已连接的 AI 工具**里断开它。其他工具照常工作。
- 停止授权不需要依赖我们：你可以在区块浏览器上[自己撤销授权](/zh/docs/troubleshooting#不通过-allotr-停止授权)。

---

## 费用

| | 按用量付费 |
|---|---|
| 使用费（relay 从你的授权向智能体钱包发送充值，并支付 gas） | 智能体花费金额的 0.25%，没有最低额 |
| 给出支出授权（每个授权一次） | 0.01 USDC |
| 撤销 | 免费 |
| 退款 | 自上次退款以来已付的费用达到 0.01 USDC（相当于花了 4 USDC）时免费；不足的部分会和未付的使用费一起从退款中扣除 |
| 你自己发送的交易 | 免费（gas 由你付） |
| 交易次数 | 不限 |

使用费只按智能体实际付给服务的钱计算：花 10 USDC 收 0.025 USDC。在智能体钱包里等待的钱和退回给你的钱都不收费。relay 会从链上读取离开智能体钱包的转账（退回给你的不算，不管是谁发送的），并在下次充值时从你的授权里收取其余部分的 0.25%。如果你停止使用、剩余的钱被退回，未付的部分会从退款中扣除。

每一笔费用及其接收方都写在签名的消息里，在链上也能看到；从授权里收取的费用会计入该授权的限额（创建授权的 0.01 USDC 除外）。费率本身不在合约里：由我们设定，如有变动会至少提前 30 天公布（[条款](/zh/terms)）。作为一道安全检查，我们的软件会拒绝签署超过支出金额 1% 的使用费。

---

## 限制一览

| | |
|---|---|
| 单个授权的总预算（测试期间） | 100 USDC |
| 单个任务的预算 | 5 USDC |
| 预备金额 | 1 至 10 USDC；超过 2 USDC 时，最多为各授权每日上限之和的 25% |
| 同时进行的任务 | 10 个 |
| 充值和退款合计 | 每小时 30 次 |
| 对 MCP 服务器的调用 | 每分钟 600 次 |
| 付费调用 | `GET` 或 `POST`，请求体最大 16 KB，20 秒，响应最大 1 MB |
| 传给模型的文本 | 响应的前 4,000 个字符 |

---

## 安全

- **我们从不保管你的钱包私钥。** 服务器保存的是智能体钱包的密钥，并且经过加密。它只能在你的授权范围内从你的钱包取钱；即使泄露，损失也不超过备用的钱，加上你停止授权之前的每日限额。
- **动钱的操作需要你的加密钱包。** 关联钱包、连接 AI 工具、批准付款和修改设置，都需要已关联钱包的签名；只靠邮箱登录是不够的。
- 更多细节：[架构与安全](/zh/docs/security) 和 [SpendController 合约](/zh/docs/spend-controller)。

---

## 常见问题

**Allotr 会保管我的钱吗？** 不会。钱在花出去之前都留在你的加密钱包里，只有智能体钱包里那一小笔备用的钱除外，而它也会退回给你。

**每个对话都需要单独的授权吗？** 不需要。给一次就行；所有对话、任务和 AI 工具都使用同一个授权。

**设定上限时，为什么钱包会显示警告？** 因为你签署的是给一个合约的 USDC allowance，而钱包会对它还不熟悉的合约发出警告。请确认网站是 `app.allotr.xyz`，并且被授权方（spender）是 [SpendController 的地址](/zh/docs/spend-controller)。这个 allowance 等于你有效的授权还能使用的金额。

**付款可以撤回吗？** 不可以。付款一旦上链就是最终的。如果卖家收了钱却不交付，你的黑名单会记录下来；要求退钱是你和卖家之间的事。

**API 必须使用 Allotr 吗？** 不用。智能体用标准的签名转账向任何 x402 卖家付款。

**我可以自己运行 MCP 服务器吗？** 可以。同样的代码可以在本地运行；源代码在 [GitHub](https://github.com/0xAlpErTunga/allotr) 上，[Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md)（英文）说明了它需要什么。
