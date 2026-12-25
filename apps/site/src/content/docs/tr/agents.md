---
title: "Kullandıkça öde: kripto cüzdanından bütçe"
description: "Abonelik ve işlem sınırı yok. Agent'ına harcama izni ver, Claude, ChatGPT ya da Gemini'yi bağla ve x402 API'lerine öde."
order: 1
group: agents
---

Allotr, bir AI agent'ının [x402](https://www.x402.org/) ile ücret alan API'lere **senin zincirde koyduğun sınırlar
içinde** ödeme yapmasını sağlar. Para kripto cüzdanında kalır: mevduat değil, sınırlı bir izin (*grant*) verirsin. Bu
kılavuz aboneliksiz paketi anlatır. İşlem sınırı yoktur; süregelen tek ücret agent'larının harcadığının %0,25'i,
artı izin verdiğin her seferinde 0.01 USDC. Alt agent'lar, eşzamanlı görevler ve harcama geçmişi için
[Pro](/tr/docs/pro) kılavuzuna, bir şey çalışmazsa [Sorun giderme](/tr/docs/troubleshooting) sayfasına bak.

> **Base'de açık beta:** Base (`eip155:8453`) ve USDC. Herkes hesap açabilir, her iznin toplam bütçesi en fazla
> 100 USDC'dir ve beta süresince Pro özellikleri ücretsiz açıktır. Test sürümü (Base Sepolia, test
> USDC) `testnet.allotr.xyz` adresinde çalışır.

| | |
|---|---|
| MCP sunucusu | `https://app.allotr.xyz/mcp` |
| Panel | `https://app.allotr.xyz/app/` |
| Durum | `https://app.allotr.xyz/status` |
| Sözleşme | [SpendController](/tr/docs/spend-controller) (günlük limit, toplam limit, bitiş tarihi; sahibi yok, para tutmaz) |

---

## Nasıl çalışır

```
kripto cüzdanın ──izin (zincirde limitler)──▶ agent cüzdanı ──x402──▶ herhangi bir ücretli API
```

- **İzin:** SpendController sözleşmesinde bir izin imzalarsın: kim harcayabilir (hesabının agent'ı), günde ne kadar,
  toplamda ne kadar ve ne zamana kadar. Sözleşme uygular; biz dahil kimse aşamaz.
- **Agent cüzdanı:** agent kendi adresinde küçük bir tampon tutar (varsayılan 2 USDC, panelden değiştirebilirsin) ve
  azalınca izninden yükleme yapar. Satıcılara standart EIP-3009 transferiyle öder; yani **her x402 satıcısı çalışır**.
  Hesap başına tek bir agent cüzdanı vardır; bütün AI araçların ve sohbetlerin onu paylaşır.
- **ETH gerekmez:** ne sen ne de agent gas ücreti ödersiniz. İzni, yüklemeleri, iadeleri ve iptalleri Allotr relay'i
  gönderir.

---

## 1. Limit ver

Base'de USDC'si olan bir kripto cüzdanı gerekir. Panel tarayıcıda çalışan cüzdanlarla çalışır: bilgisayarda MetaMask,
Rabby ya da Coinbase Wallet gibi bir eklenti, telefonda cüzdan uygulamasının içindeki tarayıcı. Base Account (eklenti
gerektirmeyen akıllı cüzdan) da olur.

Allotr [bazı ülkelerde](/tr/docs/troubleshooting#countries) kullanılamaz.

`https://app.allotr.xyz/app/` adresine git.

1. **Giriş yap:** e-posta kodu, Google ya da cüzdanla. İlk girişte hesabın açılır.
2. **Cüzdanını bağla:** Base'de USDC'si olan bir cüzdan (cüzdanla giriş yaptıysan zaten bağlıdır). Birden çok bağlayıp
   sıralayabilirsin; izinleri bu sırayla kullanılır.
3. **Limit ver:** **Cüzdan** sayfasında **Limit ver**'e bas ve tutarları seç. İki imza atarsın (USDC `permit` ve izin),
   relay ikisini tek işlemle gönderir, ETH gerekmez. İzin oluşturmak bir kez 0.01 USDC.

| Alan | Varsayılan (değiştirebilirsin) | Anlamı |
|---|---|---|
| Günde en çok | 5 USDC | bir günde cüzdanından agent cüzdanına geçebilecek en fazla tutar |
| Toplamda en çok | 20 USDC | iznin ömrü boyunca en fazla tutar (beta süresince 100 USDC'ye kadar) |
| Geçerlilik | 30 gün | izin bu sürenin sonunda çalışmaz |

Bunu bir kez yaparsın. Bütün sohbetler ve görevler, izin bitene ya da sen durdurana kadar aynı izni kullanır.

- **Günlük limit cüzdanından çıkan parayı sayar**, tek tek ödemeleri değil. Agent cüzdanı 2 USDC'ye tamamlandığında o
  günün limitinden 2 USDC düşer; agent henüz 0.01 harcamış olsa bile. Kalanı agent cüzdanında bekler.
- **Gün, izni verdiğin anda başlar** ve gece yarısı değil, o andan itibaren her 24 saatte bir yenilenir.
- **Zincirdeki izin sonradan düzenlenemez.** Limiti değiştirmek için yeni bir limit ver, eskisini durdur.

---

## 2. AI aracını bağla

Sunucu standart bir uzak MCP sunucusudur (Streamable HTTP + OAuth 2.1). Adresi **tam olarak** kullan:
`https://app.allotr.xyz/mcp` (sonda nokta ya da eğik çizgi yok). İlk bağlantıda giriş sayfası açılır: giriş yap, sonra
bağlantıyı bağlı kripto cüzdanınla imzalayarak onayla. Bağladığın araçları panelde **Ayarlar → Bağlı AI araçları**'nda
görür ve oradan bağlantılarını kesebilirsin.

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

**Aynı anda üç sınır geçerlidir:**

1. **Görev bütçesi:** MCP sunucusundaki bir sınır, görev başına en fazla 5 USDC. Vermesi ücretsizdir.
2. **Onay:** büyük bir tek ödeme senin imzanı bekler ([aşağıda](#her-paketteki-korumalar)).
3. **İznin:** bütün görevlerin üstündeki kesin sınır; zincirde uygulanır. Günde 5 USDC izin verdiysen, bütün sohbetlerin
   birlikte o gün cüzdanından 5 USDC'den fazlasını alamaz.

Servislere panelin **Servisler** sayfasından kendin de bakabilir, AI aracın için hazır istemi kopyalayabilirsin. Neye
ne ödendiği **Etkinlik** sayfasında, görev görev görünür.

---

## Her paketteki korumalar

Bunların hepsi MCP sunucusunda çalışır. Her durumda son hat zincirdeki izindir.

- **Büyük ödemelerde onay:** eşiği aşan tek ödeme (varsayılan görev bütçesinin %25'i; **Ayarlar**'dan %1 ile %100
  arasında değiştirebilir ya da kapatabilirsin) yapılmaz. Sen cüzdan imzanla onaylayana kadar **Etkinlik → Onaylar**'da
  bekler. Onayladıktan sonra AI aracına söyle, aynı çağrıyı tekrarlar. Cevap yoksa ödeme yok. İstek 1 saat, verilen onay
  15 dakika geçerlidir ve her onay bir kez kullanılır. Bekleyen ödemeler için e-posta göndermeyiz: AI aracın söyler,
  panelde de uyarı görünür. Onayı kapatmak da cüzdan imzası ister; kapalıyken sınır görev bütçesi ve zincirdeki izindir.
- **Kendi kara listen:** ödemeyi alıp teslim etmeyen satıcı (zincirde kanıtlı) ceza puanı alır; puanlar tekrarlanırsa
  24 saat, sonra 7 gün, sonra süresiz yasaklanır.
- **Ortak itibar:** hesapların kara liste kanıtları birleştirilir. 30 gün içinde 10 farklı hesap aynı satıcıyı
  bildirirse, satıcı incelenene kadar herkes için işaretlenir.
- **Doğrulanmış satıcılar:** satıcılar alan adını ve ödeme adresini Allotr dizininde kanıtlayabilir; agent'ın ödemeden
  önce satıcının doğrulanmış olup olmadığını görür. Varsayılan *açık* modda askıdaki ya da bildirilmiş satıcılar için ne
  olacağını sen seçersin: uyar, onaya düşür (varsayılan) ya da engelle. *Doğrulanmış* modda agent'ların sadece
  doğrulanmış satıcılara öder. İkisi de panelde **Ayarlar**'da.
- **Güvenli istek:** ücretli çağrılar sadece herkese açık https adreslerine gider, yönlendirmeler izlenmez; böylece
  ödeme imzası başka bir siteye aktarılamaz.
- **Prompt injection:** satıcılardan gelen listeleme ve hata metinleri temizlenir; ödeme limitleri modelin kararına
  bağlı değildir.

---

## Tampon ve iade

- **Yüklemeler:** agent cüzdanı yükleme eşiğinin altına düşünce (varsayılan 0.05 USDC) hazır tutulan tutara tamamlanır
  (varsayılan 2 USDC, en az 1). İkisini de **Ayarlar**'dan imzayla değiştirebilirsin. Bir yükleme en az 1 USDC (ya da
  iznin o gün daha verebileceği kadar), en fazla 10 USDC aktarır. Tampondan büyük bir ödeme için de aynı sınırlar içinde
  yükleme yapılır.
- **Görev bitince** tampon sonraki görev için kalır; sonraki görev beklemeden başlar.
- **İadeler:** kalan para geldiği cüzdana üç yolla döner: 24 saat hiç kullanılmazsa kendiliğinden, AI aracından parayı geri
  göndermesini istersen (`end_task`, `refund: true`) ya da Cüzdan sayfasındaki **Geri çek** ile. 24 saatte bir isteyebilirsin
  ve açık görev varken yapılmaz. Kendiliğinden yapılan iadede sınır yoktur.
- **İzinlerinden gelmeyen para:** biri agent'ın adresine yanlışlıkla USDC gönderirse o para kendiliğinden iade edilmez.
  Cüzdan sayfasında ayrıca görünür, imzayla geri çekebilirsin.

---

## Agent'ı durdurmak

- Cüzdan sayfasındaki **Durdur** izni tek imzayla, ücretsiz iptal eder. O andan sonra o izinle cüzdanından para çıkamaz.
- Agent cüzdanında duran para yine harcanabilir. Onu geri almak için **Geri çek**'e bas.
- Tek bir AI aracını kesmek için **Ayarlar → Bağlı AI araçları**'ndan bağlantısını kes. Diğerleri çalışmaya devam eder.
- Durdurmak için bize bağlı değilsin: izni bir blok gezgininden
  [kendin iptal edebilirsin](/tr/docs/troubleshooting#bir-izni-biz-olmadan-durdurmak).

---

## Ücretler

| | Kullandıkça öde |
|---|---|
| Kullanım ücreti (izninden agent cüzdanına yüklemeleri relay gönderir, gas'ı o öder) | agent'ın harcadığının %0,25'i, en az ücret yok |
| Harcama izni verme (izin başına bir kez) | 0.01 USDC |
| İptaller | ücretsiz |
| İadeler | son iadeden beri ödenen ücretler 0.01 USDC'ye ulaştıysa ücretsiz (4 USDC harcama); altındaysa aradaki fark ve ödenmemiş kullanım ücreti iadeden düşülür |
| Kendi gönderdiğin işlemler | ücretsiz (gas'ı sen ödersin) |
| İşlem sayısı | sınırsız |

Kullanım ücreti sadece agent'ın servislere gerçekten ödediği paradan alınır: 10 USDC harcamak 0.025 USDC tutar.
Agent cüzdanında bekleyen ve sana iade edilen paraya ücret düşmez. Relay agent'ın cüzdanından çıkan transferleri
zincirden okur (sana geri gönderilen para, kim gönderirse göndersin, sayılmaz) ve kalanın %0,25'ini bir sonraki
yüklemede izninden alır. Durdurup kalanı iade edersen ödenmemiş kısım iadeden düşülür.

Her ücret ve alıcısı imzalanan mesajda yazar ve zincirde görünür; izninden alınan ücret iznin limitlerinden düşer (izin
oluşturmanın 0.01 USDC'si hariç). Oranın kendisi sözleşmede yazmaz: onu biz belirleriz ve değişikliği en az 30 gün önceden
duyururuz ([koşullar](/tr/terms)). Güvenlik önlemi olarak yazılımımız harcananın %1'ini aşan bir kullanım ücretini
imzalamaz.

---

## Sınırlar

| | |
|---|---|
| Bir iznin toplam bütçesi (beta) | 100 USDC |
| Bir görevin bütçesi | 5 USDC |
| Hazır tutulan tutar | 1 ile 10 USDC arası; 2 USDC'nin üstü için izinlerinin günlük limitleri toplamının en fazla %25'i |
| Aynı anda açık görev | 10 |
| Yükleme ve iadeler, toplam | saatte 30 |
| MCP sunucusuna çağrı | dakikada 600 |
| Ücretli çağrı | `GET` ya da `POST`, gövde en fazla 16 KB, 20 saniye, cevap en fazla 1 MB |
| Modele verilen metin | cevabın ilk 4.000 karakteri |

---

## Güvenlik

- **Cüzdan anahtarını asla tutmayız.** Sunucuda agent cüzdanının anahtarı şifreli durur. Bu anahtar senin cüzdanından
  sadece iznin içinde para alabilir; sızsa kayıp, sen izni durdurana kadar tampon artı günlük limitinle sınırlı kalır.
- **Para hareketi ettiren işlemler kripto cüzdanını ister.** Cüzdan bağlama, AI aracını bağlama, ödeme onayı ve ayar
  değişikliği bağlı bir cüzdanın imzasını ister; e-posta oturumu tek başına yetmez.
- Ayrıntı: [Mimari ve güvenlik](/tr/docs/security) ve [SpendController sözleşmesi](/tr/docs/spend-controller).

---

## Sık sorulanlar

**Parayı Allotr mu tutuyor?** Hayır. Harcanana kadar kripto cüzdanında kalır; tek istisna agent
cüzdanındaki küçük tampondur ve o da sana geri döner.

**Her sohbet için ayrı izin mi gerekiyor?** Hayır. Bir kez izin verirsin; bütün sohbetler, görevler ve AI araçları
aynı izni kullanır.

**Limit verirken cüzdanım neden uyarı gösteriyor?** Bir sözleşme için USDC harcama onayı imzalarsın; cüzdanlar henüz iyi
tanımadıkları sözleşmelerde uyarır. Sitenin `app.allotr.xyz`, harcama yetkisi alanın da
[SpendController adresi](/tr/docs/spend-controller) olduğuna bak. Onayladığın tutar, geçerli izinlerinin daha
kullanabileceği kadardır.

**Ödeme geri alınabilir mi?** Hayır. Ödeme zincire yazılınca kesindir. Satıcı parayı alıp teslim etmezse kara listen bunu
kaydeder; parayı geri istemek seninle satıcı arasındadır.

**API'lerin Allotr kullanması gerekiyor mu?** Hayır. Agent'lar her x402 satıcısına standart imzalı transferle öder.

**MCP sunucusunu kendim çalıştırabilir miyim?** Evet. Aynı kod yerelde de çalışıyor; kaynak kod [GitHub](https://github.com/0xAlpErTunga/allotr)'da,
neye ihtiyaç duyduğu da [Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md) belgesinde (İngilizce).
