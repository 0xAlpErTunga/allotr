---
title: "AI 도구 연결하기"
description: "Claude, ChatGPT, Gemini, Codex, Cursor 등에 추가할 주소와 로그인 방법."
---

어떤 도구든 같은 주소를 추가하면 돼요:

```
https://app.allotr.xyz/mcp
```

서버는 표준 원격 MCP 서버(Streamable HTTP + OAuth 2.1)예요. 주소는 **그대로** 쓰세요:
`https://app.allotr.xyz/mcp` (끝에 마침표나 슬래시를 붙이지 마세요). 처음 연결하면 로그인 페이지가 열려요. 로그인한
뒤 연결한 암호화폐 지갑의 서명으로 연결을 승인하세요. 연결한 도구는 패널의 **설정 → 연결된 AI 도구**에서 확인하고 끊을 수 있어요.

<div class="note">

먼저 한도를 주세요. 한도가 없으면 연결은 되지만 결제는 할 수 없어요. 두 단계 모두 [빠른 시작](/ko/docs/agents)에 있어요.

</div>

<a id="chat"></a>

## 채팅 앱

| 클라이언트 | 추가 방법 | 로그인 |
|---|---|---|
| **Claude** (웹, 데스크톱) | Settings → Connectors → Add custom connector → 위의 주소 | – |
| **ChatGPT** (웹) | [chatgpt.com/plugins](https://chatgpt.com/plugins) → + → Add custom MCP server → 위의 주소, OAuth → Create as a plugin | – |
| **ChatGPT** (데스크톱) | Plugins → Add → Connect to a custom MCP (Streamable HTTP) → 위의 주소 | Authenticate |
| **Gemini** (앱) | 위의 주소로 커넥터 추가 | – |
| **Perplexity** | [Plugins](https://www.perplexity.ai/computer/plugins) → Add custom → Add MCP connector → Remote → 위의 주소 | Connect |

<a id="command-line"></a>

## 명령줄

<div class="tabs">
<div data-label="Claude Code">

```bash
claude mcp add --transport http allotr https://app.allotr.xyz/mcp
```

그다음 로그인하세요: `/mcp`

</div>
<div data-label="Codex">

```bash
codex mcp add allotr --url https://app.allotr.xyz/mcp
```

그다음 로그인하세요: `codex mcp login allotr`

</div>
<div data-label="Grok Build">

```bash
grok mcp add --transport http allotr https://app.allotr.xyz/mcp
```

그다음 로그인하세요: `/mcps` → `i`

</div>
<div data-label="GitHub Copilot CLI">

```bash
copilot mcp add --transport http allotr https://app.allotr.xyz/mcp
```

로그인 페이지가 저절로 열려요.

</div>
<div data-label="OpenCode">

```bash
opencode mcp add allotr --url https://app.allotr.xyz/mcp
```

그다음 로그인하세요: `opencode mcp auth allotr`

</div>
<div data-label="Antigravity CLI">

```bash
agy mcp add --type http allotr https://app.allotr.xyz/mcp
```

그다음 로그인하세요: `/mcp`

</div>
<div data-label="Devin">

```bash
devin mcp add allotr https://app.allotr.xyz/mcp
```

그다음 로그인하세요: `devin mcp login allotr`

</div>
<div data-label="Hermes Agent">

```bash
hermes mcp add allotr --url https://app.allotr.xyz/mcp --auth oauth
```

그다음 로그인하세요: `hermes mcp login allotr`

</div>
<div data-label="OpenClaw">

```bash
openclaw mcp set allotr '{"url":"https://app.allotr.xyz/mcp","transport":"streamable-http","auth":"oauth"}'
```

그다음 로그인하세요: `openclaw mcp login allotr`

</div>
<div data-label="Goose">

`goose configure` → Add Extension → Remote Extension (Streamable HTTP) → 위의 주소.

로그인 페이지가 저절로 열려요.

</div>
</div>

<a id="editors"></a>

## 에디터와 데스크톱 앱

| 클라이언트 | 추가 방법 | 로그인 |
|---|---|---|
| **VS Code** (GitHub Copilot) | Chat: Open Customizations → MCP Servers → Add Server → HTTP → 위의 주소 | Authenticate |
| **Cursor** | `~/.cursor/mcp.json` | – |
| **Kiro** | `~/.kiro/settings/mcp.json` | – |
| **Zed** | Settings → AI → MCP Servers → Add Server → Add Remote Server → 위의 주소 | – |
| **Google Antigravity** | Plugins → Installed → MCP Servers → + → Custom → 위의 주소 | Authenticate |

Cursor와 Kiro는 파일에 다음 내용을 넣으세요.

```json
{ "mcpServers": { "allotr": { "url": "https://app.allotr.xyz/mcp" } } }
```

목록에 없는 도구라도 Streamable HTTP와 OAuth로 원격 MCP 서버를 지원하면 쓸 수 있어요.

<a id="after"></a>

## 연결한 다음

- **써 보기:** 도구에 *"Allotr로 예산 0.01 USDC 안에서 농담 하나 사 줘"* 라고 말해 보세요.
- **여러 도구 연결하기:** 모든 도구가 한도와 에이전트 지갑을 함께 써요. 도구마다 한도를 새로 줄 필요가 없어요.
- AI 도구 하나만 끊고 싶다면 **설정 → 연결된 AI 도구**에서 그 도구의 연결을 끊으세요. 다른 도구는 계속 쓸 수 있어요.
- **연결이 안 되나요?** [문제 해결](/ko/docs/troubleshooting)을 보세요.
