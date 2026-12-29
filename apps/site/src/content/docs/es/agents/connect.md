---
title: "Conecta tu herramienta de IA"
description: "La dirección que debes añadir en Claude, ChatGPT, Gemini, Codex, Cursor y otras herramientas, y cómo iniciar sesión."
---

Todas las herramientas usan la misma dirección:

```
https://app.allotr.xyz/mcp
```

Es un servidor MCP remoto estándar (Streamable HTTP + OAuth 2.1). Usa la dirección **tal cual**:
`https://app.allotr.xyz/mcp` (sin punto ni barra al final). La primera vez que te conectas se abre una página de inicio de sesión:
entra en tu cuenta y aprueba la conexión con la firma de una billetera cripto vinculada. En el panel puedes ver y
desconectar tus herramientas en **Ajustes → Herramientas de IA conectadas**.

<div class="note">

Antes de nada, da un límite: sin él, tu herramienta se conecta, pero no puede pagar. La [guía rápida](/es/docs/agents) explica los dos pasos.

</div>

<a id="chat"></a>

## Aplicaciones de chat

| Cliente | Cómo añadirlo | Iniciar sesión |
|---|---|---|
| **Claude** (web, escritorio) | Settings → Connectors → Add custom connector → la URL de arriba | – |
| **ChatGPT** (web) | [chatgpt.com/plugins](https://chatgpt.com/plugins) → + → Add custom MCP server → la URL de arriba, OAuth → Create as a plugin | – |
| **ChatGPT** (escritorio) | Plugins → Add → Connect to a custom MCP (Streamable HTTP) → la URL de arriba | Authenticate |
| **Gemini** (app) | añade un conector con la URL de arriba | – |
| **Perplexity** | [Plugins](https://www.perplexity.ai/computer/plugins) → Add custom → Add MCP connector → Remote → la URL de arriba | Connect |

<a id="command-line"></a>

## Línea de comandos

<div class="tabs">
<div data-label="Claude Code">

```bash
claude mcp add --transport http allotr https://app.allotr.xyz/mcp
```

Después inicia sesión con `/mcp`.

</div>
<div data-label="Codex">

```bash
codex mcp add allotr --url https://app.allotr.xyz/mcp
```

Después inicia sesión con `codex mcp login allotr`.

</div>
<div data-label="Grok Build">

```bash
grok mcp add --transport http allotr https://app.allotr.xyz/mcp
```

Después inicia sesión con `/mcps` → `i`.

</div>
<div data-label="GitHub Copilot CLI">

```bash
copilot mcp add --transport http allotr https://app.allotr.xyz/mcp
```

La página de inicio de sesión se abre sola.

</div>
<div data-label="OpenCode">

```bash
opencode mcp add allotr --url https://app.allotr.xyz/mcp
```

Después inicia sesión con `opencode mcp auth allotr`.

</div>
<div data-label="Antigravity CLI">

```bash
agy mcp add --type http allotr https://app.allotr.xyz/mcp
```

Después inicia sesión con `/mcp`.

</div>
<div data-label="Devin">

```bash
devin mcp add allotr https://app.allotr.xyz/mcp
```

Después inicia sesión con `devin mcp login allotr`.

</div>
<div data-label="Hermes Agent">

```bash
hermes mcp add allotr --url https://app.allotr.xyz/mcp --auth oauth
```

Después inicia sesión con `hermes mcp login allotr`.

</div>
<div data-label="OpenClaw">

```bash
openclaw mcp set allotr '{"url":"https://app.allotr.xyz/mcp","transport":"streamable-http","auth":"oauth"}'
```

Después inicia sesión con `openclaw mcp login allotr`.

</div>
<div data-label="Goose">

`goose configure` → Add Extension → Remote Extension (Streamable HTTP) → la URL de arriba.

La página de inicio de sesión se abre sola.

</div>
</div>

<a id="editors"></a>

## Editores y aplicaciones de escritorio

| Cliente | Cómo añadirlo | Iniciar sesión |
|---|---|---|
| **VS Code** (GitHub Copilot) | Chat: Open Customizations → MCP Servers → Add Server → HTTP → la URL de arriba | Authenticate |
| **Cursor** | `~/.cursor/mcp.json` | – |
| **Kiro** | `~/.kiro/settings/mcp.json` | – |
| **Zed** | Settings → AI → MCP Servers → Add Server → Add Remote Server → la URL de arriba | – |
| **Google Antigravity** | Plugins → Installed → MCP Servers → + → Custom → la URL de arriba | Authenticate |

Para Cursor y Kiro, pon esto en el archivo:

```json
{ "mcpServers": { "allotr": { "url": "https://app.allotr.xyz/mcp" } } }
```

¿No aparece tu herramienta? Sirve cualquier cliente que admita servidores MCP remotos por Streamable HTTP con OAuth.

<a id="after"></a>

## Después de conectar

- **Pruébalo:** di a tu herramienta *«Usa Allotr con un presupuesto de 0.01 USDC para comprarme un chiste»*.
- **Conecta varias:** todas tus herramientas comparten el mismo límite y la misma billetera del agente. No hace falta dar un límite nuevo para cada una.
- Para cortar el acceso a una sola herramienta de IA, desconéctala en **Ajustes → Herramientas de IA conectadas**. Las
  demás siguen funcionando.
- **¿No se conecta?** Consulta [Solución de problemas](/es/docs/troubleshooting).
