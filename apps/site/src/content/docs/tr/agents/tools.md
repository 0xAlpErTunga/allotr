---
title: "MCP araçları"
description: "AI aracının Allotr'dan aldığı yedi araç: her biri ne yapar, ne ister, ne döndürür."
---

Bu araçları sen çağırmazsın: AI aracına bir iş ve bütçe verirsin, araçları o kullanır. Bu sayfa, arka planda ne olduğunu merak edenler ve prompt ya da agent yazanlar içindir.

<a id="order"></a>

## Olağan sıra

```
start_task → list_services → paid_fetch → end_task
```

Birden çok alt agent varsa her birinin ilk ödemesinden önce `allocate_budget` çağrılır; arada `check_budget` ve `release_budget` da kullanılır.

## `start_task`

Bütçeli bir görev açar; diğer bütün çağrılarda kullanılan görev numarasını döndürür. Bu aşamada para hareket etmez.

| Girdi | Anlamı |
|---|---|
| `title` | Panelde göreceğin kısa ad, en fazla 120 karakter |
| `budget_usdc` | Görevin toplam bütçesi, metin olarak: `"0.40"`. En fazla 5 USDC |

## `list_services`

Ücretli servisleri ve fiyatlarını listeler: örnek API ve doğrulanmış satıcılar. `query` verilirse bu ağda ödeme yapılabilen diğer servisleri de Allotr facilitator'ının servis kataloğunda ve [x402 Bazaar](https://docs.cdp.coinbase.com/x402/bazaar)'da arar (bunlar satıcıların kendi eklediği, doğrulanmamış kayıtlardır).

| Girdi | Anlamı |
|---|---|
| `query` | isteğe bağlı. Aranacak kelimeler, en fazla 100 karakter |

## `paid_fetch`

Ücretli bir API'yi çağırır (`url`, `GET`/`POST`, isteğe bağlı gövde); gerekirse x402 ile öder. Cevapta HTTP durumu, ödenen tutar, payda kalan tutar ve gövdenin ilk 4.000 karakteri bulunur.

Ödenen cevap boşsa ya da yalnızca bir hata mesajıysa sonuçta bu da yazar ve ödeme panelde işaretlenir.

| Girdi | Anlamı |
|---|---|
| `task_id` | Görevin numarası. Tek bir açık görev varsa boş bırakılabilir |
| `agent` | Ödemenin kimin payından yapılacağı. `allocate_budget`'te kullanılan ad |
| `url` | Ücretli API'nin tam https adresi |
| `path` | `url` yerine, örnek API'miz için: `/api/joke` |
| `method` | `GET` ya da `POST`. Gövde varsa `POST` |
| `body` | `POST` için metin, en fazla 16.000 karakter |

<div class="note care">

**“Beklemede” cevabı gelirse çağrıyı tekrarlama.** Ödeme imzalanmış ama henüz onaylanmamıştır. Yaklaşık 2 dakika sonra zincirden kontrol ederiz; para hareket etmediyse tutar bütçeye geri döner.

</div>

## `check_budget`

Ne harcandığını, ne kaldığını ve uyarıları gösterir. Ücretsizdir, istendiği kadar çağrılabilir.

| Girdi | Anlamı |
|---|---|
| `task_id` | Görevin numarası. Tek bir açık görev varsa boş bırakılabilir |

## `allocate_budget`

Alt agent'a görev bütçesinden pay verir. Tutar, alt agent'ın elindeki paya eklenir. Para hareket etmez, yalnızca görevin içinde kayıt tutulur. Bir görevde en fazla 50 alt agent olabilir.

| Girdi | Anlamı |
|---|---|
| `task_id` | Görevin numarası. Tek bir açık görev varsa boş bırakılabilir |
| `agent` | Alt agent'ın adı; en fazla 64 karakter; harf, rakam, `.`, `_` ya da `-` |
| `amount_usdc` | Eklenecek tutar, metin olarak: `"0.15"` |

## `release_budget`

Alt agent'ın kullanmadığı payı geri alır; bu pay başka bir alt agent'a verilebilir. Harcanan para ve bekleyen ödemeler hesaba katılmaya devam eder.

| Girdi | Anlamı |
|---|---|
| `task_id` | Görevin numarası. Tek bir açık görev varsa boş bırakılabilir |
| `agent` | Alt agent'ın adı; en fazla 64 karakter; harf, rakam, `.`, `_` ya da `-` |

## `end_task`

Görevi kapatır ve rapor verir; `refund: true` tamponu da sana iade eder. Kapanan görev yeniden açılamaz. 24 saat kullanılmayan görev kendiliğinden kapanır.

| Girdi | Anlamı |
|---|---|
| `task_id` | Görevin numarası. Tek bir açık görev varsa boş bırakılabilir |
| `refund` | `true` ise agent cüzdanında kalan parayı da sana geri gönderir; 24 saatte bir yapılabilir. Varsayılan `false` |

## Bilmekte fayda var

### API'lerin Allotr kullanması gerekiyor mu?

Hayır. Agent'lar her x402 satıcısına standart imzalı transferle öder.

### MCP sunucusunu kendim çalıştırabilir miyim?

Evet. Aynı kod yerelde de çalışır; kaynak kod [GitHub](https://github.com/0xAlpErTunga/allotr)'da,
kurulum için gerekenler de [Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md) belgesinde (İngilizce).
