---
title: "连接你的 AI 工具"
description: "在 Claude、ChatGPT、Gemini、Codex、Cursor 等工具中该添加什么地址，以及如何登录。"
---

不管用哪个工具，添加的都是同一个地址：

```
https://app.allotr.xyz/mcp
```

这是一个标准的远程 MCP 服务器（Streamable HTTP + OAuth 2.1）。请**原样**使用这个地址：`https://app.allotr.xyz/mcp`（末尾不要加句点或斜杠）。第一次连接时会打开登录页面，登录后用已关联的加密钱包签名，批准这次连接。你可以在面板的**设置 → 已连接的 AI 工具**里查看已连接的工具，也可以断开它们。

<div class="note">

请先设定上限。没有上限，工具能连接，但不能付款。这两步在[快速开始](/zh/docs/agents)里都有说明。

</div>

<a id="chat"></a>

## 聊天应用

| 客户端 | 如何添加 | 登录 |
|---|---|---|
| **Claude**（网页、桌面） | Settings → Connectors → Add custom connector → 上面的地址 | – |
| **ChatGPT**（网页） | [chatgpt.com/plugins](https://chatgpt.com/plugins) → + → Add custom MCP server → 上面的地址，OAuth → Create as a plugin | – |
| **ChatGPT**（桌面） | Plugins → Add → Connect to a custom MCP (Streamable HTTP) → 上面的地址 | Authenticate |
| **Gemini**（应用） | 用上面的地址添加一个连接器 | – |
| **Perplexity** | [Plugins](https://www.perplexity.ai/computer/plugins) → Add custom → Add MCP connector → Remote → 上面的地址 | Connect |

<a id="command-line"></a>

## 命令行

<div class="tabs">
<div data-label="Claude Code">

```bash
claude mcp add --transport http allotr https://app.allotr.xyz/mcp
```

然后登录：`/mcp`

</div>
<div data-label="Codex">

```bash
codex mcp add allotr --url https://app.allotr.xyz/mcp
```

然后登录：`codex mcp login allotr`

</div>
<div data-label="Grok Build">

```bash
grok mcp add --transport http allotr https://app.allotr.xyz/mcp
```

然后登录：`/mcps` → `i`

</div>
<div data-label="GitHub Copilot CLI">

```bash
copilot mcp add --transport http allotr https://app.allotr.xyz/mcp
```

登录页面会自动打开。

</div>
<div data-label="OpenCode">

```bash
opencode mcp add allotr --url https://app.allotr.xyz/mcp
```

然后登录：`opencode mcp auth allotr`

</div>
<div data-label="Antigravity CLI">

```bash
agy mcp add --type http allotr https://app.allotr.xyz/mcp
```

然后登录：`/mcp`

</div>
<div data-label="Devin（原名 Windsurf）">

```bash
devin mcp add allotr https://app.allotr.xyz/mcp
```

然后登录：`devin mcp login allotr`

</div>
<div data-label="Hermes Agent">

```bash
hermes mcp add allotr --url https://app.allotr.xyz/mcp --auth oauth
```

然后登录：`hermes mcp login allotr`

</div>
<div data-label="OpenClaw">

```bash
openclaw mcp set allotr '{"url":"https://app.allotr.xyz/mcp","transport":"streamable-http","auth":"oauth"}'
```

然后登录：`openclaw mcp login allotr`

</div>
<div data-label="Goose">

`goose configure` → Add Extension → Remote Extension (Streamable HTTP) → 上面的地址。

登录页面会自动打开。

</div>
</div>

<a id="editors"></a>

## 编辑器和桌面应用

| 客户端 | 如何添加 | 登录 |
|---|---|---|
| **VS Code**（GitHub Copilot） | Chat: Open Customizations → MCP Servers → Add Server → HTTP → 上面的地址 | Authenticate |
| **Cursor** | `~/.cursor/mcp.json` | – |
| **Kiro** | `~/.kiro/settings/mcp.json` | – |
| **Zed** | Settings → AI → MCP Servers → Add Server → Add Remote Server → 上面的地址 | – |
| **Google Antigravity** | Plugins → Installed → MCP Servers → + → Custom → 上面的地址 | Authenticate |

使用 Cursor 或 Kiro 时，在对应的文件中写入：

```json
{ "mcpServers": { "allotr": { "url": "https://app.allotr.xyz/mcp" } } }
```

列表里没有你的工具？只要客户端支持通过 Streamable HTTP 和 OAuth 连接远程 MCP 服务器，就可以使用。

<a id="after"></a>

## 连接之后

- **试一试：** 对你的工具说 *“用 Allotr，以 0.01 USDC 的预算给我买一个笑话”*。
- **连接多个工具：** 所有工具共用同一个上限和同一个智能体钱包，不必为每个工具单独设定上限。
- **只断开某一个工具：** 在**设置 → 已连接的 AI 工具**里断开它即可，其他工具照常工作。
- **连接不上？** 请看[故障排除](/zh/docs/troubleshooting)。
