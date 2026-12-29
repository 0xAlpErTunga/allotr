---
title: "Web kancaları"
description: "Bir ödeme tahsil edilince, başarısız olunca ya da ücret iznin azalınca sunucuna gelen imzalı mesajlar."
---

Web kancaları isteğe bağlıdır. Bir olay gerçekleşince Allotr, panelde verdiğin **https** adresine imzalı bir JSON gönderir (POST). Bu, agent'ın
ödeme akışını etkilemez: sunucun tahsilatın sonucunu zaten `/settle` cevabından anında öğrenir; web kancası muhasebe,
sipariş kaydı ve uyarı içindir.

<a id="setup"></a>

## Kur

Panelde **Satıcı → Kurulum → Bildirimler** bölümünü aç, adresi yaz, olayları seç ve "Adres ekle (imza)"ya bas. **İmza sırrı** (`whsec_…`) bir kez
gösterilir. "Deneme gönder" ile bir `ping` olayı yollayabilirsin.

<a id="events"></a>

## Olaylar

| Olay | Ne zaman | `data` |
|---|---|---|
| `settlement.succeeded` | tahsilat zincire yazılıp ücreti hesaplanınca (birkaç saniye sürer). Ücret 2 dakikada hesaplanamazsa `fee: null` gelir | `transaction`, `payer`, `payTo`, `amount`, `fee`, `settledAt` |
| `settlement.failed` | `/settle` başarısız olunca (ödeme geçersiz, bakiye yok…) | `payer`, `payTo`, `amount`, `reason`, `transaction` |
| `settlement.rejected` | kredi yetmediği için tahsilat yapılmayınca (402); hesap başına 10 dakikada en fazla bir kez | `payTo`, `amount`, `reason` |
| `fees.collected` | birikmiş ücretler ücret izninden çekilince | `collection`, `grantId`, `amount`, `transaction`, `charges` |
| `fee_grant.low` | ücret izinlerinden çekilebilecek tutar borç tavanının 2 katının altına düşünce (bir kez gönderilir) | `collectable`, `debtCap`, `grants` |
| `ping` | panelden deneme gönderince | `message` |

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

Tutarlar µUSDC cinsindendir (6 ondalık) ve metin olarak gelir: `"1000"` = 0.001 USDC.

**Başlıklar:** `Allotr-Signature: t=<unix sn>,v1=<hex>`, `Allotr-Event-Id`, `Allotr-Event-Type`.

<a id="verify"></a>

## İmzayı doğrula

**İmzayı doğrula** (`v1` = HMAC-SHA256(sır, `"<t>.<ham gövde>"`)). Doğrulamayı gövdeyi JSON olarak ayrıştırmadan önce,
**ham metin** üzerinde yap; `t` 5 dakikadan eskiyse isteği reddet (eski isteklerin yeniden gönderilmesine karşı):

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

- **2xx** döndürürsen olay teslim edilmiş sayılır. Diğer her durumda (10 sn'lik zaman aşımı ve 3xx dahil; yönlendirme izlenmez) yeniden denenir:
  30 sn, 2 dk, 10 dk, 30 dk, 1 sa, 3 sa, 6 sa, 12 sa (toplam 9 deneme, yaklaşık bir gün).
- **En az bir kez:** aynı olay birden çok kez gelebilir; tekrarları `id` ile ayıkla. Olayların sırası garanti değildir.
- Bir adrese 3 gün boyunca hiçbir olay teslim edilemezse adres kapanır; panelden yeniden açabilirsin. Son teslimler ve hata
  nedenleri panelde görünür.
- Adres herkese açık bir https adresi olmalı (yerel/özel ağ adresleri reddedilir). Hesap başına en fazla 5 adres.
