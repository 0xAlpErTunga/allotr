---
title: "Onaylar ve korumalar"
description: "Hangi ödemeler imzanı bekler, kötü niyetli satıcılar nasıl uzak tutulur ve her kontrol neye yarar."
---

Neyin satın alınacağına AI modelin karar verir ama ne kadar harcayabileceğini o belirlemez. Aşağıdaki kontrollerin hepsi MCP sunucusunda çalışır; her durumda son savunma hattı zincirdeki izindir.

<a id="approval"></a>

## Seni bekleyen ödemeler

<ol class="flow">
<li data-from="AI aracı" data-to="Allotr"><span>Eşiği aşan bir ödeme yapmak ister. Ödeme yapılmaz, bekletilir</span></li>
<li data-from="Sen" data-to="Allotr"><span>Panelde cüzdanınla onaylarsın</span></li>
<li data-from="AI aracı" data-to="Satıcı"><span>Aynı çağrıyı tekrarlar ve bu kez öder</span></li>
</ol>

Tek bir ödeme eşiği aşıyorsa hemen yapılmaz; sen cüzdan imzanla onaylayana kadar **Etkinlik → Onaylar**'da bekler. Eşik
varsayılan olarak görev bütçesinin %25'idir; **Ayarlar**'dan %1 ile %100 arasında değiştirebilir ya da onayı
kapatabilirsin. Onayladıktan sonra AI aracına haber ver, aynı çağrıyı tekrarlasın. Sen onaylamadıkça ödeme yapılmaz.
İstek 1 saat, verdiğin onay 15 dakika geçerlidir ve her onay bir kez kullanılır. Bekleyen ödemeler için e-posta
göndermeyiz: AI aracın sana söyler, panelde de uyarı görünür. Onayı kapatmak da cüzdan imzası ister; onay kapalıyken
harcamayı görev bütçesi ve zincirdeki izin sınırlar.

<a id="sellers"></a>

## Agent'ların kime öder

### Kendi kara listen

Ödemeyi alıp teslimat yapmayan satıcı ceza puanı alır (ödeme zincirde kanıtlıdır). Bunu tekrarlayan satıcı önce
24 saat, sonra 7 gün, sonra da süresiz olarak yasaklanır.

### Ortak itibar

Bütün hesapların kara listelerindeki kanıtlar birleştirilir. 30 gün içinde 10 farklı hesap aynı satıcıyı
bildirirse o satıcı, incelenene kadar herkes için işaretlenir.

### Doğrulanmış satıcılar

Satıcılar, alan adlarının ve ödeme adreslerinin kendilerine ait olduğunu Allotr dizininde kanıtlayabilir; agent'ın da
ödemeden önce satıcının doğrulanmış olup olmadığını görür. Varsayılan *açık* modda, askıya alınan ya da bildirilen
satıcılarla karşılaşınca agent'ının ne yapacağını sen seçersin: uyarıp ödesin, önce sana sorsun (varsayılan) ya da hiç
ödemesin. *Doğrulanmış* modda agent'ların sadece doğrulanmış satıcılara öder. İki ayar da panelin **Ayarlar** sayfasında.

<a id="calls"></a>

## Ücretli bir çağrı neyi yapamaz

### Güvenli istek

Ücretli çağrılar sadece herkese açık https adreslerine gider, yönlendirmeler izlenmez; böylece
ödeme imzası başka bir siteye aktarılamaz.

### Prompt injection

Satıcılardan gelen tanıtım ve hata metinleri temizlenir; ödeme limitleri modelin kararına
bağlı değildir.

<a id="reverse"></a>

## Ödeme geri alınabilir mi?

Hayır. Ödeme zincire yazılınca kesinleşir. Satıcı parayı alıp teslimat yapmazsa bu, kara listene kaydedilir; paranın iadesi
ise seninle satıcı arasındadır.

<a id="report"></a>

## Kötü bir cevabı bize bildir

Parasını ödediğin cevap boş ya da yanlış mı çıktı, sorduğunla ilgisi mi yoktu? Panelde **Etkinlik**'i aç, görevi seç ve ödemenin
yanındaki **Sorun bildir**'e bas. Her ödemeyi bir kez, ödemeden sonraki 90 gün içinde bildirebilirsin.

Bize ödemenin adresi, içindeki soruyla birlikte, ve senin yazdıkların gelir. Satıcı kimin bildirdiğini öğrenmez. Bildirimlere kendimiz bakar,
ne yapılacağına biz karar veririz. Satıcıya kendiliğinden bir şey olmaz, bildirim parayı da geri getirmez.

<div class="note">

Birden çok alt agent mı çalıştırıyorsun? [Pro](/tr/docs/pro) ile her birine ayrı pay verirsin; olağandışı davranışta uyarı ve duraklatma da devreye girer.

</div>
