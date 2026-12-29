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

Gas'ın üstüne eklenen %25, Allotr'un payıdır. Ölçülmüş bir tahsilata göre (yaklaşık 86 bin gas, tahsilat başına yaklaşık
0.00128 USDC) 1.000 tahsilat sana yaklaşık **1.60 USDC** tutar: bunun 1.28 USDC'si ağa ödenen gas'tır, **0.32 USDC**'si
Allotr'da kalır. Gas fiyatı değiştikçe rakamlar da değişir; gas maliyeti 0.0008 USDC'nin altına inerse 0.001'lik alt sınır geçerli olur ve 1.000 tahsilat 1 USDC tutar.

<a id="collection"></a>

## Ücretlerin çekilmesi

Ücretler önce borç olarak birikir; borç **çekim eşiğini** geçince (en az 0.10 USDC, yeni hesapta 0.02 USDC'den başlar, gas yükselirse daha
fazla) ya da en eski ücret 24 saati doldurunca, ücret toplayıcı borcu tek işlemle ücret izninden çeker. Çekimi Allotr
gönderir, gas'ını da kendisi öder. Örnek: günde 1000 tahsilat yapan satıcıda günde ~16, günde 20 tahsilat yapan satıcıda
günde 1 çekim olur.

<a id="credit"></a>

## Kredi kontrolü

Her `/settle`'dan önce, ödenmemiş borcunla bu tahsilatın olası en yüksek ücretini toplarız. Bu toplam, aşağıdakilerin en
küçüğünü aşmamalı:

- ücret izinlerinden şu an çekilebilecek tutar (izin limiti, cüzdanındaki USDC, sözleşmeye verdiğin allowance),
- **borç tavanı:** yeni hesapta en az 0.50 USDC (eşiğin 1.25 katı), ama buna adım adım ulaşılır: yaklaşık 0.06 USDC ile başlar, her çekimle büyür; en az 1 USDC ödemiş, 7 günlük ve son çekimi başarısız olmamış
  hesapta en az 1 USDC (eşiğin 3 katı).

<div class="note care">

Aşarsa tahsilat **hiç gönderilmez** ve 402 döner ([Hatalar ve sınırlar](/tr/docs/sellers/errors)). Yani ücret izni tükenirse ya da süresi biterse satışların
durur; bunun olmaması için limiti satış hacmine göre geniş tut ve `fee_grant.low` uyarısını takip et. İzin limitini dar tutma: limit fatura değil, üst sınırdır;
sadece gerçekten biriken ücret çekilir. Kabaca: günlük limit ≈ günlük tahsilat sayısı × ortalama ücret (`/pricing`) × 3,
en az 1 USDC (ör. günde 1000 tahsilat × ~0.0015 → ~5 USDC).

</div>

### Ücret ödemeden mi kesiliyor?

Hayır. Ödemenin tamamı sana gelir; ücretler ayrıca, ücret izninden toplu çekilir.

### Neden ücret izni gerekiyor, fatura olmaz mı?

Tahsilatın gas'ını önden biz ödüyoruz; izin, ücretin ödenmemesi riskini küçük ve
önceden bilinen bir tutarla (borç tavanı) sınırlar. Kart ya da fatura yok, hesap açmak birkaç dakika sürer.
