---
title: "Agent ücretleri"
description: "Agent'larının harcadığının %0,25'i ve limit başına 0.01 USDC. Neden, ne zaman alınır, neden alınmaz."
---

| | Kullandıkça öde |
|---|---|
| Kullanım ücreti (izninden agent cüzdanına yüklemeleri relay gönderir, gas'ı o öder) | agent'ın harcadığının %0,25'i, en az ücret yok |
| Harcama izni verme (izin başına bir kez) | 0.01 USDC |
| İptaller | ücretsiz |
| İadeler | son iadeden beri ödenen ücretler 0.01 USDC'ye ulaştıysa ücretsiz (4 USDC harcama); altındaysa aradaki fark ve ödenmemiş kullanım ücreti iadeden düşülür |
| Kendi gönderdiğin işlemler | ücretsiz (gas'ı sen ödersin) |
| İşlem sayısı | sınırsız |

<a id="example"></a>

## Bir örnek

Bir limit verirsin ve agent'ların bir ayda, tanesi 0.01 USDC'den 1.000 cevap satın alır:

| | |
|---|---|
| Satıcılara ödenen | 10 USDC |
| Kullanım ücreti, %0,25 | 0.025 USDC |
| Limiti oluşturma | 0.01 USDC |
| **Toplam** | **10.035 USDC** |

<a id="when"></a>

## Kullanım ücreti ne zaman alınır

Kullanım ücreti sadece agent'ın servislere gerçekten ödediği paradan alınır: 10 USDC harcamak 0.025 USDC tutar.
Agent cüzdanında bekleyen ve sana iade edilen paraya ücret düşmez. Relay agent'ın cüzdanından çıkan transferleri
zincirden okur (sana geri gönderilen para, kim gönderirse göndersin, sayılmaz) ve kalanın %0,25'ini bir sonraki
yüklemede izninden alır. Durdurup kalanı iade edersen ödenmemiş kısım iadeden düşülür.

<a id="check"></a>

## Nasıl kontrol edersin

Her ücret ve alıcısı imzalanan mesajda yazar ve zincirde görünür; izninden alınan ücret iznin limitlerinden düşer (izin
oluşturmanın 0.01 USDC'si hariç). Oranın kendisi sözleşmede yazmaz: onu biz belirleriz ve değişikliği en az 30 gün önceden
duyururuz ([koşullar](/tr/terms)). Güvenlik önlemi olarak yazılımımız harcananın %1'ini aşan bir kullanım ücretini
imzalamaz.

<div class="note">

Satıcıların ödediği ücret ayrıdır: [Ücretler ve kredi](/tr/docs/sellers/fees). Pro, betadan sonra ayda 9 USDC'dir: [Pro](/tr/docs/pro).

</div>
