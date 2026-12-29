---
title: "Gizlilik Politikası"
description: "Allotr'un hangi bilgileri neden topladığı, kimlerin işlediği ve bu konuda neler yapabileceğin."
---

Yürürlük tarihi: 28 Aralık 2026

Bu politika, allotr.xyz'i, app.allotr.xyz'deki Allotr panelini ve MCP hizmetini, facilitator.allotr.xyz'deki facilitator'ı ve
bunların test ağı sürümlerini kullandığında Allotr'un ("biz") hangi bilgileri neden topladığını ve bu konuda neler
yapabileceğini anlatır.

## Kısaca

- Allotr'u adını vermeden kullanabilirsin. Hesap için bir e-posta adresi, Google girişi ya da bir cüzdan yeterli.
- Paran kendi cüzdanında kalır. Verdiğin izinleri ve agent'larının yaptığı ödemeleri görürüz; hem herkese açık bir blokzincirde
  oldukları hem de limitlerini uygulamak için gerekli oldukları için.
- Verilerini satmayız ve reklam için kullanmayız.
- Blokzincir işlemleri herkese açık ve kalıcıdır. Biz dahil kimse onları silemez.

## Ne topluyoruz

**Hesap.** E-posta adresin (e-posta ya da Google ile girersen), Google hesap kimliğin (Google girişi kullanırsan), bağladığın
cüzdan adresleri ve sıraları, hesabın açılış zamanı ve Kullanım Koşulları'nı kabul kaydın (sürüm, zaman, yöntem; cüzdanla
açtıysan imzaladığın mesaj ve imza). Google şifreni, cüzdanının özel anahtarını ya da kurtarma ifadesini
almayız ve asla istemeyiz.

**Giriş.** E-postayla gönderdiğimiz tek kullanımlık kodlar (kodun kendisini değil, ondan geri elde edilemeyecek şekilde türetilmiş bir karşılığını en fazla 10 dakika saklarız), tarayıcı
oturumları (geri elde edilemeyecek şekilde saklanan rastgele bir kimlik ve bitiş zamanı) ve yeni bir tarayıcıdan girildiğinde seni uyarabilmek için
giriş yaptığın her tarayıcıya verilen rastgele bir kimlik.

**Agent hizmeti.** Her hesap için bir orkestratör cüzdanı oluştururuz; özel anahtarı şifreli saklanır ve yalnızca verdiğin
izinlerin içinde ödeme yapmak için kullanılır. Görevlerini ve bütçelerini, yapay zekâ aracının seçtiği alt agent adlarını, ödeme
onaylarını ve kararlarını, uyarıları, ayarlarını, agent'larının ödeme yaptığı siteleri ve tutarları (URL, alıcı adresi, işlem
kimliği), yüklemeleri ve iadeleri saklarız. Yapay zekâ aracının Allotr'a gönderdiği istekler görev başlıkları ve URL'ler
içerebilir; lütfen bunlara kişisel veri yazma.

**Yapay zekâ aracı bağlantıları.** Bir yapay zekâ aracının kaydettiği ad ve yönlendirme adresi (örneğin "Claude") ve erişim
jetonları (geri elde edilemeyecek şekilde).

**Satıcılar.** API anahtarları (geri elde edilemeyecek şekilde), ödeme adresleri, ücret izinleri, tahsilatlar ve ücretleri, ücret çekimleri, web kancası
adresleri ve şifreli imza anahtarları, gönderim denemeleri ve satıcı dizini kayıtları (alan adı, ödeme adresleri, itiraz metni).

**Hazır bir API'yi satmak.** Bir API'yi kodunu değiştirmeden satarsan: adresi, alan adını kontrol ettiğinin kanıtı, ilanın (ad,
açıklama, uç noktalar, fiyatlar, girdiler), imzaladığın beyanlar, incelememiz ve notları, API anahtarın (şifreli; panel tekrar
gösteremez) ve gün başına ödenmiş çağrıların sayısı ve toplamı ile ödenmemiş cevapların sayısı.

**Böyle bir API'den satın almak.** İsteğin girdileri ve cevap sunucularımızın belleğinden geçer, saklanmaz. Satılan cevaplar,
burada satılamayan bir şeye işaret eden kelimeler için otomatik taranır; eşleşme olursa cevabı değil, yalnızca uç noktayı, kelimeyi ve zamanı saklarız. Satıcının API'si girdileri
alır; IP adresini ya da cüzdan adresini almaz (ödemenin kendisini herkese açık blokzincirde görebilir). Kayıtlarımızda uç nokta, sonuç, zaman ve işlem kimliği bulunabilir.

**Ortak itibar.** Bir agent'ın satıcıya ödemesi zincirde kanıtlandığı hâlde satıcı teslim etmezse, o satıcının alan adına ya da
adresine hesap başına bir işaret kaydedilir. Satıcı ancak birden çok farklı hesap bildirirse işaretlenir; hangi hesapların
bildirdiği kimseye gösterilmez.

**Sorun bildirimleri.** Bir ödemeyi bildirirsen, bildirimin konusunu (girdileriyle birlikte adres, tutar, zaman ve işlem kimliği),
seçtiğin nedeni ve yazdıklarını en fazla bir yıl saklarız. Satıcıya kimin bildirdiği söylenmez.

**Pro abonelik.** Aboneliğin izni, durumu, dönemi ve ödeme işlemleri.

**Teknik veriler.** Sunucularımız hız sınırı ve kötüye kullanımı önlemek için IP adresini görür; hesabınla birlikte saklanmaz.
Hizmet her yerde sunulmadığı için adresin ülkesine de kendi sunucumuzda bakarız; hesabınla birlikte yalnızca son ziyaretinin ülke
kodunu ve zamanını tutarız. Ülke verisi: [IP Geolocation by DB-IP](https://db-ip.com).
Hata kayıtları ve bir sorunu incelemek için açtığımızda erişim kaydı (adres, durum, tarayıcı türü) barındırma sağlayıcımızda
sınırlı süre tutulur.

**Çerezler.** Yalnızca hizmetin ihtiyaç duydukları: `allotr_session` (oturum), `allotr_device` (daha önce giriş yaptığın bir
tarayıcıyı tanımak, en fazla 400 gün), `allotr_lang` (dilin), `allotr_code` (giriş kodu isteyen tarayıcı, en fazla 2 gün),
`allotr_invite` (açtığın davet bağlantısı, en fazla 30 gün) ve Google girişi sırasında kısa ömürlü çerezler. Analiz ya da
reklam çerezi yok. allotr.xyz sitesi çerez kullanmaz.

**Site ziyaretleri.** allotr.xyz ziyaretlerini Cloudflare Web Analytics ile sayıyoruz: açtığın sayfa, seni yönlendiren sayfa,
ülken, tarayıcı ve cihaz türün, sayfanın ne kadar hızlı yüklendiği. Çerez kullanmaz, seni siteler ya da ziyaretler arasında
takip etmez; biz yalnızca toplamları görürüz.

## Neden kullanıyoruz

İstediğin hizmeti sunmak için (giriş, limitleri uygulamak, satıcılara ödeme, iadeler, ücret tahsilatı), hizmeti güvende tutmak
için (hız sınırları, dolandırıcılık ve kötüye kullanımın önlenmesi, ortak itibar ağı), hizmetin gerektirdiği e-postaları
göndermek için (giriş kodları, güvenlik bildirimleri, onaylar, abonelik ve satıcı bildirimleri; pazarlama e-postası yok) ve
yasal yükümlülükleri yerine getirmek için.

## Başka kimler işliyor

- **Fly.io** hizmeti barındırır (sunucular Frankfurt, Almanya'da).
- **Cloudflare** web sitesini ve DNS'i sunar, site ziyaretlerini sayar (Web Analytics), şifreli sunucu dışı yedeklerimizi saklar.
- **Resend** e-postalarımızı gönderir.
- **Google**, Google girişini seçersen.
- **Blokzincir RPC sağlayıcıları** (şu an Alchemy, yedek olarak Base'in herkese açık adresi) okuma ve işlemlerimizi iletir;
  zaten herkese açık olan cüzdan adreslerini ve işlemleri görürler.
- **Coinbase Developer Platform**: yapay zekâ aracın hizmet aradığında arama kelimeleri Coinbase'in herkese açık x402 hizmet
  kataloğuna gönderilir.
- **Agent'larının ödeme yaptığı satıcılar** ödemeyi ve yapay zekâ aracının onlara gönderdiği isteği alır. Bizden bağımsızdırlar;
  kendi politikaları geçerlidir.

Bunların bir kısmı senin ülkenin, AB'nin de dışında. Yasanın gerektirdiği yerlerde bu aktarımlar Avrupa Komisyonu'nun standart sözleşme maddeleri gibi güvencelerle yapılır.

## Ne kadar saklıyoruz

Hesap verileri hesap var olduğu sürece. Ödeme geçmişi, tahsilatlar ve ücretler, muhasebe ve itirazlar için işlemden sonra 5 yıl.
Giriş kodları 10 dakika; oturumlar en fazla 90 gün; kullanılmayan yapay zekâ aracı kayıtları 30 gün; web kancası gönderimleri 30 gün.
Yedekler: sunucuda yaklaşık bir hafta, şifreli sunucu dışı kopyalar 30 gün. Blokzincirdeki kayıtlar orada sonsuza kadar
kalır. Sattığın bir API'yi ya da hesabını sildiğinde, yalnızca satışı biz durdurduysak ya da tanıtım oranı kullanıldıysa,
alan adının ve ödeme adresinin şifreleme özetini (hash) en fazla 2 yıl saklarız; böylece baştan başlayarak ikisi de aşılamaz.

## Seçeneklerin ve hakların

Panelden istediğin zaman e-postanı değiştirebilir, cüzdanları kaldırabilir (sonuncusu hariç), yapay zekâ araçlarının bağlantısını
kesebilir, tüm tarayıcılardan çıkış yapabilir, izinleri iptal edebilir ve tamponunu iade alabilirsin. Hesabını da panelin Hesap
sayfasından silebilirsin; silme bağlı bir cüzdanın imzasıyla (hesapta cüzdan yoksa e-postana gelen kodla) onaylanır ve önce agent
cüzdanının boş olması gerekir. Silme e-postanı, cüzdan bağlantılarını, oturumlarını, yapay zekâ aracı bağlantılarını, ayarlarını
ve satıcı bilgilerini kaldırır. Ödeme kayıtları yukarıdaki süre boyunca, seninle ilişkilendiren hiçbir bilgi olmadan saklanır.
Hesap silmek blokzincir kayıtlarını silmez ve izinlerini iptal etmez: onları Cüzdan sayfasından iptal et. Verilerinin bir
kopyası için hello@allotr.xyz adresine yaz. Yaşadığın yere göre başka hakların da olabilir (erişim, düzeltme, silme, itiraz, taşıma, veri koruma kurumuna şikâyet;
örneğin KVKK ya da AB GDPR kapsamında). Taleplere 30 gün içinde yanıt veririz.

## Güvenlik

Gizli bilgiler ya geri elde edilemeyecek şekilde ya da şifreli saklanır; orkestratör anahtarları veritabanından ayrı tutulan bir anahtarla şifrelenir;
sunucudan çıkan yedekler sunucuda bulunmayan bir anahtarla şifrelenir. Güvenlik sorunlarını security@allotr.xyz adresine bildir.

## Çocuklar

Allotr 18 yaşından küçükler için değildir.

## Değişiklikler

Değişiklikleri burada yayınlarız; önemli olanları yürürlüğe girmeden önce hesap sahiplerine e-postayla bildiririz.

## İletişim

Allotr · hello@allotr.xyz · güvenlik sorunları: security@allotr.xyz
