---
title: "Gizlilik Politikası"
description: "Allotr'un hangi bilgileri neden topladığı, kimlerin işlediği ve bu konuda neler yapabileceğin."
---

Yürürlük tarihi: 9 Aralık 2026

Bu politika, allotr.xyz'i, app.allotr.xyz'deki Allotr panelini ve MCP hizmetini, facilitator.allotr.xyz'deki facilitator'ı ve
bunların test ağı sürümlerini kullandığında Allotr'un ("biz") hangi bilgileri neden topladığını ve bu konuda neler
yapabileceğini anlatır.

## Kısaca

- Allotr'u adını vermeden kullanabilirsin. Hesap için bir e-posta adresi, Google girişi ya da bir cüzdan yeterli.
- Paran kendi cüzdanında kalır. Verdiğin grant'ları ve ajanlarının yaptığı ödemeleri görürüz; hem herkese açık bir blokzincirde
  oldukları hem de limitlerini uygulamak için gerekli oldukları için.
- Verilerini satmayız ve reklam için kullanmayız.
- Blokzincir işlemleri herkese açık ve kalıcıdır. Biz dahil kimse onları silemez.

## Ne topluyoruz

**Hesap.** E-posta adresin (e-posta ya da Google ile girersen), Google hesap kimliğin (Google girişi kullanırsan), bağladığın
cüzdan adresleri ve sıraları, hesabın açılış zamanı. Google şifreni, cüzdanının özel anahtarını ya da kurtarma ifadesini
almayız ve asla istemeyiz.

**Giriş.** E-postayla gönderdiğimiz tek kullanımlık kodlar (kodun kendisini değil, ondan geri elde edilemeyecek şekilde türetilmiş bir karşılığını en fazla 10 dakika saklarız), tarayıcı
oturumları (geri elde edilemeyecek şekilde saklanan rastgele bir kimlik ve bitiş zamanı) ve yeni bir tarayıcıdan girildiğinde seni uyarabilmek için
giriş yaptığın her tarayıcıya verilen rastgele bir kimlik.

**Ajan hizmeti.** Her hesap için bir orkestratör cüzdanı oluştururuz; özel anahtarı şifreli saklanır ve yalnızca verdiğin
grant'ların içinde ödeme yapmak için kullanılır. Görevlerini ve bütçelerini, yapay zekâ aracının seçtiği alt ajan adlarını, ödeme
onaylarını ve kararlarını, uyarıları, ayarlarını, ajanlarının ödeme yaptığı siteleri ve tutarları (URL, alıcı adresi, işlem
kimliği), bakiye yüklemelerini ve iadeleri saklarız. Yapay zekâ aracının Allotr'a gönderdiği istekler görev başlıkları ve URL'ler
içerebilir; lütfen bunlara kişisel veri yazma.

**Yapay zekâ aracı bağlantıları.** Bir yapay zekâ aracının kaydettiği ad ve yönlendirme adresi (örneğin "Claude") ve erişim
jetonları (geri elde edilemeyecek şekilde).

**Satıcılar.** API anahtarları (geri elde edilemeyecek şekilde), ödeme adresleri, ücret grant'ları, ödemeler ve ücretleri, tahsilatlar, webhook
adresleri ve şifreli imza anahtarları, gönderim denemeleri ve satıcı dizini kayıtları (alan adı, ödeme adresleri, itiraz metni).

**Ortak itibar.** Bir ajanın satıcıya ödemesi zincirde kanıtlandığı hâlde satıcı teslim etmezse, o satıcının alan adına ya da
adresine hesap başına bir işaret kaydedilir. Satıcı ancak birden çok farklı hesap bildirirse işaretlenir; hangi hesapların
bildirdiği kimseye gösterilmez.

**Pro abonelik.** Aboneliğin grant'ı, durumu, dönemi ve ödeme işlemleri.

**Teknik veriler.** Sunucularımız hız sınırı ve kötüye kullanımı önlemek için IP adresini görür; hesabınla birlikte saklanmaz.
Hata kayıtları ve bir sorunu incelemek için açtığımızda erişim kaydı (adres, durum, tarayıcı türü) barındırma sağlayıcımızda
sınırlı süre tutulur.

**Çerezler.** Yalnızca hizmetin ihtiyaç duydukları: `allotr_session` (oturum), `allotr_device` (daha önce giriş yaptığın bir
tarayıcıyı tanımak, en fazla 400 gün), `allotr_lang` (dilin) ve Google girişi sırasında kısa ömürlü çerezler. Analiz ya da
reklam çerezi yok. allotr.xyz sitesi çerez kullanmaz.

## Neden kullanıyoruz

İstediğin hizmeti sunmak için (giriş, limitleri uygulamak, satıcılara ödeme, iadeler, ücret tahsilatı), hizmeti güvende tutmak
için (hız sınırları, dolandırıcılık ve kötüye kullanımın önlenmesi, ortak itibar ağı), hizmetin gerektirdiği e-postaları
göndermek için (giriş kodları, güvenlik bildirimleri, onaylar, abonelik ve satıcı bildirimleri; pazarlama e-postası yok) ve
yasal yükümlülükleri yerine getirmek için.

## Başka kimler işliyor

- **Fly.io** hizmeti barındırır (sunucular Frankfurt, Almanya'da).
- **Cloudflare** web sitesini ve DNS'i sunar, şifreli sunucu dışı yedeklerimizi saklar.
- **Resend** e-postalarımızı gönderir.
- **Google**, Google girişini seçersen.
- **Blokzincir RPC sağlayıcıları** (şu an Alchemy, yedek olarak Base'in herkese açık adresi) okuma ve işlemlerimizi iletir;
  zaten herkese açık olan cüzdan adreslerini ve işlemleri görürler.
- **Coinbase Developer Platform**: yapay zekâ aracın hizmet aradığında arama kelimeleri Coinbase'in herkese açık x402 hizmet
  kataloğuna gönderilir.
- **Ajanlarının ödeme yaptığı satıcılar** ödemeyi ve yapay zekâ aracının onlara gönderdiği isteği alır. Bizden bağımsızdırlar;
  kendi politikaları geçerlidir.

Bunların bir kısmı senin ülkenin, AB'nin de dışında. Yasanın gerektirdiği yerlerde bu aktarımlar Avrupa Komisyonu'nun standart sözleşme maddeleri gibi güvencelerle yapılır.

## Ne kadar saklıyoruz

Hesap verileri hesap var olduğu sürece. Ödeme geçmişi, ödemeler ve ücretler, muhasebe ve itirazlar için işlemden sonra 5 yıl.
Giriş kodları 10 dakika; oturumlar en fazla 90 gün; kullanılmayan yapay zekâ aracı kayıtları 30 gün; webhook gönderimleri 30 gün.
Yedekler: sunucuda yaklaşık bir hafta, şifreli sunucu dışı kopyalar 30 gün. Blokzincirdeki kayıtlar orada sonsuza kadar
kalır.

## Seçeneklerin ve hakların

Panelden istediğin zaman e-postanı değiştirebilir, cüzdanları kaldırabilir (sonuncusu hariç), yapay zekâ araçlarının bağlantısını
kesebilir, tüm tarayıcılardan çıkış yapabilir, grant'ları iptal edebilir ve tamponunu iade alabilirsin. Hesabını da panelin Hesap
sayfasından silebilirsin; silme bağlı bir cüzdanın imzasıyla (hesapta cüzdan yoksa e-postana gelen kodla) onaylanır ve önce agent
cüzdanının boş olması gerekir. Silme e-postanı, cüzdan bağlantılarını, oturumlarını, yapay zekâ aracı bağlantılarını, ayarlarını
ve satıcı bilgilerini kaldırır. Ödeme kayıtları yukarıdaki süre boyunca, seninle ilişkilendiren hiçbir bilgi olmadan saklanır.
Hesap silmek blokzincir kayıtlarını silmez ve grant'larını iptal etmez: onları Grant'lar sayfasından iptal et. Verilerinin bir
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
