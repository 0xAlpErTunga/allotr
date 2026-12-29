---
title: "Sorun giderme"
description: "Sık görülen mesajlar ne demek, ne yapmalı ve panel olmadan bir izin nasıl durdurulur."
---

Sorunların çoğu birkaç nedenden kaynaklanır: bekleyen bir onay, dolmuş bir limit ya da tarayıcının göremediği bir cüzdan.
Gördüğün mesajı ya da belirtiyi aşağıda bul. Burada yoksa görev numarasını ve saati de belirterek
[hello@allotr.xyz](mailto:hello@allotr.xyz) adresine yaz.

Hizmetlerin şu anki durumu: [app.allotr.xyz/status](https://app.allotr.xyz/status).

---

## AI aracındaki mesajlar

Bu mesajlar AI aracına İngilizce gider; aracın sana kendi cümlesiyle aktarabilir.

**`APPROVAL REQUIRED (#…)`**<br>
Ödeme onay eşiğini aşıyor ya da o alt agent duraklatılmış. Hiçbir şey ödenmedi. Panelde **Etkinlik → Onaylar**'ı aç, cüzdanınla
onayla, sonra AI aracına onayladığını söyle.

**`the grant limit isn't enough`**<br>
Bugünkü ya da toplam limit dolmuş veya izin bitmiş. **Cüzdan** sayfasına bak: günlük limitin yenilenmesini bekle ya da yeni bir
limit ver. Cüzdanında yeterli USDC de olmalı.

**`the task budget can be at most …`**<br>
Bir görevin bütçesi en fazla 5 USDC olabilir. Daha küçük bir bütçe ver ya da işi birkaç göreve böl.

**`…'s share is insufficient`**<br>
Alt agent payını bitirmiş. AI aracından ona daha büyük bir pay vermesini iste ya da yeni bir görev başlat.

**`no open task: #…`**<br>
Görev kapanmış: AI aracın kapatmış ya da 24 saat hiç kullanılmamış. AI aracından yeni bir görev başlatmasını iste.

**`… pending`, `don't retry this call`**<br>
Ödeme imzalandı ama satıcı onaylamadı. Çağrıyı tekrarlatma: yaklaşık 2 dakika sonra zincirden kontrol ederiz, para hareket
etmediyse tutar bütçeye geri döner.

**`no payment made`, `rejected by policy`**<br>
Satıcı başka bir ağ ya da token istiyor, kara listende ya da ayarların izin vermiyor. Hangisi olduğu mesajın devamında yazar.
Satıcı kuralları **Ayarlar**'da.

**`isn't in the verified seller directory`**<br>
Tek başına yalnızca bilgi amaçlıdır: satıcı alan adını ve adresini kanıtlamamış, yine de ödeme yapılabilir. Mesajda
`verified seller mode is on` yazıyorsa ödeme yapılmadı, çünkü yalnızca doğrulanmış satıcılara ödenmesini seçmişsin. Bunu
**Ayarlar**'dan değiştirebilirsin.

**`unusual behavior … paused`**<br>
Bir alt agent payını tekrar tekrar aşmaya çalışmış, tahsil edilmeyen birkaç ödemesi olmuş ya da şüpheli bir satıcıya ödemeye
kalkmış. **Etkinlik → Onaylar**'a bak ve alt agent'ı oradan imzanla devam ettir.

---

## AI aracını bağlarken

- **Araç bağlanamıyor ya da "bulunamadı" diyor.** Adresi kontrol et: `https://app.allotr.xyz/mcp`; sonunda nokta, eğik çizgi ya
  da boşluk olmasın.
- **Giriş sayfası açılmıyor.** Girişi AI aracından başlat. Her aracın adımları [AI aracını bağla](/tr/docs/agents/connect) sayfasında.
- **Sayfa yanlış hesabı ya da cüzdanı gösteriyor.** Bağlantı sayfasında "Başka bir Allotr hesabı kullan"ı seç. Birden çok bağlı
  cüzdanın varsa imzalayacak olanı seç.
- **Çalışıyordu, sonra durdu.** 30 gün kullanılmayan bağlantının süresi dolar. AI aracından yeniden giriş yap.
- **Araçlar sohbette görünmüyor.** Bazı uygulamalar araçları sadece yeni sohbette yükler, bazılarında da her sohbette ayrıca açman
  gerekir.

---

## Giriş ve cüzdanlar

- **"Tarayıcıda kripto cüzdanı eklentisi bulunamadı".** Panel tarayıcıda bir cüzdan arar. Bir eklenti kur ya da paneli telefonda
  cüzdan uygulamasının içindeki tarayıcıda aç.
- **Giriş kodu kabul edilmiyor.** Kod 10 dakika geçerlidir ve sadece istendiği tarayıcıda çalışır. 5 yanlış denemeden sonra yeni bir kod iste.
  Saatte 5 kod isteyebilirsin.
- **Panel başka bir cüzdan istiyor.** İmza sadece hesabına bağlı cüzdanlardan kabul edilir; bir izni durdurmak için de izni veren
  cüzdan gerekir. Cüzdanında o hesabı seçip yeniden dene.
- **Cüzdanım imzada uyarı gösteriyor.** Sitenin `app.allotr.xyz`, harcama yetkisi verdiğin adresin de
  [SpendController adresi](/tr/docs/spend-controller) olduğunu kontrol et.
- **Cüzdanıma erişimi kaybettim.** Hesapta başka bir bağlı cüzdan ya da e-posta varsa yine giriş yapabilirsin. Cüzdanı ya da
  anahtarlarını biz kurtaramayız.

---

## Para

- **Günlük limitim doldu ama daha az harcadım.** Limitten, agent cüzdanına geçen paranın tamamı düşer. Harcanmayan kısım orada bekler ve önce
  o kullanılır.
- **"Cüzdanın şu an … ödeyebilir" limitten az.** Cüzdan sayfası cüzdanının gerçekten karşılayabileceği tutarı gösterir: limitin, USDC
  bakiyen ve verdiğin harcama onayından hangisi en düşükse o. USDC ekle ya da yeni bir limit ver.
- **Geri çek çalışmıyor.** Para 24 saatte bir geri çekilebilir; açık görev ya da sonucu beklenen bir ödeme varken çekilemez. AI
  aracından görevi bitirmesini iste, birkaç dakika bekleyip yeniden dene. 24 saat hiç kullanılmazsa para kendiliğinden döner.
- **İade beklediğimden az.** Ödenmemiş kullanım ücreti düşülür; son iadeden beri 0.01 USDC'den az ücret ödediysen aradaki fark da
  düşülür. Bkz. [Ücretler](/tr/docs/agents/fees).
- **"İzin gönderildi ama henüz onaylanmadı".** İşlem bağlantısını aç, bir dakika sonra sayfayı yenile. Aynı limiti ikinci kez verme.
- **Satıcı parayı aldı ama bir şey göndermedi.** Ödemeyi geri alamayız. Satıcı kara listende ceza puanı alır; iki puandan sonra
  agent'ların bir süre ona ödemez.

---

<a id="countries"></a>

## Ülkeler

Allotr, kriptoyla ödemenin yasak olduğu ya da yaptırım altındaki şu ülkelerde kullanılamaz:

Afganistan, Bangladeş, Cezayir, Çin (anakara), Endonezya, Etiyopya, Fas, Irak, İran, Kazakistan, Kuzey Kore, Küba,
Mısır, Nepal, Rusya, Tayland, Tunus, Türkiye, Vietnam.

Buralardan hesap açılamaz, AI aracı bağlanamaz, limit verilemez, satışa başlanamaz ve agent'lar ödeme yapamaz. Var olan
bir hesaba her zaman girip limitleri durdurabilir, paranı geri alabilir ve hesabı silebilirsin.

Ülkeyi IP adresinden anlarız. Agent ödemelerinde, hesabınla paneli en son açtığın ülkeye bakarız; seyahat ettiysen ya da
VPN kullandıysan dönünce paneli bir kez yeniden aç. Satıcı anahtarları bir hafta daha çalışır.

Uluslararası yaptırım listelerindeki cüzdanlarla da çalışmayız.

---

## Bir izni biz olmadan durdurmak

Sözleşmenin panelimize ya da sunucularımıza ihtiyacı yok. İzni veren cüzdan ve gas için Base'de biraz ETH yeterli. İki yolu var:

**Tek bir izni iptal et**

1. İznin numarasını bul: onu oluşturan işlemi [Basescan](https://basescan.org)'de aç, kayıtlarda (Logs) `GrantCreated`'a bak. İlk
   değer `grantId`'dir.
2. [SpendController sözleşmesini](https://basescan.org/address/0x87e38D6913BbC0597726bc9761687249EB857d7f#writeContract) aç,
   cüzdanını bağla ve bu numarayla `revoke`'u çağır.

**Bütün izinlerini birden durdur**

SpendController sözleşmesinin USDC harcama onayını (allowance) 0 yap; bunu cüzdanındaki token onayları listesinden ya da
Basescan'den yapabilirsin. Ondan sonra hiçbir izin cüzdanından para alamaz. İzinler yine de kayıtlı kalır: panelden yeni bir limit
verirsen harcama onayı, iptal etmediğin bütün izinleri de kapsayacak şekilde yeniden yükselir.

Bu iki adım, agent cüzdanında duran parayı etkilemez. O para **Geri çek** ile ya da 24 saat hiç kullanılmayınca kendiliğinden döner.
