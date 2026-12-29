---
title: "Pro: orkestrasyon, geçmiş ve uyarılar"
description: "Ayda 9 USDC. AI aracın, her birinin kendi payı olan alt agent'ları yönetir; eşzamanlı görevler, harcama geçmişi ve olağandışı davranış uyarıları da dahildir."
---

Pro, birden çok agent'ı birlikte çalıştırmak içindir. AI aracın bir **orkestratör** olur: görevi başlatır, bütçeyi alt
agent'lara böler ve her birinin ne harcadığını takip eder. [Kullandıkça öde](/tr/docs/agents) kılavuzundaki her şey
burada da geçerlidir; Pro bunlara aşağıdaki özellikleri ekler.

> **Beta:** beta süresince Pro'nun bütün özellikleri her hesaba ücretsiz açık.

| | Kullandıkça öde | Pro |
|---|---|---|
| Aylık ücret | yok | ayda 9 USDC |
| Kullanım ücreti | harcananın %0,25'i | harcananın %0,25'i |
| Harcama izni verme (izin başına bir kez) | 0.01 USDC | 0.01 USDC |
| İşlem sayısı | sınırsız | sınırsız |
| Orkestratör: kendi payı olan alt agent'lar | – | ✓ |
| Aynı anda birden çok görev | – | ✓ |
| Olağandışı davranış uyarıları ve duraklatma | – | ✓ |
| Panelde harcama geçmişi | – | ✓ |
| Satıcı kontrolleri: kara liste, ortak itibar, doğrulanmış satıcı modu | ✓ | ✓ |

---

## Pro nasıl ödenir

Kart gerekmez, ödeme kripto cüzdanından yapılır. Agent'larının kullandığı SpendController sözleşmesinde Allotr'a ayda 9 USDC'lik
bir harcama izni verirsin, ücret 30 günde bir çekilir. Paneldeki profil menüsünden açılan **Paket** sayfasından istediğin
zaman iptal edebilirsin: Pro ödenmiş dönemin sonuna kadar sürer ve başka ödeme çekilmez. Bir ödeme alınamazsa
(izin iptal edilmişse ya da cüzdanda yeterli para yoksa) Pro 3 gün daha açık kalır ve ödeme her gün yeniden denenir; yine
alınamazsa Pro kapanır. Agent'ların Kullandıkça öde paketiyle çalışmaya devam eder; izinlerinde, limitlerinde ve iadelerde
bir şey değişmez.

---

## Orkestratör

```
kripto cüzdanın ──izin (zincirde limitler)──▶ orkestratör (AI aracın, Allotr MCP ile)
                                               ├─ pay ─▶ alt agent A ──x402──▶ herhangi bir ücretli API
                                               ├─ pay ─▶ alt agent B ──x402──▶ herhangi bir ücretli API
                                               └─ pay ─▶ alt agent C ──x402──▶ herhangi bir ücretli API
```

AI aracına görevi, bütçeyi ve kaç alt agent kullanacağını söyle, örneğin: *"Bu üç şirketi ücretli veri kaynaklarıyla
araştır. Bütçe 0.10 USDC, en fazla üç alt agent kullan."* Temel araçlara ek olarak şunları kullanır:

| Araç | Ne yapar |
|---|---|
| `allocate_budget` | bir alt agent'a görev bütçesinden pay verir |
| `agent` ile `paid_fetch` | adını verdiğin alt agent adına, onun payından öder |
| `release_budget` | bir alt agent'ın kullanmadığı payı geri alır; bu pay başka birine verilebilir |
| `check_budget` | alt agent başına harcama: ödeme sayısı, farklı satıcılar, en çok alınan içerik, kalan pay |

- **Paylar ücretsizdir.** Paylar zincirdeki izinler değil, MCP sunucusundaki sınırlardır; bu yüzden bütçeyi bölmek ve
  aktarmak için ücret ödemezsin.
- **Bölmeyi model yapar, sınırı sunucu uygular.** Kimin ne kadar alacağına model karar verir; MCP sunucusu bir alt
  agent'ın payını aşan ödemeyi reddeder, toplam harcamayı yine zincirdeki izin sınırlar.
- Alt agent'lar, AI aracının kendi alt agent özelliğiyle çalışır. Aynı MCP bağlantısını paylaştıkları için paylar mantıksal
  bir ayrımdır; gerçek güvenlik sınırı verdiğin izindir.

## Aynı anda birden çok görev

Aynı hesaptaki farklı sohbetler aynı anda birer görev çalıştırabilir (varsayılan olarak en fazla 10). Her görevin kendi
numarası, bütçesi ve payları vardır; görevler birbirine karışmaz. Hepsi aynı izni ve aynı tamponu kullanır. Bir
görevde en fazla 50 alt agent olabilir.

---

## Olağandışı davranış uyarıları

MCP sunucusu her alt agent'ı izler ve orkestratöre (ve panelde **Etkinlik → Onaylar**'da sana) bildirir:

- **Bilgi:** bir alt agent payının %50, %80 ya da %100'ünü harcadı; aynı içerik 10 dakikada 3 farklı adresten alındı;
  aynı adres 10 dakikada 5 kez istendi; 60 saniyede 30 istek yapıldı.
- **Duraklatma:** bir alt agent 10 dakikada 3 kez payını aşmaya çalıştı, 10 dakikada 3 ödemesi tahsil edilmedi ya da kara
  listede ceza puanı olan bir satıcıya ödemeye kalktı. Duraklatılan alt agent'ın ödemeleri onayını bekler; onu panelden
  devam ettirebilirsin.
- **Pay onayı (isteğe bağlı, varsayılan kapalı; Ayarlar'da):** bir ödemeyle alt agent'ın harcaması, payının senin
  seçtiğin yüzdesini aşacaksa o ödeme onayını bekler. Onayladığında alt agent o görevde payının kalanını da kullanabilir.

## Harcama geçmişi

**Etkinlik** sayfası görevlerini ve her birinin ne aldığını, ayrıca bütün yüklemeleri ve iadeleri listeler. Tarihe, siteye,
alt agent'a ve göreve göre süzebilir, her ödemenin zincirdeki işlemini açabilirsin.

## Satıcı kontrolleri

Satıcı kontrolleri Pro'ya özel değildir: kendi kara listen, ortak itibar ağı ve doğrulanmış satıcı modu her pakette
çalışır. Ayrıntılar [Onaylar ve korumalar](/tr/docs/agents/safeguards) sayfasında.

---

## Pro'da ücretler

| | Pro |
|---|---|
| Abonelik | ayda 9 USDC |
| Kullanım ücreti (yüklemeleri relay gönderir, gas'ı da o öder) | agent'larının harcadığının %0,25'i, alt sınır yok |
| Harcama izni verme (izin başına bir kez) | 0.01 USDC |
| İptaller | ücretsiz |
| İadeler | son iadeden beri ödediğin ücretler 0.01 USDC'yi bulduysa ücretsiz (4 USDC harcamaya denk gelir); bulmadıysa aradaki fark ve ödenmemiş kullanım ücreti iadeden düşülür |

Kullanım ücreti iki pakette de aynıdır: 10 USDC harcandığında 0.025 USDC ödersin. Abonelik ücreti yukarıdaki özellikler içindir.
