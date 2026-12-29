---
title: "让你的 AI 工具付款"
description: "从你自己的钱包给 Claude、ChatGPT 或其他 AI 工具设定支出上限，并完成第一次付费请求。"
---

照本页做完，你的 AI 工具就能在你设定的上限内，为任何用 [x402](https://www.x402.org/) 收费的 API 付款，而你随时可以叫停。大约需要五分钟。

**你需要**一个加密钱包，里面有少量 Base 上的 USDC。MetaMask、Rabby、Coinbase Wallet 等浏览器扩展、手机钱包应用自带的浏览器，或 Base Account 都可以。不需要 ETH。

<div class="note">

Allotr 正在 Base 上公开测试。单个授权最多 100 USDC，测试期间 Pro 功能免费。[部分国家](/zh/docs/troubleshooting#countries)无法使用。

</div>

## 开始设置

<ol class="steps">
<li>

### 登录并关联钱包

打开 [app.allotr.xyz/app](https://app.allotr.xyz/app/)，用邮箱验证码、Google 或钱包登录。如果你的 USDC 放在另一个钱包里，请现在把那个钱包也关联上。

</li>
<li>

### 设定上限

在**钱包**页面点击**设定上限**。你只需签名两次，交易由我们发送，gas 也由我们支付。每设定一个上限，收取一次 0.01 USDC。

| 项目 | 默认值（可以修改） | 含义 |
|---|---|---|
| 每天最多 | 5 USDC | 一天内最多能从你的钱包转到智能体钱包的金额 |
| 总共最多 | 20 USDC | 整个授权期间最多能转出的金额（测试期间最高 100 USDC） |
| 有效期 | 30 天 | 到期后，授权自动失效 |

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

### 试买一次

把这句话粘贴到你的 AI 工具中：

```
用 Allotr，以 0.01 USDC 的预算给我买一个笑话
```

它会新建一个任务，找到我们的示例 API，付费请求一次，再把结果给你看。这笔付款会出现在面板的**动态**页面，并附有交易链接。

</li>
</ol>

<a id="what-happened"></a>

## 刚刚发生了什么

<ol class="flow">
<li data-from="你" data-to="合约"><span>你签名设定了一个上限。它由合约强制执行，谁都无法突破，包括我们。</span></li>
<li data-from="你的钱包" data-to="智能体钱包"><span>一小笔钱转到了智能体自己的地址，默认是 2 USDC。</span></li>
<li data-from="智能体钱包" data-to="卖家"><span>智能体用这笔钱为这次请求付了款。</span></li>
</ol>

<div class="note care">

**每日限额计算的是离开你钱包的钱，而不是每一笔付款。** 第一次请求之后，虽然只花了 0.01，今天的限额却用掉了约 2 USDC。剩下的钱并没有消失：它留在智能体钱包里，供后面的请求使用。

</div>

<a id="three-limits"></a>

## 三个上限同时生效

| 上限 | 由谁执行 | 如何设定 |
|---|---|---|
| 你的授权：每日限额、总限额和有效期 | 链上合约 | 在面板中签名 |
| 任务预算，最多 5 USDC | 我们的服务器 | 给 AI 工具派任务时说明 |
| 大额付款批准，超过任务预算的 25% 时需要 | 我们的服务器，你签名后才放行 | 面板中的**设置** |

如果授权是每天 5 USDC，那么你所有的对话和工具加起来，一天最多也只能从你的钱包取走这么多。详见[限额与智能体钱包](/zh/docs/agents/limits)。

<a id="stop"></a>

## 停止或取回资金

- 在钱包页面点击**停止**，签一次名就能撤销授权，不收费。撤销之后，这个授权再也不能从你的钱包转走任何钱。
- 已经转到智能体钱包里的钱仍然可能被花掉，点击**提取**就能取回；如果 24 小时没有活动，会自动退回。
- 停止授权不必依赖我们：你可以在区块浏览器上[自己撤销授权](/zh/docs/troubleshooting#不通过-allotr-停止授权)。

<a id="cost"></a>

## 费用

| | |
|---|---|
| 使用 | 智能体支出的 0.25%，即每花 10 USDC 收 0.025 USDC |
| 设定上限 | 0.01 USDC，一次性 |
| 停止上限 | 免费 |
| 网络费用（gas） | 由我们支付 |

退款及详情：[智能体费用](/zh/docs/agents/fees)。

<a id="test"></a>

## 不用真钱试一试

Base Sepolia 测试网络上也有一套同样的服务。面板是 [testnet.allotr.xyz/app](https://testnet.allotr.xyz/app/)，MCP 地址是 `https://testnet.allotr.xyz/mcp`。那里的 USDC 没有实际价值。
