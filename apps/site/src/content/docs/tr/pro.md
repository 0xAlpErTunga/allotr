---
title: "Pro: orkestrasyon, geçmiş ve itibar"
description: "Ayda 9 USDC. AI aracın kendi payı olan alt agent'ları yönetir; ayrıca harcama geçmişi, olağandışı davranış uyarıları, ortak itibar ağı ve daha düşük kullanım ücreti."
order: 2
group: agents
---

Pro, birden çok agent'ı birlikte çalıştırmak içindir. AI aracın bir **orkestratör** olur: görevi başlatır, bütçeyi alt
agent'lara böler ve her birinin ne harcadığını takip eder. [Kullandıkça öde](/tr/docs/agents) kılavuzundaki her şey
geçerlidir; Pro aşağıdaki özellikleri ekler.

> **Test ağı:** Allotr test ağındayken Pro'nun bütün özellikleri herkese ücretsiz açık. Abonelik ve %0.10 kullanım
> ücreti ana ağa geçince geçerli olacak.

| | Kullandıkça öde | Pro |
|---|---|---|
| Fiyat | yok | ayda 9 USDC |
| Kullanım ücreti | harcananın %0.25'i | harcananın %0.10'u |
| Harcama izni verme | bir kez 0.01 USDC | bir kez 0.01 USDC |
| İşlem sayısı | sınırsız | sınırsız |
| Orkestratör: kendi payı olan alt agent'lar | – | ✓ |
| Aynı anda birden çok görev | – | ✓ |
| Olağandışı davranış uyarıları ve duraklatma | – | ✓ |
| Panelde harcama geçmişi | – | ✓ |
| Ortak itibar ağı ve doğrulanmış satıcı modu | – | ✓ |

---

## Pro nasıl ödenir

Kart olmadan, kripto cüzdanından ödenir. Agent'larının kullandığı SpendController kontratında Allotr'a ayda 9 USDC'lik
bir harcama izni verirsin, ücret 30 günde bir çekilir. Panelin Plan sayfasından istediğin zaman iptal edebilirsin: Pro
ödenmiş dönemin sonuna kadar sürer ve başka ödeme çekilmez. Bir ödeme alınamazsa (izin iptal edilmiş ya da cüzdanda
yeterli para yok) Pro 3 gün daha açık kalır, her gün yeniden denenir, sonra kapanır. Agent'ların Kullandıkça öde
paketiyle çalışmaya devam eder; izinlerin, limitlerin ve iadeler değişmez.

---

## Orkestratör

```
kripto cüzdanın ──izin (zincirde limitler)──▶ orkestratör (AI aracın, Allotr MCP ile)
                                               ├─ pay ─▶ alt agent A ──x402──▶ herhangi bir ücretli API
                                               ├─ pay ─▶ alt agent B ──x402──▶ herhangi bir ücretli API
                                               └─ pay ─▶ alt agent C ──x402──▶ herhangi bir ücretli API
```

AI aracına bir görev, bütçe ve kaç alt agent kullanacağını ver, örneğin: *"Bu üç şirketi ücretli veri kaynaklarıyla
araştır. Bütçe 0.10 USDC, en fazla üç alt agent kullan."* Temel araçlara ek olarak şunları kullanır:

| Araç | Ne yapar |
|---|---|
| `allocate_budget` | bir alt agent'a görev bütçesinden pay verir |
| `agent` ile `paid_fetch` | isimli bir alt agent adına, o alt agent'ın payından öder |
| `release_budget` | bir alt agent'ın kullanmadığı payı geri alır, başka birine verilebilsin |
| `check_budget` | alt agent başına harcama: ödeme sayısı, farklı satıcılar, en çok alınan içerik, kalan |

- **Paylar ücretsizdir.** Zincirdeki izinler değil, MCP sunucusundaki sınırlardır; bütçeyi bölmek ve aktarmak bir şey
  tutmaz.
- **Bölmeyi model yapar, sınırı sunucu uygular.** Kimin ne kadar alacağına model karar verir; MCP sunucusu bir alt
  agent'ın payını aşan ödemeyi reddeder, zincirdeki izin de her şeyin üstünde sınır olmaya devam eder.
- Alt agent'lar AI aracının kendi alt agent özelliğidir. Aynı MCP bağlantısını paylaştıkları için paylar mantıksal bir
  bölmedir; gerçek güvenlik sınırı iznindir.

## Aynı anda birden çok görev

Aynı hesaptaki farklı sohbetler aynı anda birer görev çalıştırabilir (varsayılan en fazla 10). Her görevin kendi
numarası, bütçesi ve payları vardır, birbirine karışmaz. Hepsi aynı izni ve aynı tamponu kullanır.

---

## Olağandışı davranış uyarıları

MCP sunucusu her alt agent'ı izler ve orkestratöre (ve panelde "Onaylar ve uyarılar"da sana) bildirir:

- **Bilgi:** bir alt agent payının %50, %80 ve %100'ünü harcadı; aynı içerik 10 dakikada 3 farklı adresten alındı;
  aynı adres 10 dakikada 5 kez istendi; 60 saniyede 30 istek yapıldı.
- **Duraklatma:** 10 dakikada 3 kez payı aşma denemesi, 10 dakikada tahsil edilmeyen 3 ödeme ya da kara listede puanı
  olan bir satıcıya ödeme. Duraklatılan alt agent'ın ödemeleri onayını bekler; panelden devam ettirirsin.
- **Pay onayı (isteğe bağlı, varsayılan kapalı):** bir alt agent'ı payının senin seçtiğin yüzdesinin üstüne çıkaracak
  her ödeme onayını bekler. Onaylayınca o görevde payın kalanı serbest kalır.

## Harcama geçmişi

Panel her ödemeyi, doldurmayı ve iadeyi zaman, tutar, ücret, satıcı ve görevle listeler; paranın nereye gittiğini
sonradan görebilirsin.

## Ortak itibar ve doğrulanmış satıcılar

- **Ortak itibar:** hesapların kara liste kanıtları (zincirde kanıtlı, ödeme alınıp teslim edilmemesi) birleştirilir.
  30 gün içinde 5 farklı hesap aynı satıcıyı bildirirse, satıcı incelenene kadar herkes için işaretlenir.
- **Doğrulanmış satıcı modu:** *doğrulanmış* modda agent'ların sadece alan adını ve ödeme adresini Allotr dizininde
  kanıtlamış satıcılara öder. Varsayılan *açık* modda askıdaki ya da bildirilmiş satıcılar için ne olacağını sen
  seçersin: uyar, onaya düşür (varsayılan) ya da engelle. İkisi de panelde Agent ayarları'nda.

---

## Pro'da ücretler

| | Pro |
|---|---|
| Abonelik | ayda 9 USDC |
| Kullanım ücreti (doldurmaları relay gönderir, gas'ı o öder) | agent'ların harcadığının %0.10'u, en az ücret yok |
| Harcama izni verme (izin başına bir kez) | 0.01 USDC |
| İptaller | ücretsiz |
| İadeler | son iadeden beri ödenen ücretler 0.01 USDC'ye ulaştıysa ücretsiz (%0.10 ile 10 USDC harcama); altındaysa aradaki fark ve ödenmemiş kullanım ücreti iadeden düşülür |

%0.10 ile 10 USDC harcamak 0.01 USDC tutar. Agent'ları ayda 50 USDC harcayan biri için düşük ücret 0.075 USDC
kazandırır; Pro'yu indirim için değil özellikleri için almak mantıklı.
