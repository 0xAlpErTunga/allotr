---
title: "Agent ücretleri"
description: "Agent'larının harcadığının %0,25'i ve limit başına 0.01 USDC. Neyden, ne zaman alınır, neyden alınmaz."
---

| | Kullandıkça öde |
|---|---|
| Kullanım ücreti (izninden agent cüzdanına yapılan yüklemeleri relay gönderir, gas'ı da o öder) | agent'ın harcadığının %0,25'i, alt sınır yok |
| Harcama izni verme (izin başına bir kez) | 0.01 USDC |
| İptaller | ücretsiz |
| İadeler | son iadeden beri ödediğin ücretler 0.01 USDC'yi bulduysa ücretsiz (4 USDC harcamaya denk gelir); bulmadıysa aradaki fark ve ödenmemiş kullanım ücreti iadeden düşülür |
| Kendi gönderdiğin işlemler | ücretsiz (gas'ı sen ödersin) |
| İşlem sayısı | sınırsız |

<a id="example"></a>

## Bir örnek

Diyelim ki bir limit verdin ve agent'ların bir ayda, tanesi 0.01 USDC'den 1.000 cevap satın aldı:

| | |
|---|---|
| Satıcılara ödenen | 10 USDC |
| Kullanım ücreti, %0,25 | 0.025 USDC |
| Limit verme | 0.01 USDC |
| **Toplam** | **10.035 USDC** |

<a id="when"></a>

## Kullanım ücreti ne zaman alınır

Kullanım ücreti sadece agent'ın servislere gerçekten ödediği paradan alınır: 10 USDC harcandığında 0.025 USDC ödersin.
Agent cüzdanında bekleyen ya da sana iade edilen paradan ücret alınmaz. Relay, agent cüzdanından çıkan transferleri
zincirden okur (sana geri gönderilen para, kim göndermiş olursa olsun, sayılmaz) ve toplamın %0,25'ini bir sonraki
yüklemede izninden alır. Limiti durdurup kalan parayı geri çekersen ödenmemiş ücret iadeden düşülür.

<a id="check"></a>

## Nasıl kontrol edersin

Her ücret, alıcısıyla birlikte imzalanan mesajda yazar ve zincirde görünür. İzninden alınan ücret iznin limitlerinden düşer
(izin verirken ödediğin 0.01 USDC hariç). Oranın kendisi sözleşmede yazmaz: onu biz belirleriz, değişiklikleri de en az 30 gün
önceden duyururuz ([koşullar](/tr/terms)). Güvenlik önlemi olarak yazılımımız harcananın %1'ini aşan bir kullanım ücretini
imzalamaz.

<div class="note">

Satıcıların ödediği ücretler ayrıdır: [Ücretler ve kredi](/tr/docs/sellers/fees). Pro, beta bittikten sonra ayda 9 USDC olacak: [Pro](/tr/docs/pro).

</div>
