---
title: "Kullandıkça öde: kripto cüzdanından bütçe"
description: "Abonelik ve işlem sınırı yok. Agent'ına harcama izni ver, Claude, ChatGPT ya da Gemini'yi bağla ve x402 API'lerine öde."
order: 1
group: agents
---

Allotr, bir AI agent'ının [x402](https://www.x402.org/) ile ücret alan API'lere **senin zincirde koyduğun sınırlar
içinde** ödeme yapmasını sağlar. Para kripto cüzdanında kalır: mevduat değil, sınırlı bir izin (*grant*) verirsin. Bu
kılavuz aboneliksiz paketi anlatır. İşlem sınırı yoktur; süregelen tek ücret agent'larının harcadığının %0,25'i,
artı izin verdiğin her seferinde 0.01 USDC. Alt agent'lar,
eşzamanlı görevler ve harcama geçmişi için [Pro](/tr/docs/pro) kılavuzuna bak.

> **Base'de açık beta:** Base (`eip155:8453`) ve USDC. Herkes hesap açabilir, her iznin toplam bütçesi en fazla
> 100 USDC'dir ve beta süresince Pro özellikleri ücretsiz açıktır. Test sürümü (Base Sepolia, test
> USDC) `testnet.allotr.xyz` adresinde çalışır.

| | |
|---|---|
| MCP sunucusu | `https://app.allotr.xyz/mcp` |
| Panel | `https://app.allotr.xyz/app/` |
| Sözleşme | [SpendController](/tr/docs/spend-controller) (günlük limit, toplam limit, bitiş tarihi; sahibi yok, para tutmaz) |

---

## Nasıl çalışır

```
kripto cüzdanın ──izin (zincirde limitler)──▶ agent'ın harcama cüzdanı ──x402──▶ herhangi bir ücretli API
```

- **İzin:** SpendController sözleşmesinde bir izin imzalarsın: kim harcayabilir (hesabının agent'ı), günde ne kadar,
  toplamda ne kadar ve ne zamana kadar. Sözleşme uygular; biz dahil kimse aşamaz.
- **Harcama cüzdanı:** agent kendi adresinde küçük bir tampon tutar (varsayılan 2 USDC; panelden
  değiştirebilirsin) ve azalınca izninden yükleme yapar. Satıcılara standart EIP-3009 transferiyle öder; yani **her x402
  satıcısı çalışır**.
- **ETH gerekmez:** ne sen ne de agent gas ücreti ödersiniz. Yükleme ve iadeleri Allotr relay'i gönderir; istersen
  kendin de gönderebilirsin.

---

## 1. Harcama izni ver

`https://app.allotr.xyz/app/` adresine git.

1. **Giriş yap:** e-posta kodu ya da kripto cüzdanınla (SIWE).
2. **Kripto cüzdanını bağla:** Base'de USDC'si olan bir cüzdan. Birden çok bağlayıp sıralayabilirsin; izinler bu
   sırayla kullanılır.
3. **İzin ver:** hesabının agent'ına günlük limit, toplam bütçe ve süre; üçünü de sen seçersin. İki imza atarsın
   (USDC `permit` ve izin), relay ikisini tek işlemle gönderir, ETH gerekmez. İzin oluşturmak bir kez 0.01 USDC.

Bunu bir kez yaparsın. Bütün sohbetler ve görevler, izin bitene ya da sen iptal edene kadar aynı izni kullanır. Zincirdeki
izin sonradan düzenlenemez: limiti değiştirmek için yeni izin verip eskisini iptal edersin. Panelde her iznin kalanını
görürsün ve tek imzayla iptal edebilirsin.

---

## 2. AI aracını bağla

Sunucu standart bir uzak MCP sunucusudur (Streamable HTTP + OAuth 2.1). Adresi **tam olarak** kullan:
`https://app.allotr.xyz/mcp` (sonda nokta ya da eğik çizgi yok). İlk bağlantıda giriş sayfası açılır: giriş yap, sonra
bağlantıyı bağlı kripto cüzdanınla imzalayarak onayla.

Giriş sayfası çoğunlukla kendiliğinden açılır. Açılmazsa son sütundaki adımı kullan.

| İstemci | Nasıl eklenir | Giriş |
|---|---|---|
| **Claude** (web, masaüstü) | Ayarlar → Bağlayıcılar → Özel bağlayıcı ekle → yukarıdaki adres | – |
| **Claude Code** | `claude mcp add --transport http allotr https://app.allotr.xyz/mcp` | `/mcp` |
| **ChatGPT** (web) | [chatgpt.com/plugins](https://chatgpt.com/plugins) → + → Add custom MCP server → yukarıdaki adres, OAuth → Create as a plugin | – |
| **ChatGPT** (masaüstü) | Plugins → Add → Connect to a custom MCP (Streamable HTTP) → yukarıdaki adres | Authenticate |
| **Codex** | `codex mcp add allotr --url https://app.allotr.xyz/mcp` | `codex mcp login allotr` |
| **Gemini** (uygulama) | yukarıdaki adresle bağlayıcı ekle | – |
| **Google Antigravity** | Plugins → Installed → MCP Servers → + → Custom → yukarıdaki adres<br>CLI: `agy mcp add --type http allotr https://app.allotr.xyz/mcp` | Authenticate<br>CLI: `/mcp` |
| **Hermes Agent** | `hermes mcp add allotr --url https://app.allotr.xyz/mcp --auth oauth` | `hermes mcp login allotr` |
| **OpenClaw** | `openclaw mcp set allotr '{"url":"https://app.allotr.xyz/mcp","transport":"streamable-http","auth":"oauth"}'` | `openclaw mcp login allotr` |
| **Cursor** | `~/.cursor/mcp.json` | – |
| **Grok Build** | `grok mcp add --transport http allotr https://app.allotr.xyz/mcp` | `/mcps` → `i` |
| **VS Code** (GitHub Copilot) | Chat: Open Customizations → MCP Servers → Add Server → HTTP → yukarıdaki adres | Authenticate |
| **GitHub Copilot CLI** | `copilot mcp add --transport http allotr https://app.allotr.xyz/mcp` | – |
| **OpenCode** | `opencode mcp add allotr --url https://app.allotr.xyz/mcp` | `opencode mcp auth allotr` |
| **Goose** | `goose configure` → Add Extension → Remote Extension (Streamable HTTP) → yukarıdaki adres | – |
| **Kiro** | `~/.kiro/settings/mcp.json` | – |
| **Devin** (eski adı Windsurf) | `devin mcp add allotr https://app.allotr.xyz/mcp` | `devin mcp login allotr` |
| **Zed** | Settings → AI → MCP Servers → Add Server → Add Remote Server → yukarıdaki adres | – |
| **Perplexity** | [Plugins](https://www.perplexity.ai/computer/plugins) → Add custom → Add MCP connector → Remote → yukarıdaki adres | Connect |

Cursor ve Kiro için dosyaya şunu yaz:

```json
{ "mcpServers": { "allotr": { "url": "https://app.allotr.xyz/mcp" } } }
```

---

## 3. Kullan

AI aracına bir görev ve bütçe ver, örneğin: *"Ücretli bir kaynaktan bugünün hava durumu raporunu al. Bütçe 0.05
USDC."* Kullandığı araçlar:

| Araç | Ne yapar |
|---|---|
| `start_task` | bütçeli bir görev açar; diğer tüm çağrılarda kullanılan görev numarasını döner |
| `list_services` | ücretli servisleri ve fiyatları listeler: örnek API ve doğrulanmış satıcılar; `query` verilirse bu ağda ödenebilen diğer servisleri Allotr facilitator'ının servis kataloğunda ve [x402 Bazaar](https://docs.cdp.coinbase.com/x402/bazaar)'da da arar (satıcıların kendi listelediği, doğrulanmamış kayıtlar) |
| `paid_fetch` | ücretli bir API'yi çağırır (`url`, `GET`/`POST`, isteğe bağlı gövde); gerekirse x402 ile öder |
| `check_budget` | ne harcandığını, ne kaldığını ve uyarıları gösterir |
| `end_task` | görevi kapatır ve rapor verir; `refund: true` tamponu da sana iade eder |

Görev bütçesi MCP sunucusundaki bir sınırdır ve vermesi ücretsizdir. İzin bütün görevlerin üstündeki kesin sınırdır:
günde 1 USDC izin verdiysen, o gün bütün sohbetlerinin harcadığı toplam 1 USDC'yi geçemez.

---

## Her paketteki korumalar

Bunların hepsi MCP sunucusunda çalışır. Her durumda son hat zincirdeki izindir.

- **Büyük ödemelerde onay:** eşiği aşan tek ödeme (varsayılan açık, görev bütçesinin %25'i; panelde
  Ayarlar'dan %1 ile %100 arasında değiştirebilir ya da kapatabilirsin) yapılmaz. Panelde "Onaylar"da cüzdan imzanla onaylayana kadar
  bekler, sonra agent aynı çağrıyı tekrarlar. Cevap yoksa ödeme yok. Onayların süresi var (bekleyen 1 saat, onaylanan
  15 dakika) ve tek kullanımlıktır. Kapatmak da cüzdan imzası ister; kapalıyken sınır görev bütçesi ve zincirdeki
  izindir, duraklatılan alt agent'ın ödemeleri yine onaya düşer.
- **Kendi kara listen:** ödemeyi alıp teslim etmeyen satıcı (zincirde kanıtlı) ceza puanı alır; puanlar tekrarlanırsa
  24 saat, sonra 7 gün, sonra süresiz yasaklanır.
- **Ortak itibar:** hesapların kara liste kanıtları birleştirilir. 30 gün içinde 10 farklı hesap aynı satıcıyı
  bildirirse, satıcı incelenene kadar herkes için işaretlenir.
- **Doğrulanmış satıcılar:** satıcılar alan adını ve ödeme adresini Allotr dizininde kanıtlayabilir; agent'ın ödemeden
  önce satıcının doğrulanmış olup olmadığını görür. Varsayılan *açık* modda askıdaki ya da bildirilmiş satıcılar için ne
  olacağını sen seçersin: uyar, onaya düşür (varsayılan) ya da engelle. *Doğrulanmış* modda agent'ların sadece
  doğrulanmış satıcılara öder. İkisi de panelde Ayarlar'da.
- **Güvenli istek:** ücretli çağrılar sadece herkese açık https adreslerine gider, yönlendirmeler izlenmez; böylece
  ödeme imzası başka bir siteye aktarılamaz.
- **Prompt injection:** satıcılardan gelen listeleme ve hata metinleri temizlenir; ödeme limitleri modelin kararına
  bağlı değildir.

---

## Tampon ve iade

- Agent'ın harcama cüzdanı bir eşiğin altına düşünce **tampon hedefine** tamamlanır (varsayılan 2 USDC, en az 1; panelden
  imzayla değiştirebilirsin). Her yükleme en az 1 USDC aktarır (ya da iznin o gün verebileceği kadar); böylece
  kullanım ücreti yüklemenin gas'ını karşılar. Tampondan büyük tek bir ödeme de 10 USDC'ye kadar karşılanır. Eşik varsayılan 0.05 USDC
  ve tamponun %0,25'inin altına inemez; böylece cüzdanda kullanım ücretini karşılayacak kadar para hep kalır.
- Görev bitince tampon sonraki görev için kalır, böylece sonraki görev yükleme beklemeden başlar. 24 saat hiç
  kullanılmazsa ya da sen istersen (`end_task`, `refund: true`) kalan para geldiği kripto cüzdanına döner. İadeyi
  24 saatte bir isteyebilirsin (varsayılan); 24 saat kullanılmayınca yapılan otomatik iade sınırsızdır. Her yüklemenin
  ve iadenin gas'ını relay öder; bu sınır ve aşağıdaki iade alt sınırı "bir kuruş öde, iade iste, tekrarla" döngüsünün
  onu boşa harcamasını önler.

---

## Ücretler

| | Kullandıkça öde |
|---|---|
| Kullanım ücreti (izninden agent'ın harcama cüzdanına yüklemeleri relay gönderir, gas'ı o öder) | agent'ın harcadığının %0,25'i, en az ücret yok |
| Harcama izni verme (izin başına bir kez) | 0.01 USDC |
| İptaller | ücretsiz |
| İadeler | son iadeden beri ödenen ücretler 0.01 USDC'ye ulaştıysa ücretsiz (4 USDC harcama); altındaysa aradaki fark ve ödenmemiş kullanım ücreti iadeden düşülür |
| Kendi gönderdiğin işlemler | ücretsiz (gas'ı sen ödersin) |
| İşlem sayısı | sınırsız |

Kullanım ücreti sadece agent'ın servislere gerçekten ödediği paradan alınır: 10 USDC harcamak 0.025 USDC tutar.
Harcama cüzdanında bekleyen ve sana iade edilen paraya ücret düşmez. Relay agent'ın cüzdanından çıkan transferleri
zincirden okur (sana geri gönderilen para, kim gönderirse göndersin, sayılmaz) ve kalanın %0,25'ini bir sonraki
yüklemede izninden alır. Durdurup kalanı iade edersen ödenmemiş kısım iadeden düşülür.

Ücret imzaladığın mesajın parçasıdır ve istemci belirli bir sınırın üstündeki ücreti imzalamaz (varsayılan: kullanım
ücreti relay'in bildirdiği harcamanın en fazla %1'i; kendi istemcini çalıştırıyorsan bu sınırı değiştirebilirsin). Relay
imzaladığından fazlasını alamaz.

---

## Güvenlik

- **Cüzdan anahtarını asla tutmayız.** Sunucu agent'ın oturum anahtarını şifreli olarak tutar. Bu anahtar sadece
  iznin dahilinde harcayabilir; sızsa kayıp günlük limitinle sınırlı kalır ve izni tek imzayla iptal edebilirsin.
- **Para hareketi ettiren işlemler kripto cüzdanını ister.** Cüzdan bağlama, AI aracını bağlama, ödeme onayı ve ayar
  değişikliği bağlı bir cüzdanın imzasını ister; e-posta oturumu tek başına yetmez.
- Ayrıntı: [Mimari ve güvenlik](/tr/docs/security) ve [SpendController sözleşmesi](/tr/docs/spend-controller).

---

## Sık sorulanlar

**Parayı Allotr mu tutuyor?** Hayır. Harcanana kadar kripto cüzdanında kalır; tek istisna agent'ın harcama
cüzdanındaki küçük tampondur ve o da sana geri döner.

**Her sohbet için ayrı izin mi gerekiyor?** Hayır. Bir kez izin verirsin; bütün sohbetler ve görevler aynı izni kullanır.

**API'lerin Allotr kullanması gerekiyor mu?** Hayır. Agent'lar her x402 satıcısına standart imzalı transferle öder.

**MCP sunucusunu kendim çalıştırabilir miyim?** Evet. Aynı kod yerelde de çalışıyor; kaynak kod [GitHub](https://github.com/0xAlpErTunga/allotr)'da,
neye ihtiyaç duyduğu da [Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md) belgesinde (İngilizce).
