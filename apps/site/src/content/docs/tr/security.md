---
title: "Mimari ve güvenlik"
description: "Allotr'un her parçası ne yapar, hangi anahtarlar var ve kimde, neleri saklıyoruz ve bir şey ters giderse ne olur."
---

Bu sayfa Allotr'un nasıl kurulduğunu ve güven sınırlarının nerede olduğunu anlatır. Kısaca: paran kripto cüzdanında
kalır, limitleri kimsenin kontrol etmediği bir sözleşme uygular ve bizde duran her anahtar sadece dar ve sınırlı bir iş
yapabilir.

> **Durum:** Base'de açık beta (USDC): her iznin toplam bütçesi en fazla 100 USDC'dir.

---

## Parçalar

| Parça | Ne yapar | Nerede çalışır | Para tutar mı? |
|---|---|---|---|
| **SpendController** | İzinleri uygular: limitler, bitiş tarihi, hiyerarşi, iptal | Base (akıllı sözleşme) | Hayır, hiçbir zaman token tutmaz |
| **Agent cüzdanı** | Agent'ın satıcılara ödediği küçük tampon | Hesap başına bir adres | Evet, sadece tampon |
| **MCP sunucusu** | AI aracının araçları, görev bütçeleri ve paylar, onaylar, uyarılar | `app.allotr.xyz` | Hayır |
| **Relay** | Yükleme, iade, izin ve iptalleri gönderir; kimse ETH tutmak zorunda kalmaz | Aynı makine, ayrı süreç ve ayrı cüzdan | Sadece gas için ETH |
| **Facilitator** | API sağlayıcıları için x402 ödemelerini doğrular ve tahsil eder | `facilitator.allotr.xyz` | Sadece gas için ETH |
| **Panel** | Giriş, cüzdan bağlama, izin, onay, iptal, ayarlar | `app.allotr.xyz/app/` | Hayır |

**Facilitator ve agent bütçeleri ayrı ürünlerdir.** Facilitator bütçeleri bilmez; agent'ların da bizim
facilitator'ımıza ihtiyacı yoktur: her x402 satıcısına standart imzalı transferle öderler.

---

## Anahtarlar ve kimde oldukları

| Anahtar | Kimde | Ne yapabilir | Sızarsa |
|---|---|---|---|
| Kripto cüzdanının anahtarı | **Sadece sende** | Paranla ilgili her şey | Biz hiç görmeyiz, saklamayız |
| Agent cüzdanının anahtarı | Sunucumuzda, AES-256-GCM ile şifreli ve hesabına bağlı | İznin dahilinde yükleme; tampondan satıcılara ödeme | Kayıp, sen izni tek imzayla durdurana kadar tampon artı iznin günlük limitiyle sınırlı |
| Relay anahtarı | Sunucumuzda | Başkalarının imzaladığı işlemleri göndermek, gas'larını ödemek | Kullanıcı parasını hareket ettiremez: her işlem kullanıcının ya da agent'ın imzasını ister, alıcı ve ücret imzalıdır |
| Facilitator tahsilat anahtarı | Sunucumuzda | Satıcıların imzalı EIP-3009 transferlerini göndermek | Tutarı ya da alıcıyı değiştiremez; kayıp sadece içindeki gas ETH'si |
| Ücret ve abonelik toplayıcıları | Sunucumuzda | Kendilerine verilen izinlerden facilitator ücretlerini ve Pro aboneliğini çeker | O izinlerin izin verdiği kadarla sınırlı; her kullanıcı kendi iznini tek imzayla iptal edebilir |
| Ücret alıcısı (hazine) | Base'de bir Safe; anahtarı sunucuda **değil** | Ücretlerimizi alır | Sunucuda olmadığı için sunucu ele geçirilse de toplanan ücretler alınamaz |

Ana anahtarlar ve servis anahtarları kodda ya da repoda değil, parola yöneticisinde yedekli.

### Ne yapabiliriz, ne yapamayız

- **Cüzdanından iznin verdiğinden fazlasını alamayız,** bir iznin süresini uzatamaz, limitini değiştiremez, iptal etmeni
  engelleyemeyiz. Sözleşmede bunun için bir fonksiyon yok.
- **Agent cüzdanının anahtarı bizde.** İçindeki tampon (varsayılan 2 USDC) harcanana ya da iade edilene kadar orada durur;
  ne kadar büyük olacağına sen karar verirsin.
- **Ücret oranını biz belirleriz.** Oran sözleşmede sabit değildir. Her ücret imzalanan mesajda yazar ve zincirde görünür,
  izninden alınan kullanım ücreti limitlerinden düşer, değişiklik en az 30 gün önceden duyurulur.
- **Görev bütçelerini, payları, onayları ve satıcı kurallarını** zincir değil sunucumuz uygular. Sunucu ele geçirilse bile
  iznin limitleri geçerli kalır.

---

## Parayı koruyan imzalar

E-posta oturumu tek başına paranı harcayamaz; başlatabileceği tek transfer, tamponu geldiği cüzdana geri göndermektir. Şu
işlemler **bağlı bir kripto cüzdanının EIP-712 imzasını**
ister (alan `Allotr MCP`):

- cüzdan bağlamak, çıkarmak ve sıralarını değiştirmek,
- bir AI aracını hesabına bağlamak (OAuth onayı),
- büyük ya da duraklatılmış bir ödemeyi onaylamak,
- agent ayarlarını değiştirmek (tampon, onay eşiği, satıcı modu),
- hesabın e-posta adresini değiştirmek ya da hesabı silmek,
- facilitator API anahtarı, ödeme adresi ve web kancası oluşturmak ya da kaldırmak.

Bu imzaların her biri bir kez çalışır ve süresi dolar (en fazla bir saat); eski bir imza tekrar kullanılamaz. İzin verme ve
iptal ise doğrudan sözleşme için imzalanır (alan `Allotr SpendController`).

---

## Giriş ve bağlantılar

- Hesap e-posta kodu, Google ya da cüzdanla (SIWE, EIP-4361) açılır. Bir hesaba birden çok cüzdan bağlanabilir.
- E-posta kodu 6 hanelidir, 10 dakika geçerlidir ve sadece istendiği tarayıcıda çalışır. Panel oturumu son kullanımdan
  itibaren 30 gün, en fazla 90 gün sürer. Hesabında e-posta varsa, yeni bir tarayıcıdan cüzdanla giriş yapıldığında yazarız.
  Hesap sayfasından her yerden çıkış yapabilirsin.
- AI araçları **OAuth 2.1** ile bağlanır: PKCE (S256) zorunlu, jetonlar MCP kaynağına bağlı (RFC 8707), erişim jetonu
  1 saat, yenileme jetonu 30 gün geçerli ve her kullanımda yenilenir; eski bir yenileme jetonu tekrar kullanılırsa
  (kaybolan cevaplar için 30 saniyelik pay dışında) bütün zincir iptal edilir. İstemciler dinamik olarak kaydolur (DCR).
- Giriş sayfaları sıkı bir içerik güvenliği politikası kullanır ve başka sayfalara gömülemez. Durum değiştiren
  isteklerde köken ve CSRF jetonu kontrol edilir, uç noktalarda IP başına hız sınırı vardır.

---

## Neleri saklıyoruz

- **Zincirde (herkese açık):** izinler, yüklemeler, ücretler, iptaller, ödemeler.
- **Sunucumuzda (SQLite):** hesaplar ve bağlı cüzdanlar, şifreli agent anahtarları, görevler ve paylar, bekleyen
  onaylar, ayarlar, harcama geçmişi, kara liste kayıtları, facilitator API anahtarları (sadece SHA-256 özeti), web
  kancası sırları (şifreli). E-posta kodları ve jetonlar sadece özet olarak saklanır.
- **Saklanmayanlar:** cüzdan anahtarların, kart bilgisi (kart zaten yok).

**Yedekler:** 6 saatte bir sunucunun şifreli diskine, günde bir kez de barındırma sağlayıcısının dışına. Dışarı giden kopya
sunucudan çıkmadan şifrelenir, onu açan anahtar sunucuda durmaz ve kopya 30 gün sonra silinir.

**Hesabını silmek:** Hesap sayfasından, cüzdan imzasıyla (bağlı cüzdan yoksa e-posta koduyla). Önce agent cüzdanı boşalmış
olmalı. E-postan, cüzdan bağlantıların, oturumların, bağlantıların ve ayarların silinir; ödeme kayıtları seninle ilişkilendiren
hiçbir bilgi olmadan saklanır. İzinler zincirde durur; hesabı silmeden önce onları durdur. Ayrıntılar
[gizlilik politikasında](/tr/privacy).

---

<a id="base"></a>

## Hangi ağdayız ve kim güvence veriyor

Limitleri, izinleri ve iptalleri uygulayan sözleşme **Base** üzerinde çalışır. Base, Coinbase'in kurduğu, Ethereum'un
üzerinde çalışan bir ağdır (Ethereum "L2"si). İşlemler Base'de hızlı ve ucuz işlenir, ama güvence Ethereum'dan gelir:

- **Veri Ethereum'da:** Base'in işlem verisi Ethereum'a yazılır (EIP-4844 "blob"ları). Herkes bu veriden Base'in
  durumunu kendisi yeniden hesaplayabilir.
- **Herkes itiraz edebilir:** Base'in Ethereum'a bildirdiği durum kanıt sistemiyle denetlenir; yanlış bir bildirime
  izin almadan herkes itiraz edebilir.
- **Çıkış izne bağlı değil:** Base'den Ethereum'a para çekmeyi herkes Ethereum üzerinden kendisi kanıtlayıp
  tamamlayabilir; bir bekleme süresi vardır.

Bilmen gereken sınırlar da var:

- **Tek sıralayıcı:** Base'de işlemleri şu an tek bir sıralayıcı sıraya koyar. Sıralayıcı işlemleri geciktirebilir
  ama senin adına imza atamaz, paranı alamaz. Bir işlem dışarıda bırakılırsa Ethereum'daki Base sözleşmesi üzerinden
  gönderilebilir ve en geç yaklaşık 12 saat içinde Base'e girmek zorundadır.
- **Yükseltmeler:** Base'in Ethereum'daki sözleşmeleri güncellenebilir. Bunun için hem Coinbase'in hem de Coinbase'ten
  bağımsız üyelerden oluşan bir Güvenlik Konseyi'nin imzası gerekir; tek taraf tek başına değiştiremez.
- **Olgunluk:** Base, L2'ler için kullanılan ölçekte "Stage 1"dedir: kanıt sistemi çalışıyor ve herkese açık, ama
  acil durumlar için bir güvenlik konseyi hâlâ müdahale edebiliyor.

Bizim sözleşmemiz (SpendController) bunlara bir şey eklemez, bir şey de eksiltmez: sahibi ya da yöneticisi yok,
değiştirilemez, para tutmaz. Yani sözleşme aynı kaldığı sürece kuralları ne biz ne de başka biri değiştirebilir;
ağın kendisine ne kadar güvenebileceğin ise yukarıdaki maddelere bağlıdır.

Hizmet **Base** üzerinde, USDC ile çalışır. Ayrı bir test kurulumu Base Sepolia'da çalışır (`testnet.allotr.xyz`);
oradaki para gerçek değildir. Ayrıntılar için Base'in kendi belgeleri: [docs.base.org](https://docs.base.org).

---

## Bir şey ters giderse seni ne korur

1. **Sözleşme:** kim gönderirse göndersin, hiçbir işlem izninin izin verdiğinden fazlasını hareket ettiremez. İptal tek
   imza ister ve izin ile altındaki her şey için hemen geçerli olur.
2. **MCP sunucusu:** görev bütçeleri, alt agent payları, büyük ödeme onayları, olağandışı davranışta duraklatma.
3. **İstemci:** agent politikasının üstündeki bir ödemeyi ya da sınırının üstündeki bir ücreti imzalamaz.

Sunucularımız yarın ortadan kalksa paran yine kripto cüzdanında olurdu. İzinleri bir blok gezgininden
[kendin iptal edebilirsin](/tr/docs/troubleshooting#bir-izni-biz-olmadan-durdurmak) (gas için biraz ETH ile). Sadece agent
cüzdanındaki tampona ulaşamazdın; onun ne kadar büyük olacağına da sen karar verirsin.

## Satıcılar ve ödeme güvenliği

- Ücretli çağrılar sadece herkese açık https adreslerine gider (çözülen IP kontrol edilir, bağlantı o IP'ye yapılır);
  yönlendirme izlenmez, 20 saniye zaman aşımı ve 1 MB cevap sınırı vardır.
- Agent'lar EIP-3009 ile öder; kötü niyetli bir satıcının yapabileceği en kötü şey agent'ın imzaladığı tek ödemeyi
  alıp teslim etmemektir. Tekrarlayanlar kara listeye girer; yeterince hesap aynı satıcıyı bildirirse her pakette herkes için işaretlenir.

<a id="settleguard"></a>

## Koruma sözleşmesi (SettleGuard)

Facilitator bazı ödemeleri USDC'ye doğrudan değil, SettleGuard adlı küçük bir sözleşme üzerinden gönderir; örneğin bir agent'ın facilitator'ımızdan geçen ilk ödemesini. Bir blok gezgininde böyle bir tahsilatın hedefi olarak USDC yerine bu adresi görürsün.

| | |
|---|---|
| Base | [`0xcE0004350983ad023eD0D259EC9a4EA78991dc66`](https://basescan.org/address/0xcE0004350983ad023eD0D259EC9a4EA78991dc66) |
| Base Sepolia (test ağı) | [`0x45bbB1ab65E94CA9D4B720Bc0d2B5B77058aF9CD`](https://sepolia.basescan.org/address/0x45bbB1ab65E94CA9D4B720Bc0d2B5B77058aF9CD) |
| Token | Sadece USDC |
| Sahibi ya da yöneticisi | Yok; değiştirilemez |
| Kaynak kodu | [Basescan'de doğrulanmış](https://basescan.org/address/0xcE0004350983ad023eD0D259EC9a4EA78991dc66#code) (Apache-2.0) |

**Ne yapar?** Ödemeyi USDC'ye iletmeden hemen önce üç şeye bakar: agent'ın bakiyesi hâlâ yetiyor mu, imzalı ödeme daha önce kullanılmış ya da iptal edilmiş mi, ödeyen hesap sıradan bir cüzdan mı. Biri tutmazsa işlem orada biter ve para hareket etmez. Böylece geçemeyecek bir ödeme daha az gas harcar.

**Ne yapamaz?** Para tutmaz ve kimseden harcama izni istemez. Tutarı ve alıcıyı agent'ın imzası belirler; sözleşme bunları değiştiremez. USDC, agent'ın cüzdanından doğrudan satıcının adresine geçer.

Satıcının ya da agent'ın bir şey yapması gerekmez. Bu adrese elle para gönderme: sözleşmenin para çıkaracak bir yolu yok, gönderilen geri alınamaz.

---

## Sorun bildirmek

Bir güvenlik açığı mı buldun? [security@allotr.xyz](mailto:security@allotr.xyz) adresine yaz; kapsam
[security.txt](https://allotr.xyz/.well-known/security.txt) dosyamızda. Lütfen başkalarının hesabı ya da parasıyla deneme
yapma: test ağında (`testnet.allotr.xyz`) aynı kod çalışır.

Hesabına birinin girdiğini düşünüyorsan önce izinlerini durdur (Cüzdan sayfası), sonra Hesap sayfasında "Her yerden çıkış yap"a
bas, Ayarlar'dan AI araçlarının bağlantısını kes ve bize yaz.

Hizmetler çalışıyor mu: [app.allotr.xyz/status](https://app.allotr.xyz/status).

---

## Lisans

Kütüphaneler, sözleşme ve örnekler **Apache-2.0**. Barındırılan servisler (MCP sunucusu, relay, facilitator, panel)
**FSL-1.1-ALv2**: okuyabilir ve çalıştırabilirsin, ama rakip bir barındırılan hizmet olarak sunamazsın; her sürüm iki
yıl sonra Apache-2.0 olur. Kaynak kod [GitHub](https://github.com/0xAlpErTunga/allotr)'da.
