---
title: "Подключите ИИ-инструмент"
description: "Какой адрес добавить в Claude, ChatGPT, Gemini, Codex, Cursor и другие инструменты и как войти."
---

Для всех инструментов адрес один:

```
https://app.allotr.xyz/mcp
```

Сервер — стандартный удалённый MCP-сервер (Streamable HTTP + OAuth 2.1). Используйте адрес **точно в таком виде**:
`https://app.allotr.xyz/mcp` (без точки и косой черты в конце). При первом подключении откроется страница входа:
войдите и одобрите подключение подписью привязанного криптокошелька. Подключённые инструменты видны в панели в разделе
**Настройки → Подключённые ИИ-инструменты**; там же их можно отключить.

<div class="note">

Сначала дайте лимит. Без него инструмент подключится, но платить не сможет. Оба шага — в [быстром старте](/ru/docs/agents).

</div>

<a id="chat"></a>

## Чат-приложения

| Клиент | Как добавить | Вход |
|---|---|---|
| **Claude** (веб, десктоп) | Settings → Connectors → Add custom connector → адрес выше | – |
| **ChatGPT** (веб) | [chatgpt.com/plugins](https://chatgpt.com/plugins) → + → Add custom MCP server → адрес выше, OAuth → Create as a plugin | – |
| **ChatGPT** (десктоп) | Plugins → Add → Connect to a custom MCP (Streamable HTTP) → адрес выше | Authenticate |
| **Gemini** (приложение) | добавьте коннектор с адресом выше | – |
| **Perplexity** | [Plugins](https://www.perplexity.ai/computer/plugins) → Add custom → Add MCP connector → Remote → адрес выше | Connect |

<a id="command-line"></a>

## Командная строка

<div class="tabs">
<div data-label="Claude Code">

```bash
claude mcp add --transport http allotr https://app.allotr.xyz/mcp
```

Затем войдите командой `/mcp`.

</div>
<div data-label="Codex">

```bash
codex mcp add allotr --url https://app.allotr.xyz/mcp
```

Затем войдите командой `codex mcp login allotr`.

</div>
<div data-label="Grok Build">

```bash
grok mcp add --transport http allotr https://app.allotr.xyz/mcp
```

Затем войдите командой `/mcps` → `i`.

</div>
<div data-label="GitHub Copilot CLI">

```bash
copilot mcp add --transport http allotr https://app.allotr.xyz/mcp
```

Страница входа откроется сама.

</div>
<div data-label="OpenCode">

```bash
opencode mcp add allotr --url https://app.allotr.xyz/mcp
```

Затем войдите командой `opencode mcp auth allotr`.

</div>
<div data-label="Antigravity CLI">

```bash
agy mcp add --type http allotr https://app.allotr.xyz/mcp
```

Затем войдите командой `/mcp`

</div>
<div data-label="Devin">

```bash
devin mcp add allotr https://app.allotr.xyz/mcp
```

Затем войдите командой `devin mcp login allotr`.

</div>
<div data-label="Hermes Agent">

```bash
hermes mcp add allotr --url https://app.allotr.xyz/mcp --auth oauth
```

Затем войдите командой `hermes mcp login allotr`.

</div>
<div data-label="OpenClaw">

```bash
openclaw mcp set allotr '{"url":"https://app.allotr.xyz/mcp","transport":"streamable-http","auth":"oauth"}'
```

Затем войдите командой `openclaw mcp login allotr`.

</div>
<div data-label="Goose">

`goose configure` → Add Extension → Remote Extension (Streamable HTTP) → адрес выше.

Страница входа откроется сама.

</div>
</div>

<a id="editors"></a>

## Редакторы и настольные приложения

| Клиент | Как добавить | Вход |
|---|---|---|
| **VS Code** (GitHub Copilot) | Chat: Open Customizations → MCP Servers → Add Server → HTTP → адрес выше | Authenticate |
| **Cursor** | `~/.cursor/mcp.json` | – |
| **Kiro** | `~/.kiro/settings/mcp.json` | – |
| **Zed** | Settings → AI → MCP Servers → Add Server → Add Remote Server → адрес выше | – |
| **Google Antigravity** | Plugins → Installed → MCP Servers → + → Custom → адрес выше | Authenticate |

Для Cursor и Kiro добавьте в файл:

```json
{ "mcpServers": { "allotr": { "url": "https://app.allotr.xyz/mcp" } } }
```

Вашего инструмента нет в списке? Подойдёт любой клиент, который поддерживает удалённые MCP-серверы по Streamable HTTP с OAuth.

<a id="after"></a>

## После подключения

- **Попробуйте:** скажите инструменту *«Купи мне шутку через Allotr с бюджетом 0.01 USDC»*.
- **Подключите несколько:** все инструменты используют один лимит и один кошелёк агента. Новый лимит для каждого не нужен.
- Чтобы отрезать один ИИ-инструмент, отключите его в разделе **Настройки → Подключённые ИИ-инструменты**. Остальные
  продолжат работать.
- **Не подключается?** Загляните в раздел [«Решение проблем»](/ru/docs/troubleshooting).
