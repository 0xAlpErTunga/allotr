---
title: "Limitler ve agent cüzdanı"
description: "Limit nasıl işler, günlük tutar neden beklediğinden hızlı dolar, para nasıl geri döner ve agent nasıl durdurulur."
---

Paran Allotr'a geçmez. Bir limit imzalarsın; gerektikçe cüzdanından agent'ının kendi adresine küçük tutarlar geçer.

<a id="money"></a>

## Para nasıl ilerler

<ol class="flow">
<li data-from="Cüzdanın" data-to="Agent cüzdanı"><span>Azalınca 2 USDC'ye tamamlanır. Limitinden düşen budur</span></li>
<li data-from="Agent cüzdanı" data-to="Satıcı"><span>Her ücretli istek</span></li>
<li data-from="Agent cüzdanı" data-to="Cüzdanın"><span>Kalan, sen isteyince ya da 24 saat kullanılmayınca döner</span></li>
</ol>

- **Agent cüzdanı:** agent kendi adresinde küçük bir tampon tutar (varsayılan 2 USDC, panelden değiştirebilirsin) ve
  azalınca izninden yükleme yapar. Satıcılara standart EIP-3009 transferiyle öder; yani **her x402 satıcısı çalışır**.
  Hesap başına tek bir agent cüzdanı vardır; bütün AI araçların ve sohbetlerin onu paylaşır.
- **ETH gerekmez:** ne sen ne de agent gas ücreti ödersiniz. İzni, yüklemeleri, iadeleri ve iptalleri Allotr relay'i
  gönderir.

<a id="grant"></a>

## Limitin

SpendController sözleşmesinde bir izin imzalarsın: kim harcayabilir (hesabının agent'ı), günde ne kadar,
toplamda ne kadar ve ne zamana kadar. Sözleşme uygular; biz dahil kimse aşamaz.

| Alan | Varsayılan (değiştirebilirsin) | Anlamı |
|---|---|---|
| Günde en çok | 5 USDC | bir günde cüzdanından agent cüzdanına geçebilecek en fazla tutar |
| Toplamda en çok | 20 USDC | iznin ömrü boyunca en fazla tutar (beta süresince 100 USDC'ye kadar) |
| Geçerlilik | 30 gün | izin bu sürenin sonunda çalışmaz |

Bunu bir kez yaparsın. Bütün sohbetler ve görevler, izin bitene ya da sen durdurana kadar aynı izni kullanır.

<div class="note care">

**Günlük limit cüzdanından çıkan parayı sayar**, tek tek ödemeleri değil. Agent cüzdanı 2 USDC'ye tamamlandığında o
günün limitinden 2 USDC düşer; agent henüz 0.01 harcamış olsa bile. Kalanı agent cüzdanında bekler.

</div>

- **Gün, izni verdiğin anda başlar** ve gece yarısı değil, o andan itibaren her 24 saatte bir yenilenir.
- **Zincirdeki izin sonradan düzenlenemez.** Limiti değiştirmek için yeni bir limit ver, eskisini durdur.

<a id="money-back"></a>

## Yüklemeler ve paranın geri dönmesi

### Yüklemeler

Agent cüzdanı yükleme eşiğinin altına düşünce (varsayılan 0.05 USDC) hazır tutulan tutara tamamlanır
(varsayılan 2 USDC, en az 1). İkisini de **Ayarlar**'dan imzayla değiştirebilirsin. Bir yükleme en az 1 USDC (ya da
iznin o gün daha verebileceği kadar), en fazla 10 USDC aktarır. Tampondan büyük bir ödeme için de aynı sınırlar içinde
yükleme yapılır.

**Görev bitince** tampon sonraki görev için kalır; sonraki görev beklemeden başlar.

### İadeler

Kalan para geldiği cüzdana üç yolla döner: 24 saat hiç kullanılmazsa kendiliğinden, AI aracından parayı geri
göndermesini istersen (`end_task`, `refund: true`) ya da Cüzdan sayfasındaki **Geri çek** ile. 24 saatte bir isteyebilirsin
ve açık görev varken yapılmaz. Kendiliğinden yapılan iadede sınır yoktur.

### İzinlerinden gelmeyen para

Biri agent'ın adresine yanlışlıkla USDC gönderirse o para kendiliğinden iade edilmez.
Cüzdan sayfasında ayrıca görünür, imzayla geri çekebilirsin.

<a id="stop"></a>

## Agent'ı durdur

- Cüzdan sayfasındaki **Durdur** izni tek imzayla, ücretsiz iptal eder. O andan sonra o izinle cüzdanından para çıkamaz.
- Agent cüzdanında duran para yine harcanabilir. Onu geri almak için **Geri çek**'e bas.
- Tek bir AI aracını kesmek için **Ayarlar → Bağlı AI araçları**'ndan bağlantısını kes. Diğerleri çalışmaya devam eder.
- Durdurmak için bize bağlı değilsin: izni bir blok gezgininden
  [kendin iptal edebilirsin](/tr/docs/troubleshooting#bir-izni-biz-olmadan-durdurmak).

<a id="caps"></a>

## Sabit sınırlar

| | |
|---|---|
| Bir iznin toplam bütçesi (beta) | 100 USDC |
| Bir görevin bütçesi | 5 USDC |
| Hazır tutulan tutar | 1 ile 10 USDC arası; 2 USDC'nin üstü için izinlerinin günlük limitleri toplamının en fazla %25'i |
| Aynı anda açık görev | 10 |
| Yükleme ve iadeler, toplam | saatte 30 |
| MCP sunucusuna çağrı | dakikada 600 |
| Ücretli çağrı | `GET` ya da `POST`, gövde en fazla 16 KB, 20 saniye, cevap en fazla 1 MB |
| Modele verilen metin | cevabın ilk 4.000 karakteri |

## Sık sorulanlar

### Parayı Allotr mu tutuyor?

Hayır. Harcanana kadar kripto cüzdanında kalır; tek istisna agent
cüzdanındaki küçük tampondur ve o da sana geri döner.

### Her sohbet için ayrı izin mi gerekiyor?

Hayır. Bir kez izin verirsin; bütün sohbetler, görevler ve AI araçları
aynı izni kullanır.

### Limit verirken cüzdanım neden uyarı gösteriyor?

Bir sözleşme için USDC harcama onayı imzalarsın; cüzdanlar henüz iyi
tanımadıkları sözleşmelerde uyarır. Sitenin `app.allotr.xyz`, harcama yetkisi alanın da
[SpendController adresi](/tr/docs/spend-controller) olduğuna bak. Onayladığın tutar, geçerli izinlerinin daha
kullanabileceği kadardır.
