---
title: "AI aracın ödeme yapsın"
description: "Claude, ChatGPT ya da başka bir AI aracına kendi cüzdanından bir harcama limiti ver ve ilk ücretli isteği yaptır."
---

Bu sayfadaki adımları tamamlayınca AI aracın, [x402](https://www.x402.org/) ile ücret alan her API'den alışveriş yapabilir.
Harcama limitini sen koyarsın, istediğin an da durdurursun. Kurulum yaklaşık beş dakika sürer.

**Gereken:** Base ağında biraz USDC'si olan bir kripto cüzdanı. MetaMask, Rabby ya da Coinbase Wallet gibi bir tarayıcı
eklentisi, cüzdanının telefon uygulamasındaki tarayıcı ya da Base Account kullanabilirsin. ETH gerekmez.

<div class="note">

Allotr, Base'de açık beta aşamasında. Bir iznin bütçesi en fazla 100 USDC olabilir ve Pro özellikleri beta süresince
ücretsizdir. [Bazı ülkelerde](/tr/docs/troubleshooting#countries) kullanılamaz.

</div>

## Kurulum

<ol class="steps">
<li>

### Giriş yap ve cüzdanını bağla

[app.allotr.xyz/app](https://app.allotr.xyz/app/) adresini aç; e-posta kodu, Google ya da cüzdanınla giriş yap. USDC'nin bulunduğu
cüzdanla giriş yapmadıysan o cüzdanı şimdi bağla.

</li>
<li>

### Limit ver

**Cüzdan** sayfasında **Limit ver**'e bas. İki imza atarsın; işlemi biz göndeririz, gas'ını da biz öderiz. Limit
verirken bir kez 0.01 USDC ödersin.

| Alan | Başlangıç değeri | Anlamı |
|---|---|---|
| Günde en çok | 5 USDC | Bir günde cüzdanından çıkabilecek en fazla tutar |
| Toplamda en çok | 20 USDC | Bu limit süresince cüzdanından çıkabilecek en fazla tutar |
| Geçerlilik | 30 gün | Limit bu sürenin sonunda geçersiz olur |

</li>
<li>

### AI aracını bağla

Allotr uzak bir MCP sunucusudur. Aracına şu adresi, aynen yazıldığı gibi ekle:

```
https://app.allotr.xyz/mcp
```

<div class="tabs">
<div data-label="Claude">

**Ayarlar → Bağlayıcılar → Özel bağlayıcı ekle**'yi aç ve adresi yapıştır. Giriş sayfası kendiliğinden açılır.

</div>
<div data-label="Claude Code">

```bash
claude mcp add --transport http allotr https://app.allotr.xyz/mcp
```

Sonra Claude Code'da `/mcp` yaz ve giriş yap.

</div>
<div data-label="ChatGPT">

Web'de [chatgpt.com/plugins](https://chatgpt.com/plugins) adresini aç, **+** düğmesine, sonra **Add custom MCP server**'a bas.
Adresi yapıştır, OAuth'u seç ve **Create as a plugin**'e bas.

Masaüstü uygulamasında **Plugins → Add → Connect to a custom MCP (Streamable HTTP)**'yi aç, adresi yapıştır ve
**Authenticate**'e bas.

</div>
<div data-label="Codex">

```bash
codex mcp add allotr --url https://app.allotr.xyz/mcp
codex mcp login allotr
```

</div>
<div data-label="Gemini">

Yukarıdaki adresle bir bağlayıcı ekle. Giriş sayfası kendiliğinden açılır.

</div>
<div data-label="Cursor">

`~/.cursor/mcp.json` dosyasına şunu yaz:

```json
{ "mcpServers": { "allotr": { "url": "https://app.allotr.xyz/mcp" } } }
```

</div>
<div data-label="VS Code">

**Chat: Open Customizations → MCP Servers → Add Server → HTTP**'yi aç, adresi yapıştır ve **Authenticate**'e bas.

</div>
</div>

İlk seferde giriş yapar ve bağlantıyı cüzdanınla imzalayarak onaylarsın. Grok Build, OpenCode, Zed ve Perplexity gibi diğer
araçların adımları [AI aracını bağla](/tr/docs/agents/connect) sayfasında.

</li>
<li>

### Ücretli bir şey iste

Şu cümleyi AI aracına yapıştır:

```
Allotr ile 0.01 USDC bütçeyle bana bir şaka satın al
```

Aracın bir görev açar, örnek API'mizi bulur, tek bir istek için öder ve cevabı gösterir. Ödemeyi, işlem bağlantısıyla
birlikte panelin **Etkinlik** sayfasında görürsün.

</li>
</ol>

## Az önce ne oldu

<ol class="flow">
<li data-from="Sen" data-to="Sözleşme"><span>Bir limit imzaladın. Bu limiti sözleşme uygular; biz dahil kimse aşamaz.</span></li>
<li data-from="Cüzdanın" data-to="Agent cüzdanı"><span>Agent'ının kendi adresine küçük bir tutar geçti (ayarı değiştirmediysen 2 USDC).</span></li>
<li data-from="Agent cüzdanı" data-to="Satıcı"><span>Agent, isteğin ücretini bu cüzdandan ödedi.</span></li>
</ol>

<div class="note care">

**Günlük limitten tek tek ödemeler değil, cüzdanından çıkan para düşer.** İlk istekten sonra yalnızca 0.01 harcanmış olsa da
bugünkü limitinden yaklaşık 2 USDC düşer. Kalan para kaybolmaz, sonraki istekler için agent cüzdanında bekler.

</div>

## Aynı anda üç sınır geçerli

| Sınır | Kim uygular | Nerede belirlersin |
|---|---|---|
| İznin: günlük limit, toplam limit ve bitiş tarihi | Sözleşme, zincirde | Panelde, imzayla |
| Görevin bütçesi, en fazla 5 USDC | Sunucumuz | AI aracına yazdığın istekte |
| Büyük ödemelerde onay; varsayılan eşik görev bütçesinin %25'i | Sunucumuz; ödemeyi sen imzalayana kadar bekletir | Panelde, **Ayarlar** sayfasında |

Günlük limitin 5 USDC ise bütün sohbetlerin ve araçların bir günde cüzdanından toplam olarak bundan fazlasını çekemez.
Ayrıntılar: [Limitler ve agent cüzdanı](/tr/docs/agents/limits).

## Durdur ya da parayı geri al

- Cüzdan sayfasındaki **Durdur**, limiti tek imzayla, ücretsiz olarak sona erdirir. Artık o limitle cüzdanından para çıkamaz.
- **Geri çek**, agent cüzdanında kalan parayı cüzdanına geri gönderir. 24 saat hareket olmazsa para kendiliğinden döner.
- Durdurmak için bize bağımlı değilsin: bir izni [blok gezgininden de durdurabilirsin](/tr/docs/troubleshooting#bir-izni-biz-olmadan-durdurmak).

## Ne kadar tutar

| | |
|---|---|
| Kullanım | Agent'larının harcadığının %0,25'i; 10 USDC için 0.025 USDC |
| Limit vermek | 0.01 USDC, bir kez |
| Limiti durdurmak | Ücretsiz |
| Parayı geri almak | Son iadeden beri 0.01 USDC kullanım ücreti ödediysen ücretsiz; daha az ödediysen aradaki fark iadeden düşülür |
| Ağ ücreti (gas) | Biz öderiz |

Rakamlarla bir örnek: [Agent ücretleri](/tr/docs/agents/fees).

## Gerçek para olmadan dene

Servisin bir kopyası Base Sepolia test ağında çalışır. Panelin adresi [testnet.allotr.xyz/app](https://testnet.allotr.xyz/app/),
MCP sunucusunun adresi `https://testnet.allotr.xyz/mcp`. Oradaki USDC'nin gerçek bir değeri yoktur.
