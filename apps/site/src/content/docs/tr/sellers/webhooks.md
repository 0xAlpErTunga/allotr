---
title: "Web kancaları"
description: "Bir ödeme tahsil edilince, başarısız olunca ya da ücret iznin azalınca sunucuna gelen imzalı mesajlar."
---

İsteğe bağlı. Bir olay olunca Allotr, panelde verdiğin **https** adresine imzalı bir JSON gönderir (POST). Agent'ın
ödeme akışını etkilemez: tahsilatın sonucunu sunucun `/settle` cevabından zaten anında öğrenir; web kancası muhasebe,
sipariş kaydı ve uyarı içindir.

<a id="setup"></a>

## Kur

Panelde: **Satıcı → Kurulum → Bildirimler** → adres ve olaylar → "Adres ekle (imza)". **İmza sırrı** (`whsec_…`) bir kez
gösterilir. "Deneme gönder" ile bir `ping` olayı yollayabilirsin.

<a id="events"></a>

## Olaylar

| Olay | Ne zaman | `data` |
|---|---|---|
| `settlement.succeeded` | tahsilat zincirde; ücret hesaplanınca (birkaç saniye). Ücret 2 dakikada hesaplanamazsa `fee: null` | `transaction`, `payer`, `payTo`, `amount`, `fee`, `settledAt` |
| `settlement.failed` | `/settle` başarısız döndü (ödeme geçersiz, bakiye yok…) | `payer`, `payTo`, `amount`, `reason`, `transaction` |
| `settlement.rejected` | kredi yetmediği için tahsilat yapılmadı (402); hesap başına 10 dakikada en fazla bir | `payTo`, `amount`, `reason` |
| `fees.collected` | birikmiş ücretler ücret izninden çekildi | `collection`, `grantId`, `amount`, `transaction`, `charges` |
| `fee_grant.low` | ücret izinlerinden çekilebilecek tutar azaldı (borç tavanının 2 katının altı; bir kez) | `collectable`, `debtCap`, `grants` |
| `ping` | panelden deneme | `message` |

<div class="note good">

Yalnızca birini alacaksan `fee_grant.low` olsun: satışların durmadan önce haber verir.

</div>

<a id="body"></a>

## Gelen istek

```json
{
  "id": "evt_…",
  "type": "settlement.succeeded",
  "created": 1795948688,
  "network": "eip155:8453",
  "data": { "transaction": "0x…", "payer": "0x…", "payTo": "0x…", "amount": "1000", "fee": "1824", "settledAt": 1795948687 }
}
```

Tutarlar µUSDC (6 ondalık) dizgi olarak: `"1000"` = 0.001 USDC.

**Başlıklar:** `Allotr-Signature: t=<unix sn>,v1=<hex>`, `Allotr-Event-Id`, `Allotr-Event-Type`.

<a id="verify"></a>

## İmzayı doğrula

**İmzayı doğrula** (`v1` = HMAC-SHA256(sır, `"<t>.<ham gövde>"`)). Gövdeyi JSON olarak ayrıştırmadan **önceki ham
metinle** doğrula; `t` 5 dakikadan eskiyse reddet (tekrar oynatmaya karşı):

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function allotrVerify(rawBody, signatureHeader, secret) {
  const { t, v1 } = Object.fromEntries(signatureHeader.split(",").map((p) => p.split("=")));
  if (!t || !v1 || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest();
  const given = Buffer.from(v1, "hex");
  return expected.length === given.length && timingSafeEqual(expected, given);
}
```

<a id="delivery"></a>

## Teslim ve yeniden deneme

- **2xx** dön = teslim edildi. Diğer her şey (zaman aşımı 10 sn, 3xx dahil; yönlendirme izlenmez) yeniden denenir:
  30 sn, 2 dk, 10 dk, 30 dk, 1 sa, 3 sa, 6 sa, 12 sa (toplam 9 deneme, yaklaşık bir gün).
- **En az bir kez:** aynı olay birden çok kez gelebilir; `id` ile ayıkla. Sıra garanti değil.
- Adres 3 gün hiç teslim alamazsa kapanır; panelden yeniden açabilirsin. Panelde son teslimler ve hata nedenleri görünür.
- Adres herkese açık bir https adresi olmalı (yerel/özel ağ adresleri reddedilir). Hesap başına en fazla 5 adres.
