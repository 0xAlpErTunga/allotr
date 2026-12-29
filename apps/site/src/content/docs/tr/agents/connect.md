---
title: "AI aracını bağla"
description: "Claude, ChatGPT, Gemini, Codex, Cursor ve diğer araçlara hangi adresi ekleyeceğin ve nasıl giriş yapacağın."
---

Hangi aracı kullanırsan kullan, ekleyeceğin adres aynı:

```
https://app.allotr.xyz/mcp
```

Sunucu standart bir uzak MCP sunucusudur (Streamable HTTP + OAuth 2.1). Adresi **aynen** yaz:
`https://app.allotr.xyz/mcp` (sonunda nokta ya da eğik çizgi olmasın). İlk bağlantıda giriş sayfası açılır: giriş yap, sonra
bağlantıyı hesabına bağlı kripto cüzdanınla imzalayarak onayla. Bağladığın araçları panelde **Ayarlar → Bağlı AI araçları**
bölümünde görebilir, bağlantılarını da oradan kesebilirsin.

<div class="note">

Önce bir limit ver. Limit yoksa aracın bağlanır ama ödeme yapamaz. İki adım da [hızlı başlangıç](/tr/docs/agents) sayfasında anlatılıyor.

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

Aracın listede yok mu? Allotr, uzak MCP sunucularını Streamable HTTP ve OAuth ile destekleyen her istemciyle çalışır.

<a id="after"></a>

## Bağladıktan sonra

- **Dene:** aracına *“Allotr ile 0.01 USDC bütçeyle bana bir şaka satın al”* de.
- **Birden fazla araç bağla:** bütün araçların aynı limiti ve aynı agent cüzdanını kullanır. Her biri için yeni bir limit vermen gerekmez.
- Yalnızca bir aracı devre dışı bırakmak istersen **Ayarlar → Bağlı AI araçları**'ndan o aracın bağlantısını kes. Diğerleri çalışmaya devam eder.
- **Bağlanmıyor mu?** [Sorun giderme](/tr/docs/troubleshooting) sayfasına bak.
