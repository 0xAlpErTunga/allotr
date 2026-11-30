---
title: "Agent'lar için: cüzdanından bütçe"
description: "Bir AI agent'ına harcama limiti ver, Claude, ChatGPT ya da Gemini'yi Allotr MCP sunucusuna bağla ve x402 API'lerine öde."
order: 1
---

Allotr, bir AI agent'ının [x402](https://www.x402.org/) ile ücret alan API'lere **senin zincirde koyduğun sınırlar
içinde** ödeme yapmasını sağlar. Para cüzdanında kalır: mevduat değil, sınırlı bir izin (*grant*) verirsin. AI aracın
(Claude, ChatGPT, Gemini…) orkestratör olur: görevi başlatır, bütçeyi alt agent'lara böler ve Allotr MCP sunucusu
üzerinden öder.

> **Şu an sadece test ağı:** Base Sepolia (`eip155:84532`) ve Circle test USDC. Ana ağ, bağımsız güvenlik
> denetiminden sonra. Test USDC, Circle'ın musluğundan ücretsiz alınır.

| | |
|---|---|
| MCP sunucusu | `https://app.allotr.xyz/mcp` |
| Panel | `https://app.allotr.xyz/app/` |
| Kontrat | SpendController (günlük limit, toplam limit, bitiş tarihi; sahibi yok, para tutmaz) |

İçindekiler: [Nasıl çalışır](#nasıl-çalışır) · [1. Bütçe ver](#1-bütçe-ver) ·
[2. AI aracını bağla](#2-ai-aracını-bağla) · [3. Kullan](#3-kullan) · [Korumalar](#korumalar) ·
[Tampon ve iade](#tampon-ve-iade) · [Ücretler](#ücretler) · [Güvenlik](#güvenlik) · [Sık sorulanlar](#sık-sorulanlar)

---

## Nasıl çalışır

```
cüzdanın ──izin (zincirde limitler)──▶ orkestratör (AI aracın, Allotr MCP ile)
                                        ├─ pay ─▶ alt agent A ──x402──▶ herhangi bir ücretli API
                                        ├─ pay ─▶ alt agent B ──x402──▶ herhangi bir ücretli API
                                        └─ pay ─▶ alt agent C ──x402──▶ herhangi bir ücretli API
```

- **İzin:** SpendController kontratında bir izin imzalarsın: kim harcayabilir (hesabının orkestratörü), günde ne kadar,
  toplamda ne kadar, ne zamana kadar. Kontrat uygular; biz dahil kimse aşamaz.
- **Harcama cüzdanı:** orkestratör kendi adresinde küçük bir tampon (varsayılan 0.20 USDC, panelden değiştirilebilir) tutar, azalınca izninden
  doldurur. Satıcılara ödemeler standart EIP-3009 transferidir; yani **her x402 satıcısı çalışır**.
- **Gas ücreti ödemeden:** ne senin ne de agent'ın ETH tutmasına gerek var. Doldurma ve iadeleri Allotr relay'i gönderir; istersen
  kendin de gönderebilirsin.
- **Paylar:** bir görevin içinde orkestratör her alt agent'a pay ayırır. Payları MCP sunucusu uygular; zincirdeki izin
  her şeyin üstündeki kesin sınırdır.

---

## 1. Bütçe ver

`https://app.allotr.xyz/app/` adresine git.

1. **Giriş yap:** e-posta kodu, Google ya da cüzdanla (SIWE).
2. **Cüzdan bağla:** test USDC'si olan bir cüzdan. Birden çok bağlayıp sıralayabilirsin; izinler bu sırayla kullanılır.
3. **İzin ver:** hesabının orkestratörüne günlük limit, toplam bütçe ve süre; üçünü de sen seçersin. İki imza atarsın (USDC `permit` ve izin);
   ETH gerekmez, işlemi relay gönderir. İzin oluşturmak 0.01 USDC.

Panelde her iznin kalanını görürsün ve tek imzayla iptal edebilirsin.

---

## 2. AI aracını bağla

Sunucu standart bir uzak MCP sunucusudur (Streamable HTTP + OAuth 2.1). Adresi **tam olarak** kullan:
`https://app.allotr.xyz/mcp` (sonda nokta ya da eğik çizgi yok). İlk bağlantıda giriş sayfası açılır: giriş yap,
sonra bağlantıyı bağlı cüzdanınla imzalayarak onayla.

| İstemci | Nasıl eklenir | Durum |
|---|---|---|
| **claude.ai** (web, masaüstü) | Ayarlar → Bağlayıcılar → Özel bağlayıcı ekle → yukarıdaki adres | gerçek ödemeyle denendi |
| **Claude Code** | `claude mcp add --transport http allotr https://app.allotr.xyz/mcp`, sonra `/mcp` menüsünden giriş | gerçek ödemeyle denendi |
| **ChatGPT masaüstü / Codex** | Plugins → Add → Connect to a custom MCP (Streamable HTTP) → yukarıdaki adres | gerçek ödemeyle denendi |
| **Gemini uygulaması** | yukarıdaki adresle bağlayıcı ekle | gerçek ödemeyle denendi |
| **Gemini CLI** | `~/.gemini/settings.json` → `mcpServers.allotr.httpUrl` = yukarıdaki adres | giriş çalışıyor; ödeme henüz denenmedi |

---

## 3. Kullan

AI aracına bir görev ve bütçe ver, örneğin: *"Bu üç şirketi ücretli veri kaynaklarıyla araştır. Bütçe 0.10 USDC, en
fazla üç alt agent kullan."* Kullandığı araçlar:

| Araç | Ne yapar |
|---|---|
| `start_task` | bütçeli bir görev açar; diğer tüm çağrılarda kullanılan görev numarasını döner |
| `list_services` | ücretli servisleri ve fiyatları listeler (örnek API ve doğrulanmış satıcılar; `query` ile arama) |
| `allocate_budget` | bir alt agent'a görev bütçesinden pay verir |
| `paid_fetch` | alt agent adına ücretli API çağırır (`url`, `GET`/`POST`, isteğe bağlı gövde); gerekirse x402 ile öder |
| `check_budget` | alt agent başına harcama, kalan paylar, uyarılar |
| `release_budget` | bir alt agent'ın kullanmadığı payı geri alır |
| `end_task` | görevi kapatır ve rapor verir; `refund: true` tamponu da sana iade eder |

Aynı hesapta birden çok oturum aynı anda görev çalıştırabilir; her biri kendi görev numarasını kullanır.

---

## Korumalar

Bunların hepsi MCP sunucusunda çalışır. Her durumda son hat zincirdeki izindir.

- **Büyük ödemelerde onay:** eşiği aşan tek ödeme (varsayılan görev bütçesinin %25'i; panelde Agent ayarları'ndan
  %1 ile %100 arasında değiştirebilirsin) yapılmaz; panelde "Onaylar ve
  uyarılar"da cüzdan imzanla onaylayana kadar bekler. Sonra agent aynı çağrıyı tekrarlar. Cevap yoksa ödeme yok.
  Onayların süresi var (bekleyen 1 saat, onaylanan 15 dakika) ve tek kullanımlıktır.
- **Pay onayı (isteğe bağlı, varsayılan kapalı):** bir alt agent'ı payının belirlediğin yüzdesinin üstüne çıkaracak her
  ödemeyi beklet. Tek agent
  çalıştırıyorsan önerilir.
- **Olağandışı davranış:** bir alt agent payının %50/%80/%100'ünü harcayınca ya da aynı içeriği tekrar tekrar alınca
  bilgi satırı; payı aşma denemeleri, tahsil edilmeyen ödemeler tekrarlanınca ya da kara listede puanı olan satıcıya
  ödemede alt agent **duraklatılır**.
- **Satıcılar:** *açık* modda (varsayılan) agent'ın limitler ve kara listeyle her x402 satıcısına ödeyebilir.
  *Doğrulanmış* modda sadece alan adını ve ödeme adresini Allotr dizininde kanıtlamış satıcılara öder. Askıdaki ya da
  bildirilmiş satıcılar için sen seçersin: uyar, onaya düşür (varsayılan) ya da engelle. İkisini de panelde Agent
  ayarları'ndan değiştirirsin.
- **Kara liste ve ortak itibar:** ödemeyi alıp teslim etmeyen satıcı (zincirde kanıtlı) ceza puanı alır; puanlar
  tekrarlanırsa 24 saat, sonra 7 gün, sonra süresiz yasaklanır. 30 gün içinde 5 farklı hesap aynı satıcıyı bildirirse,
  incelenene kadar herkes için işaretlenir.
- **Güvenli istek:** ücretli çağrılar sadece herkese açık https adreslerine gider; yönlendirmeler izlenmez, böylece ödeme
  imzası başka bir siteye gönderilemez.

---

## Tampon ve iade

- Orkestratörün harcama cüzdanı bir eşiğin altına düşünce **tampon hedefine** tamamlanır (varsayılan 0.20 USDC; panelden
  imzayla değiştirebilirsin). Daha büyük tek ödemeler de 10 USDC'ye kadar karşılanır.
- Görev bitince tampon sonraki görev için kalır (doldurmasız başlar). 24 saat hiç kullanılmazsa ya da sen istersen
  (`end_task`, `refund: true`) kalan para geldiği cüzdana döner.

---

## Ücretler

| | |
|---|---|
| İzninden agent'ın harcama cüzdanına para aktarma (doldurma; işlemi ve gas'ı Allotr relay'i üstlenir) | aktarılan tutarın %0.25'i, en az ücret yok |
| Harcama izni verme (panelde kripto cüzdanından agent'ına izin verdiğinde, izin başına bir kez; zincirde alt izin açarsan o da aynı). Görev bütçesi vermek ve alt agent'lara pay ayırmak ücretsizdir | 0.01 USDC |
| İadeler ve iptaller | ücretsiz |
| Kendi gönderdiğin işlemler | ücretsiz (gas'ı sen ödersin) |

Doldurma ücretine örnek: 0.15 USDC aktarılırken 0.000375 USDC, 10 USDC aktarılırken 0.025 USDC. Ücret, izninden
aktarılan tutarla birlikte düşer. Cüzdan her seferinde hedefe tamamlandığı için aktarılan tutar genellikle son
doldurmadan bu yana agent'ların harcadığı tutardır; yani pratikte harcananın %0.25'ini ödersin.

Ücret imzaladığın mesajın parçasıdır ve istemci belirli bir sınırın üstündeki ücreti imzalamaz (varsayılan: en az kısım
en fazla 0.01 USDC, yüzde en fazla %1; kendi istemcini çalıştırıyorsan bu sınırı değiştirebilirsin).
Relay imzaladığından fazlasını alamaz.

---

## Güvenlik

- **Cüzdan anahtarını asla tutmayız.** Sunucu orkestratörün oturum anahtarını (şifreli) tutar. Bu anahtar sadece
  iznin dahilinde harcayabilir; sızsa kayıp günlük limitinle sınırlı kalır ve izni tek imzayla iptal edebilirsin.
- **Para hareketi ettiren işlemler cüzdanını ister.** Cüzdan bağlama, AI aracını bağlama, ödeme onayı ve ayar
  değişikliği bağlı bir cüzdanın imzasını ister; e-posta oturumu tek başına yetmez.
- **Limitlere model karar vermez.** Bütçeyi nasıl böleceğini model seçer; limitleri, model ne derse desin MCP sunucusu
  ve kontrat uygular.

---

## Sık sorulanlar

**Parayı Allotr mu tutuyor?** Hayır. Harcanana kadar cüzdanında kalır; tek istisna orkestratörün harcama cüzdanındaki
küçük tampondur ve o da sana iade edilir.

**API'lerin Allotr kullanması gerekiyor mu?** Hayır. Agent'lar her x402 satıcısına standart imzalı transferle öder.

**MCP sunucusunu kendim çalıştırabilir miyim?** Evet, aynı kod yerelde çalışır. Kurulumla uğraşmaman için varsayılan
barındırılan sunucudur.

**Ana ağ ne zaman?** Bağımsız güvenlik denetiminden sonra. Şimdilik test ağında (test USDC, gerçek para yok).
