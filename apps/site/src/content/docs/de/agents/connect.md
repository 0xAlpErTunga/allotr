---
title: "KI-Tool verbinden"
description: "Die Adresse für Claude, ChatGPT, Gemini, Codex, Cursor und andere Tools, und wie du dich anmeldest."
---

Jedes Tool braucht dieselbe Adresse:

```
https://app.allotr.xyz/mcp
```

Der Server ist ein standardmäßiger Remote-MCP-Server (Streamable HTTP + OAuth 2.1). Verwende die Adresse **genau so**:
`https://app.allotr.xyz/mcp` (ohne Punkt oder Schrägstrich am Ende). Bei der ersten Verbindung öffnet sich eine
Anmeldeseite: Melde dich an und bestätige die Verbindung mit einer Signatur einer verknüpften Krypto-Wallet. Im Panel
siehst du deine Tools unter **Einstellungen → Verbundene KI-Tools** und kannst sie dort trennen.

<div class="note">

Gib zuerst ein Limit. Ohne Limit verbindet sich dein Tool, kann aber nicht bezahlen. Beide Schritte zeigt der [Schnellstart](/de/docs/agents).

</div>

<a id="chat"></a>

## Chat-Apps

| Client | Hinzufügen | Anmelden |
|---|---|---|
| **Claude** (Web, Desktop) | Settings → Connectors → Add custom connector → die URL oben | – |
| **ChatGPT** (Web) | [chatgpt.com/plugins](https://chatgpt.com/plugins) → + → Add custom MCP server → die URL oben, OAuth → Create as a plugin | – |
| **ChatGPT** (Desktop) | Plugins → Add → Connect to a custom MCP (Streamable HTTP) → die URL oben | Authenticate |
| **Gemini** (App) | einen Connector mit der URL oben hinzufügen | – |
| **Perplexity** | [Plugins](https://www.perplexity.ai/computer/plugins) → Add custom → Add MCP connector → Remote → die URL oben | Connect |

<a id="command-line"></a>

## Kommandozeile

<div class="tabs">
<div data-label="Claude Code">

```bash
claude mcp add --transport http allotr https://app.allotr.xyz/mcp
```

Dann anmelden mit `/mcp`.

</div>
<div data-label="Codex">

```bash
codex mcp add allotr --url https://app.allotr.xyz/mcp
```

Dann anmelden mit `codex mcp login allotr`.

</div>
<div data-label="Grok Build">

```bash
grok mcp add --transport http allotr https://app.allotr.xyz/mcp
```

Dann anmelden mit `/mcps` → `i`.

</div>
<div data-label="GitHub Copilot CLI">

```bash
copilot mcp add --transport http allotr https://app.allotr.xyz/mcp
```

Die Anmeldeseite öffnet sich von selbst.

</div>
<div data-label="OpenCode">

```bash
opencode mcp add allotr --url https://app.allotr.xyz/mcp
```

Dann anmelden mit `opencode mcp auth allotr`.

</div>
<div data-label="Antigravity CLI">

```bash
agy mcp add --type http allotr https://app.allotr.xyz/mcp
```

Dann anmelden mit `/mcp`

</div>
<div data-label="Devin">

```bash
devin mcp add allotr https://app.allotr.xyz/mcp
```

Dann anmelden mit `devin mcp login allotr`.

</div>
<div data-label="Hermes Agent">

```bash
hermes mcp add allotr --url https://app.allotr.xyz/mcp --auth oauth
```

Dann anmelden mit `hermes mcp login allotr`.

</div>
<div data-label="OpenClaw">

```bash
openclaw mcp set allotr '{"url":"https://app.allotr.xyz/mcp","transport":"streamable-http","auth":"oauth"}'
```

Dann anmelden mit `openclaw mcp login allotr`.

</div>
<div data-label="Goose">

`goose configure` → Add Extension → Remote Extension (Streamable HTTP) → die URL oben.

Die Anmeldeseite öffnet sich von selbst.

</div>
</div>

<a id="editors"></a>

## Editoren und Desktop-Apps

| Client | Hinzufügen | Anmelden |
|---|---|---|
| **VS Code** (GitHub Copilot) | Chat: Open Customizations → MCP Servers → Add Server → HTTP → die URL oben | Authenticate |
| **Cursor** | `~/.cursor/mcp.json` | – |
| **Kiro** | `~/.kiro/settings/mcp.json` | – |
| **Zed** | Settings → AI → MCP Servers → Add Server → Add Remote Server → die URL oben | – |
| **Google Antigravity** | Plugins → Installed → MCP Servers → + → Custom → die URL oben | Authenticate |

Für Cursor und Kiro trägst du das in die Datei ein:

```json
{ "mcpServers": { "allotr": { "url": "https://app.allotr.xyz/mcp" } } }
```

Dein Tool fehlt? Jeder Client, der Remote-MCP-Server über Streamable HTTP mit OAuth unterstützt, funktioniert.

<a id="after"></a>

## Nach dem Verbinden

- **Probier es aus:** Sag deinem Tool *„Kauf mir mit Allotr und einem Budget von 0.01 USDC einen Witz“*.
- **Mehrere Tools verbinden:** Alle teilen sich dasselbe Limit und dieselbe Agenten-Wallet. Du gibst nicht für jedes ein neues Limit.
- Um nur ein einzelnes KI-Tool auszuschließen, trenne es unter **Einstellungen → Verbundene KI-Tools**. Die anderen
  funktionieren weiter.
- **Klappt es nicht?** Sieh unter [Fehlerbehebung](/de/docs/troubleshooting) nach.
