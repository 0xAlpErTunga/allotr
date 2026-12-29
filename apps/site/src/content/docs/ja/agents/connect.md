---
title: "AI ツールをつなぐ"
description: "Claude、ChatGPT、Gemini、Codex、Cursor などに追加するアドレスと、ログインのしかた。"
---

どのツールにも同じアドレスを追加します：

```
https://app.allotr.xyz/mcp
```

サーバーは標準のリモート MCP サーバー（Streamable HTTP + OAuth 2.1）です。アドレスは**このとおりに**使ってください：`https://app.allotr.xyz/mcp`（末尾にピリオドやスラッシュを付けない）。初回の接続でログインページが開くので、ログインし、連携した暗号資産ウォレットの署名で接続を承認します。つないだツールは、パネルの**設定 → 接続済みの AIツール**で確認でき、切断もできます。

<div class="note">

先に上限を渡してください。上限がないと、つながっても支払いはできません。両方の手順は[クイックスタート](/ja/docs/agents)にあります。

</div>

<a id="chat"></a>

## チャットアプリ

| クライアント | 追加方法 | ログイン |
|---|---|---|
| **Claude**（Web、デスクトップ） | Settings → Connectors → Add custom connector → 上のアドレス | – |
| **ChatGPT**（Web） | [chatgpt.com/plugins](https://chatgpt.com/plugins) → + → Add custom MCP server → 上のアドレス, OAuth → Create as a plugin | – |
| **ChatGPT**（デスクトップ） | Plugins → Add → Connect to a custom MCP (Streamable HTTP) → 上のアドレス | Authenticate |
| **Gemini**（アプリ） | 上のアドレスでコネクタを追加 | – |
| **Perplexity** | [Plugins](https://www.perplexity.ai/computer/plugins) → Add custom → Add MCP connector → Remote → 上のアドレス | Connect |

<a id="command-line"></a>

## コマンドライン

<div class="tabs">
<div data-label="Claude Code">

```bash
claude mcp add --transport http allotr https://app.allotr.xyz/mcp
```

次にログインします： `/mcp`

</div>
<div data-label="Codex">

```bash
codex mcp add allotr --url https://app.allotr.xyz/mcp
```

次にログインします： `codex mcp login allotr`

</div>
<div data-label="Grok Build">

```bash
grok mcp add --transport http allotr https://app.allotr.xyz/mcp
```

次にログインします： `/mcps` → `i`

</div>
<div data-label="GitHub Copilot CLI">

```bash
copilot mcp add --transport http allotr https://app.allotr.xyz/mcp
```

ログインページは自動で開きます。

</div>
<div data-label="OpenCode">

```bash
opencode mcp add allotr --url https://app.allotr.xyz/mcp
```

次にログインします： `opencode mcp auth allotr`

</div>
<div data-label="Antigravity CLI">

```bash
agy mcp add --type http allotr https://app.allotr.xyz/mcp
```

次にログインします： `/mcp`

</div>
<div data-label="Devin（旧 Windsurf）">

```bash
devin mcp add allotr https://app.allotr.xyz/mcp
```

次にログインします： `devin mcp login allotr`

</div>
<div data-label="Hermes Agent">

```bash
hermes mcp add allotr --url https://app.allotr.xyz/mcp --auth oauth
```

次にログインします： `hermes mcp login allotr`

</div>
<div data-label="OpenClaw">

```bash
openclaw mcp set allotr '{"url":"https://app.allotr.xyz/mcp","transport":"streamable-http","auth":"oauth"}'
```

次にログインします： `openclaw mcp login allotr`

</div>
<div data-label="Goose">

`goose configure` → Add Extension → Remote Extension (Streamable HTTP) → 上のアドレス.

ログインページは自動で開きます。

</div>
</div>

<a id="editors"></a>

## エディターとデスクトップアプリ

| クライアント | 追加方法 | ログイン |
|---|---|---|
| **VS Code**（GitHub Copilot） | Chat: Open Customizations → MCP Servers → Add Server → HTTP → 上のアドレス | Authenticate |
| **Cursor** | `~/.cursor/mcp.json` | – |
| **Kiro** | `~/.kiro/settings/mcp.json` | – |
| **Zed** | Settings → AI → MCP Servers → Add Server → Add Remote Server → 上のアドレス | – |
| **Google Antigravity** | Plugins → Installed → MCP Servers → + → Custom → 上のアドレス | Authenticate |

Cursor と Kiro では、ファイルに次の内容を書きます。

```json
{ "mcpServers": { "allotr": { "url": "https://app.allotr.xyz/mcp" } } }
```

一覧にないツールでも、Streamable HTTP と OAuth でリモート MCP サーバーに対応していれば使えます。

<a id="after"></a>

## つないだあと

- **試す：** ツールに *「Allotr で予算 0.01 USDC を使ってジョークを 1 つ買って」* と頼んでみてください。
- **複数つなぐ：** すべてのツールが同じ上限と同じエージェントのウォレットを使います。ツールごとに上限を渡す必要はありません。
- AI ツールを 1 つだけ切り離すには、**設定 → 接続済みの AIツール**で切断します。ほかのツールはそのまま使えます。
- **つながらないとき：** [トラブルシューティング](/ja/docs/troubleshooting)を見てください。
