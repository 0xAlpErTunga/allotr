---
title: "Mimari ve güvenlik"
description: "Allotr'un her parçası ne yapar, hangi anahtarlar var ve kimde, neleri saklıyoruz ve bir şey ters giderse ne olur."
order: 21
group: reference
---

Bu sayfa Allotr'un nasıl kurulduğunu ve güven sınırlarının nerede olduğunu anlatır. Kısaca: paran kripto cüzdanında
kalır, limitleri kimsenin kontrol etmediği bir kontrat uygular ve bizde duran her anahtar sadece dar ve sınırlı bir iş
yapabilir.

> **Durum:** sadece test ağı (Base Sepolia, test USDC). Kontrat henüz denetlenmedi; ana ağa bağımsız denetimden
> sonra geçilecek.

---

## Parçalar

| Parça | Ne yapar | Nerede çalışır | Para tutar mı? |
|---|---|---|---|
| **SpendController** | İzinleri uygular: limitler, bitiş tarihi, hiyerarşi, iptal | Base (akıllı kontrat) | Hayır, hiçbir zaman token tutmaz |
| **Agent'ın harcama cüzdanı** | Agent'ın satıcılara ödediği küçük tampon | Hesap başına bir adres | Evet, sadece tampon |
| **MCP sunucusu** | AI aracının araçları, görev bütçeleri ve paylar, onaylar, uyarılar | `app.allotr.xyz` | Hayır |
| **Relay** | Doldurma, iade, izin ve iptalleri gönderir; kimse ETH tutmak zorunda kalmaz | Aynı makine, ayrı süreç ve ayrı cüzdan | Sadece gas için ETH |
| **Facilitator** | API sağlayıcıları için x402 ödemelerini doğrular ve tahsil eder | `facilitator.allotr.xyz` | Sadece gas için ETH |
| **Panel** | Giriş, cüzdan bağlama, izin, onay, iptal, ayarlar | `app.allotr.xyz/app/` | Hayır |

**Facilitator ve agent bütçeleri ayrı ürünlerdir.** Facilitator bütçeleri bilmez; agent'ların da bizim
facilitator'ımıza ihtiyacı yoktur: her x402 satıcısına standart imzalı transferle öderler.

---

## Anahtarlar ve kimde oldukları

| Anahtar | Kimde | Ne yapabilir | Sızarsa |
|---|---|---|---|
| Kripto cüzdanının anahtarı | **Sadece sende** | Paranla ilgili her şey | Biz hiç görmeyiz, saklamayız |
| Agent (orkestratör) oturum anahtarı | Sunucumuzda, AES-256-GCM ile şifreli ve hesabına bağlı | İznin dahilinde doldurma; tampondan satıcılara ödeme | Kayıp tampon artı iznin günlük limitiyle sınırlı; tek imzayla iptal edersin |
| Relay anahtarı | Sunucumuzda | Başkalarının imzaladığı işlemleri göndermek, gas'larını ödemek | Kullanıcı parasını hareket ettiremez: her işlem kullanıcının ya da agent'ın imzasını ister, alıcı ve ücret imzalıdır |
| Facilitator tahsilat anahtarı | Sunucumuzda | Satıcıların imzalı EIP-3009 transferlerini göndermek | Tutarı ya da alıcıyı değiştiremez; kayıp sadece içindeki gas ETH'si |
| Ücret ve abonelik toplayıcıları | Sunucumuzda | Kendilerine verilen izinlerden facilitator ücretlerini ve Pro aboneliğini çeker | O izinlerin izin verdiği kadarla sınırlı; her kullanıcı kendi iznini tek imzayla iptal edebilir |
| Ücret alıcısı (hazine) | Ayrı bir cüzdan, sunucuda **değil** | Relay ücretlerini alır | Sunucuda olmadığı için sunucu ele geçirilse de toplanan ücretler alınamaz |

Ana anahtarlar ve servis anahtarları kodda ya da repoda değil, parola yöneticisinde yedekli.

---

## Parayı koruyan imzalar

E-posta oturumu tek başına para hareket ettiremez. Şu işlemler **bağlı bir kripto cüzdanının EIP-712 imzasını**
ister (alan `Allotr MCP`):

- cüzdan bağlamak, çıkarmak ve sıralarını değiştirmek,
- bir AI aracını hesabına bağlamak (OAuth onayı),
- büyük ya da duraklatılmış bir ödemeyi onaylamak,
- agent ayarlarını değiştirmek (tampon, onay eşiği, satıcı modu),
- facilitator API anahtarı, ödeme adresi ve web kancası oluşturmak ya da kaldırmak.

Ayar imzaları artan bir son tarih taşır; eski bir imza tekrar kullanılamaz. Onaylar tek kullanımlıktır ve süresi dolar.

---

## Giriş ve bağlantılar

- Hesap e-posta kodu, Google ya da cüzdanla (SIWE, EIP-4361) açılır. Bir hesaba birden çok cüzdan bağlanabilir.
- AI araçları **OAuth 2.1** ile bağlanır: PKCE (S256) zorunlu, jetonlar MCP kaynağına bağlı (RFC 8707), erişim jetonu
  1 saat, yenileme jetonu 30 gün geçerli ve her kullanımda yenilenir; eski bir yenileme jetonu tekrar kullanılırsa
  bütün zincir iptal edilir. İstemciler dinamik olarak kaydolur (DCR).
- Giriş sayfaları sıkı bir içerik güvenliği politikası kullanır ve başka sayfalara gömülemez. Durum değiştiren
  isteklerde köken ve CSRF jetonu kontrol edilir, uç noktalarda IP başına hız sınırı vardır.

---

## Neleri saklıyoruz

- **Zincirde (herkese açık):** izinler, doldurmalar, ücretler, iptaller, ödemeler.
- **Sunucumuzda (SQLite):** hesaplar ve bağlı cüzdanlar, şifreli agent anahtarları, görevler ve paylar, bekleyen
  onaylar, ayarlar, harcama geçmişi, kara liste kayıtları, facilitator API anahtarları (sadece SHA-256 özeti), web
  kancası sırları (şifreli). E-posta kodları ve jetonlar sadece özet olarak saklanır.
- **Saklanmayanlar:** cüzdan anahtarların, kart bilgisi (kart zaten yok).

Veritabanı 6 saatte bir sunucunun şifreli diskine yedeklenir; barındırma sağlayıcısının disk anlık görüntüleri de
ayrıca alınır.

---

<a id="base"></a>

## Hangi ağdayız ve kim güvence veriyor

Limitleri, izinleri ve iptalleri uygulayan kontrat **Base** üzerinde çalışır. Base, Coinbase'in kurduğu, Ethereum'un
üzerinde çalışan bir ağdır (Ethereum "L2"si). İşlemler Base'de hızlı ve ucuz işlenir, ama güvence Ethereum'dan gelir:

- **Veri Ethereum'da:** Base'in işlem verisi Ethereum'a yazılır (EIP-4844 "blob"ları). Herkes bu veriden Base'in
  durumunu kendisi yeniden hesaplayabilir.
- **Herkes itiraz edebilir:** Base'in Ethereum'a bildirdiği durum kanıt sistemiyle denetlenir; yanlış bir bildirime
  izin almadan herkes itiraz edebilir.
- **Çıkış izne bağlı değil:** Base'den Ethereum'a para çekmeyi herkes Ethereum üzerinden kendisi kanıtlayıp
  tamamlayabilir; bir bekleme süresi vardır.

Bilmen gereken sınırlar da var:

- **Tek sıralayıcı:** Base'de işlemleri şu an tek bir sıralayıcı sıraya koyar. Sıralayıcı işlemleri geciktirebilir
  ama senin adına imza atamaz, paranı alamaz. Bir işlem dışarıda bırakılırsa Ethereum'daki Base kontratı üzerinden
  gönderilebilir ve en geç yaklaşık 12 saat içinde Base'e girmek zorundadır.
- **Yükseltmeler:** Base'in Ethereum'daki kontratları güncellenebilir. Bunun için hem Coinbase'in hem de Coinbase'ten
  bağımsız üyelerden oluşan bir Güvenlik Konseyi'nin imzası gerekir; tek taraf tek başına değiştiremez.
- **Olgunluk:** Base, L2'ler için kullanılan ölçekte "Stage 1"dedir: kanıt sistemi çalışıyor ve herkese açık, ama
  acil durumlar için bir güvenlik konseyi hâlâ müdahale edebiliyor.

Bizim kontratımız (SpendController) bunların üstüne bir katman daha koymaz ve kaldırmaz: sahibi ya da yöneticisi yok,
değiştirilemez, para tutmaz. Yani kontrat aynı kaldığı sürece kuralları ne biz ne de başka biri değiştirebilir;
ağın kendisine ne kadar güvenebileceğin ise yukarıdaki maddelere bağlıdır.

Şu an her şey Base'in test ağı **Base Sepolia**'da çalışıyor; o da Ethereum'un test ağı Sepolia'nın üzerindedir ve
içindeki para gerçek değildir. Ayrıntılar için Base'in kendi belgeleri: [docs.base.org](https://docs.base.org).

---

## Bir şey ters giderse seni ne korur

1. **Kontrat:** kim gönderirse göndersin, hiçbir işlem izninin izin verdiğinden fazlasını hareket ettiremez. İptal tek
   imza ister ve izin ile altındaki her şey için hemen geçerli olur.
2. **MCP sunucusu:** görev bütçeleri, alt agent payları, büyük ödeme onayları, olağandışı davranışta duraklatma.
3. **İstemci:** agent politikasının üstündeki bir ödemeyi ya da sınırının üstündeki bir ücreti imzalamaz.

Sunucularımız yarın ortadan kalksa paran yine kripto cüzdanında olurdu. İzinleri bir blok gezgininden kendin iptal
edebilirsin (gas için biraz ETH ile); agent'ın cüzdanındaki tampon da senin ayarlarınla sınırlıdır.

## Satıcılar ve ödeme güvenliği

- Ücretli çağrılar sadece herkese açık https adreslerine gider (çözülen IP kontrol edilir, bağlantı o IP'ye yapılır);
  yönlendirme izlenmez, 20 saniye zaman aşımı ve 1 MB cevap sınırı vardır.
- Agent'lar EIP-3009 ile öder; kötü niyetli bir satıcının yapabileceği en kötü şey agent'ın imzaladığı tek ödemeyi
  alıp teslim etmemektir. Tekrarlayanlar kara listeye girer, [Pro](/tr/docs/pro) ile hesaplar arasında da işaretlenir.

---

## Lisans

Kütüphaneler, kontrat ve örnekler **Apache-2.0**. Barındırılan servisler (MCP sunucusu, relay, facilitator, panel)
**FSL-1.1-ALv2**: okuyabilir ve çalıştırabilirsin, ama rakip bir barındırılan hizmet olarak sunamazsın; her sürüm iki
yıl sonra Apache-2.0 olur. Kaynak kod ana ağa geçişle birlikte yayınlanacak.
