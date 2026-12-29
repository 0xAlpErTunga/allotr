---
title: "Connect your AI tool"
description: "The address to add in Claude, ChatGPT, Gemini, Codex, Cursor and other tools, and how to sign in."
---

Every tool needs the same address:

```
https://app.allotr.xyz/mcp
```

The server is a standard remote MCP server (Streamable HTTP + OAuth 2.1). Enter the address **exactly** as shown:
`https://app.allotr.xyz/mcp` (no trailing dot or slash). The first connection opens a sign-in page: sign in, then
approve the connection with a signature from a linked crypto wallet. You can see and disconnect your tools under
**Settings → Connected AI tools** in the panel.

<div class="note">

Give a limit first. Without one, your tool can connect but can't pay. The [quickstart](/docs/agents) shows both steps.

</div>

<a id="chat"></a>

## Chat apps

| Client | How to add it | Sign in |
|---|---|---|
| **Claude** (web, desktop) | Settings → Connectors → Add custom connector → the URL above | – |
| **ChatGPT** (web) | [chatgpt.com/plugins](https://chatgpt.com/plugins) → + → Add custom MCP server → the URL above, OAuth → Create as a plugin | – |
| **ChatGPT** (desktop) | Plugins → Add → Connect to a custom MCP (Streamable HTTP) → the URL above | Authenticate |
| **Gemini** (app) | Add a connector with the URL above | – |
| **Perplexity** | [Plugins](https://www.perplexity.ai/computer/plugins) → Add custom → Add MCP connector → Remote → the URL above | Connect |

## Command line

<div class="tabs">
<div data-label="Claude Code">

```bash
claude mcp add --transport http allotr https://app.allotr.xyz/mcp
```

Then sign in with `/mcp`.

</div>
<div data-label="Codex">

```bash
codex mcp add allotr --url https://app.allotr.xyz/mcp
```

Then sign in with `codex mcp login allotr`.

</div>
<div data-label="Grok Build">

```bash
grok mcp add --transport http allotr https://app.allotr.xyz/mcp
```

Then sign in with `/mcps` → `i`.

</div>
<div data-label="GitHub Copilot CLI">

```bash
copilot mcp add --transport http allotr https://app.allotr.xyz/mcp
```

The sign-in page opens automatically.

</div>
<div data-label="OpenCode">

```bash
opencode mcp add allotr --url https://app.allotr.xyz/mcp
```

Then sign in with `opencode mcp auth allotr`.

</div>
<div data-label="Antigravity CLI">

```bash
agy mcp add --type http allotr https://app.allotr.xyz/mcp
```

Then sign in with `/mcp`.

</div>
<div data-label="Devin">

```bash
devin mcp add allotr https://app.allotr.xyz/mcp
```

Then sign in with `devin mcp login allotr`.

</div>
<div data-label="Hermes Agent">

```bash
hermes mcp add allotr --url https://app.allotr.xyz/mcp --auth oauth
```

Then sign in with `hermes mcp login allotr`.

</div>
<div data-label="OpenClaw">

```bash
openclaw mcp set allotr '{"url":"https://app.allotr.xyz/mcp","transport":"streamable-http","auth":"oauth"}'
```

Then sign in with `openclaw mcp login allotr`.

</div>
<div data-label="Goose">

`goose configure` → Add Extension → Remote Extension (Streamable HTTP) → the URL above.

The sign-in page opens automatically.

</div>
</div>

<a id="editors"></a>

## Editors and desktop apps

| Client | How to add it | Sign in |
|---|---|---|
| **VS Code** (GitHub Copilot) | Chat: Open Customizations → MCP Servers → Add Server → HTTP → the URL above | Authenticate |
| **Cursor** | `~/.cursor/mcp.json` | – |
| **Kiro** | `~/.kiro/settings/mcp.json` | – |
| **Zed** | Settings → AI → MCP Servers → Add Server → Add Remote Server → the URL above | – |
| **Google Antigravity** | Plugins → Installed → MCP Servers → + → Custom → the URL above | Authenticate |

For Cursor and Kiro, put this in the file:

```json
{ "mcpServers": { "allotr": { "url": "https://app.allotr.xyz/mcp" } } }
```

Don't see your tool? Any client that supports remote MCP servers over Streamable HTTP with OAuth will work.

<a id="after"></a>

## After connecting

- **Try it:** ask your tool *“Use Allotr with a budget of 0.01 USDC to buy me a joke”*.
- **Connect more than one:** all your tools share the same limit and the same agent wallet. You don't need a separate limit for each one.
- To cut off one AI tool, disconnect it under **Settings → Connected AI tools**. The others keep working.
- **It doesn't connect?** See [Troubleshooting](/docs/troubleshooting).
