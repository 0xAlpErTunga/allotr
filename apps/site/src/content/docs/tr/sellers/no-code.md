---
title: "Kodsuz satış"
description: "Zaten çalışan bir API'ye fiyat koy. Agent'lar çağrı başına öder; sunucun olduğu gibi kalır."
---

API'n anahtarla çalışıyorsa ona hiç dokunmadan satabilirsin. Agent'lar bizim verdiğimiz bir adresi çağırır; ödemeyi biz alır,
API'ni senin anahtarınla çağırır ve cevabı iletiriz. API'n düzgün cevap vermezse alıcıdan para alınmaz.

<ol class="flow">
<li data-from="Agent" data-to="Allotr"><span><code>https://senin-adin.allotrapis.com/weather</code> adresini çağırır ve fiyatı öder</span></li>
<li data-from="Allotr" data-to="API'n"><span>Ödemeyi kontrol eder, sonra API'ni anahtarınla çağırır</span></li>
<li data-from="API'n" data-to="Allotr"><span>JSON ile cevap verir</span></li>
<li data-from="Allotr" data-to="Cüzdanın"><span>Ödemeyi tahsil eder: fiyatın tamamı adresine gelir</span></li>
<li data-from="Allotr" data-to="Agent"><span>Cevabı makbuzla birlikte teslim eder</span></li>
</ol>

## API'n uygun mu?

| | |
|---|---|
| Metot | `GET` |
| Cevap | JSON, en fazla 1 MB, 12 saniye içinde, yönlendirme olmadan |
| Anahtar | Başlıkta (`Authorization: Bearer …` ya da adını senin verdiğin bir başlık) veya adreste (`?key=…`) |
| Uç nokta | En fazla 5; her birinde en fazla 10 girdi |
| Fiyat | Çağrı başına 0.01 ile 100 USDC arası |
| Adres | Https ile açılan, sana ait olduğunu kanıtlayabileceğin bir alan adında |

Bunlardan biri uymuyorsa [kendi sunucunu bağla](/tr/docs/sellers/server).

## Satışa çıkar

Önce bir ödeme adresi ve bir [ücret izni](/tr/docs/sellers#hesabını-kur) gerekir. Sonra panelde **Satıcı → Kodsuz satış**
sayfasını aç.

<ol class="steps">
<li>

### Adresin sana ait olduğunu göster

API'nin adresini yaz ve oraya bir kanıt bırak. Hesap numaranı panel doldurur.

<div class="tabs">
<div data-label="Dosyayla">

Panelin gösterdiği dosyayı, API'nin alan adında şu adrese koy:

```
https://api.example.com/.well-known/allotr.json
```

</div>
<div data-label="DNS kaydıyla">

Alan adını yönettiğin yere bir TXT kaydı ekle. Görünmesi birkaç dakika sürebilir.

```
_allotr.api.example.com   TXT   allotr-account=<hesap numaran>
```

</div>
</div>

Kanıtı yerinde bırak, çünkü günde bir kez kontrol ediyoruz. Kaybolursa satış, kanıt geri gelene kadar durur.

</li>
<li>

### API'nin anahtarını ver

Allotr için ayrı bir anahtar oluştur; böylece onu istediğin an kapatabilirsin. Şifreli saklarız ve yalnızca az önce kanıtladığın adrese
göndeririz. Panel onu bir daha gösteremez.

</li>
<li>

### Ne sattığını anlat

Her uç nokta için ne döndürdüğünü yaz, fiyat koy ve alıcının gönderebileceği girdileri listele. Agent'lar alıp almayacağına ve seni
nasıl çağıracağına bu metne bakarak karar verir; o yüzden somut yaz. API'nin ne cevap verdiğini görmek için **Dene**'ye bas.

Denemeden sonra [cevapların için birkaç kural](#rules) da öneririz. Her zaman doğru olmayanları kaldır.

</li>
<li>

### Yayımla

Adresin için bir ad seç, örneğin `senin-adin.allotrapis.com`. Sonradan değiştirilemez. [Satıcı Koşulları](/tr/seller-terms/)'nı bir
imzayla kabul et. Her yeni servisi satışa çıkmadan önce inceliyoruz; hesabında e-posta adresi varsa sana yazarız.

</li>
</ol>

Satışa çıkınca kendi AI aracınla satın almayı dene:

```
Allotr ile https://senin-adin.allotrapis.com/weather adresini çağır ve sonucu göster
```

## Alıcı ne zaman öder, ne zaman ödemez

| API'n | Alıcı öder mi? | Alıcıya giden |
|---|---|---|
| İçinde bilgi olan bir JSON ile cevap verir | Evet | Cevap ve makbuz |
| Boş cevap verir (`{}`, `[]`, `null` ya da yalnızca boş alanlar) | Hayır | Bu istek için bir şey bulunmadığını söyleyen bir not |
| Yalnızca bir hata mesajı döndürür | Hayır | Kısaysa senin hata mesajın |
| Kendi [kurallarından](#rules) birine uymaz | Hayır | Hangi alanın uymadığını söyleyen bir not |
| Girdinin yanlış olduğunu söyler (çoğu 4xx kodu) | Hayır | Kısa bir JSON ise senin hata mesajın |
| Anahtarını kabul etmez (401, 402, 403) | Hayır | “API kullanılabilir bir cevap vermedi” |
| Hata verir (5xx), yönlendirir ya da 12 saniyeyi aşar | Hayır | Aynısı ya da “çok uzun sürdü” |
| JSON dışında bir şeyle cevap verir | Hayır | Aynısı |

<div class="note">

**“Bulunamadı” da sattığın bir cevapsa bunu açıkça yaz.** Örneğin `{"results": [], "count": 0}` ya da `{"found": false}` döndür.
Böyle bir cevap boş sayılmaz ve alıcı onu öder.

</div>

İçinde veri olan her cevap ilk çağrıdan itibaren ücretlidir. Para alınmayan sonuçların, yani boş cevapların, hata mesajlarının ve
yanlış girdilerin ise bir sınırı var: bir cüzdan aynı API'den günde 50 kez böyle bir sonuç alırsa o API'yi ertesi güne kadar (UTC)
çağıramaz. Ödediği her cevap bu sınırı 10 artırır. Böylece kimse, yalnızca “sonuç yok” bilgisini öğrenmek için bütün gün bedava
sorgu yapamaz.

Nadiren de olsa API'n işi yapar ama ardından ödeme başarısız olur. Bu durumda alıcı cevabı alamaz, sana da o çağrının ücreti gelmez.

<a id="rules"></a>

## Cevapların için kurallar

Bir uç noktayı denediğinde, API'nin verdiği cevaba bakıp birkaç basit kural öneririz. Örneğin:

- cevapta sorulan şehrin adı geçiyor
- `updated` en fazla 1 saat önceye ait
- `temp` -130 ile 350 arasında
- `wind.speed` boş değil

Hangilerinin kalacağına sen karar verirsin. Her cevapta, alıcı ödemeden önce bunlara bakarız. Cevap birine uymuyorsa alıcıya gitmez,
alıcı da para ödemez; hangi alanın uymadığını panelde görürsün. Bu cevaplar da para alınmayan diğer sonuçlarla aynı günlük sınıra sayılır.

İlk on satışta yalnızca izleriz. Bu cevaplardan biri bir kurala uymazsa kural her zaman doğru değilmiş demektir, onu kaldırırız. Sonrasında
alıcılar kurallarını servisinin sayfasında görebilir. Kurallar karışıklıkları ve eskimiş verileri yakalar; bir değerin doğru olup
olmadığını ise anlayamaz.

## Ne kadar tutar

Her satışın %2'sini ve tahsilat ücretini ödersin. Tahsilat ücreti ağ masrafını karşılar, en az 0.001 USDC'dir. 0.05 USDC'lik tek
bir çağrı için:

| | |
|---|---|
| Alıcının ödediği ve sana gelen | 0.05 USDC |
| Allotr payı, %2 | 0.001 USDC |
| Tahsilat ücreti, yaklaşık | 0.0016 USDC |
| **Sana kalan, yaklaşık** | **0.0474 USDC** |

Fiyatın tamamı adresine gelir. İki ücret de sonradan ücret izninden çekilir. Satış yoksa ücret de yok.

<div class="note">

Ücret iznin bir satışın ücretini karşılayabilmeli. Pahalı bir şey satıyorsan günlük limiti daha yüksek tut: 100 USDC'lik bir
çağrının %2'si tek başına 2 USDC eder. Limit düşükse panel seni uyarır.

</div>

## Değiştir, duraklat ya da bitir

- **Fiyat:** panelde bir imzayla değiştir. Bir dakika içinde geçerli olur.
- **Diğer her şey,** örneğin bir uç nokta ya da açıklama: yeniden inceleriz, satış da inceleme bitene kadar bekler.
- **Anahtar:** yenisi eskisinin yerine geçmeden önce API'nde denenir.
- **Duraklat** satışı, sen yeniden başlatana kadar durdurur. **Sil** anahtarını da siler. Adres adı sende kalır.
- **Adresine uyarı koyarsak** uyarıyı paneldeki **Kodsuz satış** sayfasında görürsün; hesabında e-posta adresi varsa sana ayrıca yazarız. Ne olduğunu anlatıp **İtiraz et**'e bas, sonucu e-postayla bildiririz.

## Ne satılamaz

Kumar, bahis ve tahmin piyasaları, yetişkin içeriği, başkalarının verisi ya da içeriği ve yasa dışı olan her şey. Tam liste
[Satıcı Koşulları](/tr/seller-terms/)'nda. Bu yasak yalnızca servisini nasıl anlattığını değil, API'nin verdiği cevapları da kapsar.

## Anahtarım güvende mi?

- Şifreli saklanır ve yalnızca kanıtladığın adrese gönderilir.
- Yönlendirmeler izlenmez; anahtar başka bir siteye gidemez.
- API'nin cevabında anahtarın geçiyorsa o cevap iletilmez.
- Alıcılar neyi çağıracağımızı seçemez: yalnızca senin uç noktaların ve listelediğin girdiler kullanılabilir.
