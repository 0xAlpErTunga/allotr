---
title: "AI aracını bağla"
description: "Claude, ChatGPT, Gemini, Codex, Cursor ve diğer araçlara eklenecek adres ve giriş adımı."
---

Her araca aynı adres eklenir:

```
https://app.allotr.xyz/mcp
```

Sunucu standart bir uzak MCP sunucusudur (Streamable HTTP + OAuth 2.1). Adresi **tam olarak** kullan:
`https://app.allotr.xyz/mcp` (sonda nokta ya da eğik çizgi yok). İlk bağlantıda giriş sayfası açılır: giriş yap, sonra
bağlantıyı bağlı kripto cüzdanınla imzalayarak onayla. Bağladığın araçları panelde **Ayarlar → Bağlı AI araçları**'nda
görür ve oradan bağlantılarını kesebilirsin.

<div class="note">

Önce bir limit ver. Limit olmadan aracın bağlanır ama ödeme yapamaz. İki adımı da [hızlı başlangıç](/tr/docs/agents) gösterir.

</div>

<a id="chat"></a>

## Sohbet uygulamaları

| İstemci | Nasıl eklenir | Giriş |
|---|---|---|
| **Claude** (web, masaüstü) | Ayarlar → Bağlayıcılar → Özel bağlayıcı ekle → yukarıdaki adres | – |
| **ChatGPT** (web) | [chatgpt.com/plugins](https://chatgpt.com/plugins) → + → Add custom MCP server → yukarıdaki adres, OAuth → Create as a plugin | – |
| **ChatGPT** (masaüstü) | Plugins → Add → Connect to a custom MCP (Streamable HTTP) → yukarıdaki adres | Authenticate |
| **Gemini** (uygulama) | yukarıdaki adresle bağlayıcı ekle | – |
| **Perplexity** | [Plugins](https://www.perplexity.ai/computer/plugins) → Add custom → Add MCP connector → Remote → yukarıdaki adres | Connect |

<a id="command-line"></a>

## Komut satırı

<div class="tabs">
<div data-label="Claude Code">

```bash
claude mcp add --transport http allotr https://app.allotr.xyz/mcp
```

Sonra giriş yap: `/mcp`.

</div>
<div data-label="Codex">

```bash
codex mcp add allotr --url https://app.allotr.xyz/mcp
```

Sonra giriş yap: `codex mcp login allotr`.

</div>
<div data-label="Grok Build">

```bash
grok mcp add --transport http allotr https://app.allotr.xyz/mcp
```

Sonra giriş yap: `/mcps` → `i`.

</div>
<div data-label="GitHub Copilot CLI">

```bash
copilot mcp add --transport http allotr https://app.allotr.xyz/mcp
```

Giriş sayfası kendiliğinden açılır.

</div>
<div data-label="OpenCode">

```bash
opencode mcp add allotr --url https://app.allotr.xyz/mcp
```

Sonra giriş yap: `opencode mcp auth allotr`.

</div>
<div data-label="Antigravity CLI">

```bash
agy mcp add --type http allotr https://app.allotr.xyz/mcp
```

Sonra giriş yap: `/mcp`

</div>
<div data-label="Devin">

```bash
devin mcp add allotr https://app.allotr.xyz/mcp
```

Sonra giriş yap: `devin mcp login allotr`.

</div>
<div data-label="Hermes Agent">

```bash
hermes mcp add allotr --url https://app.allotr.xyz/mcp --auth oauth
```

Sonra giriş yap: `hermes mcp login allotr`.

</div>
<div data-label="OpenClaw">

```bash
openclaw mcp set allotr '{"url":"https://app.allotr.xyz/mcp","transport":"streamable-http","auth":"oauth"}'
```

Sonra giriş yap: `openclaw mcp login allotr`.

</div>
<div data-label="Goose">

`goose configure` → Add Extension → Remote Extension (Streamable HTTP) → yukarıdaki adres.

Giriş sayfası kendiliğinden açılır.

</div>
</div>

<a id="editors"></a>

## Editörler ve masaüstü uygulamaları

| İstemci | Nasıl eklenir | Giriş |
|---|---|---|
| **VS Code** (GitHub Copilot) | Chat: Open Customizations → MCP Servers → Add Server → HTTP → yukarıdaki adres | Authenticate |
| **Cursor** | `~/.cursor/mcp.json` | – |
| **Kiro** | `~/.kiro/settings/mcp.json` | – |
| **Zed** | Settings → AI → MCP Servers → Add Server → Add Remote Server → yukarıdaki adres | – |
| **Google Antigravity** | Plugins → Installed → MCP Servers → + → Custom → yukarıdaki adres | Authenticate |

Cursor ve Kiro için dosyaya şunu yaz:

```json
{ "mcpServers": { "allotr": { "url": "https://app.allotr.xyz/mcp" } } }
```

Aracın listede yok mu? Uzak MCP sunucularını Streamable HTTP ve OAuth ile destekleyen her istemci çalışır.

<a id="after"></a>

## Bağladıktan sonra

- **Dene:** aracına *“Allotr ile 0.01 USDC bütçeyle bana bir şaka satın al”* de.
- **Birden fazla araç bağla:** bütün araçların aynı limiti ve aynı agent cüzdanını kullanır. Her biri için yeni limit vermezsin.
- Tek bir AI aracını kesmek için **Ayarlar → Bağlı AI araçları**'ndan bağlantısını kes. Diğerleri çalışmaya devam eder.
- **Bağlanmıyor mu?** [Sorun giderme](/tr/docs/troubleshooting) sayfasına bak.
