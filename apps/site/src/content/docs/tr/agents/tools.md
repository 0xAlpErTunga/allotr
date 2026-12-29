---
title: "MCP araçları"
description: "AI aracının Allotr'dan aldığı yedi araç: her biri ne yapar, ne ister, ne döndürür."
---

Bunları sen çağırmazsın. AI aracına bir iş ve bütçe verirsin, o kullanır. Bu sayfa ne olduğunu bilmek isteyenler ile istem ve agent yazanlar içindir.

<a id="order"></a>

## Olağan sıra

```
start_task → list_services → paid_fetch → end_task
```

Birden çok alt agent varsa her birinin ilk ödemesinden önce `allocate_budget`, arada da `check_budget` ve `release_budget` gelir.

## `start_task`

Bütçeli bir görev açar; diğer tüm çağrılarda kullanılan görev numarasını döner. Henüz para hareket etmez.

| Girdi | Anlamı |
|---|---|
| `title` | Panelde göreceğin kısa ad, en fazla 120 karakter |
| `budget_usdc` | Görevin toplam bütçesi, metin olarak: `"0.40"`. En fazla 5 USDC |

## `list_services`

Ücretli servisleri ve fiyatları listeler: örnek API ve doğrulanmış satıcılar; `query` verilirse bu ağda ödenebilen diğer servisleri Allotr facilitator'ının servis kataloğunda ve [x402 Bazaar](https://docs.cdp.coinbase.com/x402/bazaar)'da da arar (satıcıların kendi listelediği, doğrulanmamış kayıtlar).

| Girdi | Anlamı |
|---|---|
| `query` | isteğe bağlı. Aranacak kelimeler, en fazla 100 karakter |

## `paid_fetch`

Ücretli bir API'yi çağırır (`url`, `GET`/`POST`, isteğe bağlı gövde); gerekirse x402 ile öder. Cevapta HTTP durumu, ödenen tutar, paydan kalan ve gövdenin ilk 4.000 karakteri bulunur.

| Girdi | Anlamı |
|---|---|
| `task_id` | Görevin numarası. Tek açık görev varsa yazılmayabilir |
| `agent` | Kimin payından ödeneceği. `allocate_budget`'te kullanılan ad |
| `url` | Ücretli API'nin tam https adresi |
| `path` | `url` yerine, örnek API'miz için: `/api/joke` |
| `method` | `GET` ya da `POST`. Gövde varsa `POST` |
| `body` | `POST` için metin, en fazla 16.000 karakter |

<div class="note care">

**“Beklemede” cevabında çağrıyı tekrarlama.** Ödeme imzalandı ama onaylanmadı. Yaklaşık 2 dakika sonra zincirden bakarız; para hareket etmediyse bütçeye döner.

</div>

## `check_budget`

Ne harcandığını, ne kaldığını ve uyarıları gösterir. Ücretsizdir, istediğin kadar tekrarlanabilir.

| Girdi | Anlamı |
|---|---|
| `task_id` | Görevin numarası. Tek açık görev varsa yazılmayabilir |

## `allocate_budget`

Alt agent'a görev bütçesinden pay verir. Tutar, elindekine eklenir. Para hareket etmez; görev içindeki bir kayıttır, en fazla 50 alt agent olabilir.

| Girdi | Anlamı |
|---|---|
| `task_id` | Görevin numarası. Tek açık görev varsa yazılmayabilir |
| `agent` | Alt agent'ın adı; en fazla 64 harf, rakam, `.`, `_` ya da `-` |
| `amount_usdc` | Eklenecek tutar, metin olarak: `"0.15"` |

## `release_budget`

Alt agent'ın kullanmadığını geri alır, başkasına verilebilir. Harcanan para ve bekleyen ödemeler sayılmaya devam eder.

| Girdi | Anlamı |
|---|---|
| `task_id` | Görevin numarası. Tek açık görev varsa yazılmayabilir |
| `agent` | Alt agent'ın adı; en fazla 64 harf, rakam, `.`, `_` ya da `-` |

## `end_task`

Görevi kapatır ve rapor verir; `refund: true` tamponu da sana iade eder. Kapanan görev yeniden açılamaz. 24 saat kullanılmayan görev kendiliğinden kapanır.

| Girdi | Anlamı |
|---|---|
| `task_id` | Görevin numarası. Tek açık görev varsa yazılmayabilir |
| `refund` | `true` ise agent cüzdanında kalanı da sana geri gönderir, 24 saatte bir. Varsayılan `false` |

## Bilmekte fayda var

### API'lerin Allotr kullanması gerekiyor mu?

Hayır. Agent'lar her x402 satıcısına standart imzalı transferle öder.

### MCP sunucusunu kendim çalıştırabilir miyim?

Evet. Aynı kod yerelde de çalışıyor; kaynak kod [GitHub](https://github.com/0xAlpErTunga/allotr)'da,
neye ihtiyaç duyduğu da [Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md) belgesinde (İngilizce).
