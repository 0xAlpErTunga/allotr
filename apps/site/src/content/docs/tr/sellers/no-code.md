---
title: "Kodsuz satış"
description: "Zaten çalışan bir API'ye fiyat koy. Agent'lar çağrı başına öder; sunucun olduğu gibi kalır."
---

API'n anahtarla çalışıyorsa ona hiç dokunmadan satabilirsin. Agent'lar bizim verdiğimiz bir adresi çağırır; ödemeyi biz alır,
API'ni senin anahtarınla çağırır ve cevabı iletiriz. API'n düzgün cevap vermezse kimse ödemez.

<ol class="flow">
<li data-from="Agent" data-to="Allotr"><span><code>https://senin-adin.allotrapis.com/weather</code> adresini çağırır ve fiyatı öder</span></li>
<li data-from="Allotr" data-to="API'n"><span>Ödemeyi kontrol eder, sonra API'ni anahtarınla çağırır</span></li>
<li data-from="API'n" data-to="Allotr"><span>JSON ile cevap verir</span></li>
<li data-from="Allotr" data-to="Cüzdanın"><span>Ödemeyi tahsil eder: fiyatın tamamı adresine gelir</span></li>
<li data-from="Allotr" data-to="Agent"><span>Cevabı makbuzla teslim eder</span></li>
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

Bunlardan biri uymuyorsa [kendi sunucunu bağla](/tr/docs/sellers#sunucunu-bağla).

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

Kanıtı yerinde bırak, çünkü günde bir kez kontrol ediyoruz. Kaybolursa satış, geri gelene kadar durur.

</li>
<li>

### API'nin anahtarını ver

Allotr için ayrı bir anahtar aç; böylece onu istediğin an kapatabilirsin. Şifreli saklarız ve yalnızca az önce kanıtladığın adrese
göndeririz. Panel onu bir daha gösteremez.

</li>
<li>

### Ne sattığını anlat

Her uç nokta için ne döndürdüğünü yaz, fiyat koy ve alıcının gönderebileceği girdileri sırala. Agent'lar alıp almayacağına ve seni
nasıl çağıracağına bu metne bakarak karar verir; o yüzden somut yaz. API'nin ne cevap verdiğini görmek için **Dene**'ye bas.

</li>
<li>

### Yayımla

Adresin için bir ad seç, örneğin `senin-adin.allotrapis.com`. Sonradan değiştirilemez. [Satıcı Koşulları](/tr/seller-terms/)'nı bir
imzayla kabul et. Her yeni servisi satışa çıkmadan önce inceliyoruz; hesabında e-posta adresi varsa sana yazarız.

</li>
</ol>

Satışa çıkınca kendi AI aracına satın aldır:

```
Allotr ile https://senin-adin.allotrapis.com/weather adresini çağır ve sonucu göster
```

## Alıcı ne zaman öder, ne zaman ödemez

| API'n | Alıcı öder mi? | Alıcıya giden |
|---|---|---|
| JSON ile cevap verir | Evet | Cevap ve makbuz |
| Girdinin yanlış olduğunu söyler (çoğu 4xx kodu) | Hayır | Kısa bir JSON ise senin hata mesajın |
| Anahtarını kabul etmez (401, 402, 403) | Hayır | “API kullanılabilir bir cevap vermedi” |
| Hata verir (5xx), yönlendirir ya da 12 saniyeyi aşar | Hayır | Aynısı ya da “çok uzun sürdü” |
| JSON dışında bir şeyle cevap verir | Hayır | Aynısı |

<div class="note care">

**Boş cevap da bir cevaptır.** Cevabın JSON olup olmadığına bakarız, ne dediğine değil. Bir istek için verecek bir şeyin yoksa 404
gibi bir hata koduyla cevap ver ki alıcı `{}` için para ödemesin.

</div>

Nadiren API'n işi yapar ama ardından ödeme başarısız olur. Alıcı cevabı almaz, o çağrının ücreti de gelmez.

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

Ücret iznin bir satışın ücretini karşılayabilmeli. Pahalı bir şey satıyorsan günlük limiti daha yüksek ver: 100 USDC'lik bir
çağrının %2'si tek başına 2 USDC eder. Limit düşükse panel sana söyler.

</div>

## Değiştir, duraklat ya da bitir

- **Fiyat:** panelde bir imzayla değiştir. Bir dakika içinde geçerli olur.
- **Diğer her şey,** örneğin bir uç nokta ya da açıklama: yeniden inceleriz ve satış o zamana kadar bekler.
- **Anahtar:** yenisi eskisinin yerine geçmeden önce API'nde denenir.
- **Duraklat** satışı, sen yeniden başlatana kadar durdurur. **Sil** anahtarını da siler. Adres adı senin kalır.

## Ne satılamaz

Kumar, bahis ve tahmin piyasaları, yetişkin içeriği, başkalarının verisi ya da içeriği ve yasa dışı olan her şey. Tam liste
[Satıcı Koşulları](/tr/seller-terms/)'nda. Yalnızca nasıl anlattığın değil, API'nin ne cevap verdiği de buna girer.

## Anahtarım güvende mi?

- Şifreli saklanır ve yalnızca kanıtladığın adrese gönderilir.
- Yönlendirmeler izlenmez; anahtar başka bir siteye gidemez.
- API'nin cevabında anahtarın geçiyorsa o cevap iletilmez.
- Alıcılar neyi çağıracağımızı seçemez: yalnızca senin uç noktaların ve sıraladığın girdiler geçer.
