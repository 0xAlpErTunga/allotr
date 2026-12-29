---
title: "Satıcı ücretleri ve kredi"
description: "Bir tahsilat ne tutar, ücretler ücret izninden ne zaman çekilir ve satışların durmaması için izin ne kadar olmalı."
---

Alıcının ödemesi sana eksiksiz gelir. Ücretimiz ayrıdır: küçük bir borç olarak birikir ve verdiğin ücret izninden çekilir.

<a id="price"></a>

## Ücret

Başarılı her tahsilat için, o işlemin **gerçek** gas maliyeti (L2 yürütme + L1 veri ücreti, makbuzdan) ×
ETH/USD (Chainlink) × **1.25**, en az **0.001 USDC**. Doğrulama (`/verify`), başarısız tahsilat ve reddedilen istek
ücretsizdir. Ücretsiz kota yok. Güncel değerler: `GET /pricing`.

[Kodsuz satışta](/tr/docs/sellers/no-code) buna her satışın %2'si eklenir.

<a id="example"></a>

### Bir örnek

Gas'ın üstündeki %25, Allotr'un payıdır. Ölçülmüş bir tahsilatla örnek (yaklaşık 86 bin gas, tanesi yaklaşık
0.00128 USDC gas): 1.000 tahsilat sana yaklaşık **1.60 USDC** tutar; bunun 1.28 USDC'si ağa ödenen gas, **0.32 USDC**'si
Allotr'da kalır. Gas fiyatı değiştikçe rakamlar da değişir; gas maliyeti 0.0008 USDC'nin altına inerse en az 0.001
kuralı geçerli olur ve 1.000 tahsilat 1 USDC tutar.

<a id="collection"></a>

## Toplama

Ücretler önce borç olarak birikir; borç **çekim eşiğini** geçince (en az 0.10 USDC, yeni hesapta 0.02 USDC'den başlar, gas yükselirse daha
fazla) ya da en eski ücret 24 saati doldurunca, ücret toplayıcı tek işlemle ücret izninden çeker. Çekimi Allotr kendi
gas'ıyla gönderir. Örnek: günde 1000 tahsilat yapan satıcıdan günde ~16 çekim, günde 20 tahsilat yapandan günde 1 çekim.

<a id="credit"></a>

## Kredi kontrolü

Her `/settle`'dan önce, ödenmemiş borcun + bu tahsilatın en büyük olası ücretinin şunların en
küçüğüne sığdığı kontrol edilir:

- ücret izinlerinden şu an çekilebilecek tutar (izin limiti, cüzdanındaki USDC, sözleşmeye verdiğin allowance),
- **borç tavanı:** yeni hesapta en az 0.50 USDC (eşiğin 1.25 katı), ama buna adım adım ulaşılır: yaklaşık 0.06 USDC ile başlar, her çekimle büyür; en az 1 USDC ödemiş, 7 günlük ve son çekimi başarısız olmamış
  hesapta en az 1 USDC (eşiğin 3 katı).

<div class="note care">

Sığmazsa tahsilat **hiç gönderilmez** ve 402 döner ([Hatalar ve sınırlar](/tr/docs/sellers/errors)). Yani ücret izni tükenirse ya da süresi biterse satışların
durur; bunun olmaması için limiti satış hacmine göre geniş tut ve `fee_grant.low` uyarısını dinle. İzin limitini dar tutma: limit fatura değil üst sınırdır,
sadece biriken gerçek ücret çekilir. Kabaca: günlük limit ≈ günlük tahsilat sayısı × ortalama ücret (`/pricing`) × 3,
en az 1 USDC (ör. günde 1000 tahsilat × ~0.0015 → ~5 USDC).

</div>

### Ücret ödemeden mi kesiliyor?

Hayır. Ödemenin tamamı sana gelir; ücretler ayrıca, ücret izninden toplu çekilir.

### Neden ücret izni gerekiyor, fatura olmaz mı?

İzin, tahsilat gas'ını önden ödediğimiz için ödememe riskini küçük ve
önceden bilinen bir tutarla sınırlar (borç tavanı). Kart/fatura yok, hesap açmak dakikalar sürer.
