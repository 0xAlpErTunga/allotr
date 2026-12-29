---
title: "Onaylar ve korumalar"
description: "Bir ödeme ne zaman imzanı bekler, kötü satıcılar nasıl uzak tutulur ve her kontrol neye yarar."
---

Ne alınacağına AI modelin karar verir. Ne kadar harcayabileceğine o karar vermez. Bunların hepsi MCP sunucusunda çalışır. Her durumda son hat zincirdeki izindir.

<a id="approval"></a>

## Seni bekleyen ödemeler

<ol class="flow">
<li data-from="AI aracı" data-to="Allotr"><span>Eşiği aşan bir ödeme ister. Ödeme yapılmaz</span></li>
<li data-from="Sen" data-to="Allotr"><span>Panelde cüzdanınla onaylarsın</span></li>
<li data-from="AI aracı" data-to="Satıcı"><span>Aynı çağrıyı tekrarlar, bu kez öder</span></li>
</ol>

Eşiği aşan tek ödeme (varsayılan görev bütçesinin %25'i; **Ayarlar**'dan %1 ile %100
arasında değiştirebilir ya da kapatabilirsin) yapılmaz. Sen cüzdan imzanla onaylayana kadar **Etkinlik → Onaylar**'da
bekler. Onayladıktan sonra AI aracına söyle, aynı çağrıyı tekrarlar. Cevap yoksa ödeme yok. İstek 1 saat, verilen onay
15 dakika geçerlidir ve her onay bir kez kullanılır. Bekleyen ödemeler için e-posta göndermeyiz: AI aracın söyler,
panelde de uyarı görünür. Onayı kapatmak da cüzdan imzası ister; kapalıyken sınır görev bütçesi ve zincirdeki izindir.

<a id="sellers"></a>

## Agent'ların kime öder

### Kendi kara listen

Ödemeyi alıp teslim etmeyen satıcı (zincirde kanıtlı) ceza puanı alır; puanlar tekrarlanırsa
24 saat, sonra 7 gün, sonra süresiz yasaklanır.

### Ortak itibar

Hesapların kara liste kanıtları birleştirilir. 30 gün içinde 10 farklı hesap aynı satıcıyı
bildirirse, satıcı incelenene kadar herkes için işaretlenir.

### Doğrulanmış satıcılar

Satıcılar alan adını ve ödeme adresini Allotr dizininde kanıtlayabilir; agent'ın ödemeden
önce satıcının doğrulanmış olup olmadığını görür. Varsayılan *açık* modda askıdaki ya da bildirilmiş satıcılar için ne
olacağını sen seçersin: uyar, onaya düşür (varsayılan) ya da engelle. *Doğrulanmış* modda agent'ların sadece
doğrulanmış satıcılara öder. İkisi de panelde **Ayarlar**'da.

<a id="calls"></a>

## Ücretli bir çağrı neyi yapamaz

### Güvenli istek

Ücretli çağrılar sadece herkese açık https adreslerine gider, yönlendirmeler izlenmez; böylece
ödeme imzası başka bir siteye aktarılamaz.

### Prompt injection

Satıcılardan gelen listeleme ve hata metinleri temizlenir; ödeme limitleri modelin kararına
bağlı değildir.

<a id="reverse"></a>

## Ödeme geri alınabilir mi?

Hayır. Ödeme zincire yazılınca kesindir. Satıcı parayı alıp teslim etmezse kara listen bunu
kaydeder; parayı geri istemek seninle satıcı arasındadır.

<div class="note">

Birden çok alt agent mı çalıştırıyorsun? [Pro](/tr/docs/pro) her birine ayrı pay, alışılmadık davranış uyarısı ve duraklatma ekler.

</div>
