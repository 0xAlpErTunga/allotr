---
title: "让你的 AI 工具付款"
description: "从你自己的钱包给 Claude、ChatGPT 或其他 AI 工具设定支出上限，并完成第一次付费请求。"
---

完成本页后，你的 AI 工具就能在你设定、并可随时停止的上限内，向任何用 [x402](https://www.x402.org/) 收费的 API 购买。大约需要五分钟。

**你需要**一个在 Base 上有少量 USDC 的加密钱包。MetaMask、Rabby、Coinbase Wallet 等浏览器扩展、钱包手机应用内的浏览器，或 Base Account 都可以。不需要 ETH。

<div class="note">

Allotr 正在 Base 上公开测试。单个授权最多 100 USDC，测试期间 Pro 功能免费。[部分国家](/zh/docs/troubleshooting#countries)无法使用。

</div>

## 开始设置

<ol class="steps">
<li>

### 登录并关联钱包

打开 [app.allotr.xyz/app](https://app.allotr.xyz/app/)，用邮箱验证码、Google 或钱包登录。如果登录用的不是存放 USDC 的钱包，请现在关联它。

</li>
<li>

### 设定上限

在**钱包**页面点击**设定上限**。你签名两次，交易由我们发送并支付 gas。创建上限一次性收费 0.01 USDC。

| 项目 | 默认值（可以修改） | 含义 |
|---|---|---|
| 每天最多 | 5 USDC | 一天内最多能从你的钱包转到智能体钱包的金额 |
| 总共最多 | 20 USDC | 整个授权期间的最大金额（测试期间最高 100 USDC） |
| 有效期 | 30 天 | 过了这个时间，授权就不再有效 |

</li>
<li>

### 连接你的 AI 工具

Allotr 是一个远程 MCP 服务器。请把下面的地址原样添加到你的工具中：

```
https://app.allotr.xyz/mcp
```

<div class="tabs">
<div data-label="Claude">

打开 **Settings → Connectors → Add custom connector**，粘贴地址。登录页面会自动打开。

</div>
<div data-label="Claude Code">

```bash
claude mcp add --transport http allotr https://app.allotr.xyz/mcp
```

然后在 Claude Code 中输入 `/mcp` 并登录。

</div>
<div data-label="ChatGPT">

网页版：打开 [chatgpt.com/plugins](https://chatgpt.com/plugins)，点击 **+**，再点击 **Add custom MCP server**。粘贴地址，选择 OAuth，然后点击 **Create as a plugin**。

桌面应用：打开 **Plugins → Add → Connect to a custom MCP (Streamable HTTP)**，粘贴地址并点击 **Authenticate**。

</div>
<div data-label="Codex">

```bash
codex mcp add allotr --url https://app.allotr.xyz/mcp
codex mcp login allotr
```

</div>
<div data-label="Gemini">

用上面的地址添加一个连接器。登录页面会自动打开。

</div>
<div data-label="Cursor">

在 `~/.cursor/mcp.json` 中写入：

```json
{ "mcpServers": { "allotr": { "url": "https://app.allotr.xyz/mcp" } } }
```

</div>
<div data-label="VS Code">

打开 **Chat: Open Customizations → MCP Servers → Add Server → HTTP**，粘贴地址并点击 **Authenticate**。

</div>
</div>

首次使用时需要登录，并用钱包签名批准连接。其他工具见[连接你的 AI 工具](/zh/docs/agents/connect)。

</li>
<li>

### 请求一项付费内容

把这句话粘贴到你的 AI 工具中：

```
用 Allotr，以 0.01 USDC 的预算给我买一个笑话
```

它会开启一个任务，找到我们的示例 API，为一次请求付款并把答案显示给你。这笔付款会出现在面板的**动态**页面，并附有交易链接。

</li>
</ol>

<a id="what-happened"></a>

## 刚刚发生了什么

<ol class="flow">
<li data-from="你" data-to="合约"><span>你签署了一个上限。它由合约强制执行，包括我们在内谁都无法超出。</span></li>
<li data-from="你的钱包" data-to="智能体钱包"><span>一小笔钱转到了智能体自己的地址，不修改的话是 2 USDC。</span></li>
<li data-from="智能体钱包" data-to="卖家"><span>智能体从那里支付了这次请求。</span></li>
</ol>

<div class="note care">

**每日限额计算的是离开你钱包的钱，而不是每一笔付款。** 第一次请求之后，虽然只花了 0.01，今天的限额却用掉了约 2 USDC。其余的钱没有消失：它留在智能体钱包里，供下一次请求使用。

</div>

<a id="three-limits"></a>

## 三个上限同时生效

| 上限 | 由谁执行 | 如何设定 |
|---|---|---|
| 你的授权：每天、总共、到什么时候 | 合约，在链上 | 在面板中签名 |
| 任务预算，最多 5 USDC | 我们的服务器 | 在你对 AI 工具的请求中 |
| 大额付款的批准，从任务预算的 25% 起 | 我们的服务器，直到你签名 | 面板中的**设置** |

如果授权是每天 5 USDC，你所有的对话和工具加起来，一天也无法从你的钱包取走更多。详见[限额与智能体钱包](/zh/docs/agents/limits)。

<a id="stop"></a>

## 停止或取回资金

- 钱包页面上的**停止**只需签一次名就能撤销授权，免费。从那以后，不会再有钱通过这个授权离开你的钱包。
- 已经在智能体钱包里的钱仍然可能被花掉。点击**提取**把它取回。
- 停止授权不需要依赖我们：你可以在区块浏览器上[自己撤销授权](/zh/docs/troubleshooting#不通过-allotr-停止授权)。

<a id="cost"></a>

## 费用

| | |
|---|---|
| 使用 | 智能体支出的 0.25%，即每 10 USDC 收 0.025 USDC |
| 设定上限 | 0.01 USDC，一次性 |
| 停止上限 | 免费 |
| 网络费用（gas） | 由我们支付 |

退款及详情：[智能体费用](/zh/docs/agents/fees)。

<a id="test"></a>

## 不用真钱试一试

同样的服务也运行在 Base Sepolia 测试网络上。面板是 [testnet.allotr.xyz/app](https://testnet.allotr.xyz/app/)，MCP 地址是 `https://testnet.allotr.xyz/mcp`。那里的 USDC 没有价值。
