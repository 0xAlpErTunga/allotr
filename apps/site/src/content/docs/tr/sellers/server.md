---
title: "Sunucunu bağla"
description: "Çalıştırdığın bir API'ye x402 ekle, facilitator olarak Allotr'u kullan: hesap, anahtar, kod ve yayına almadan önce bakman gerekenler."
---

Fiyatı sunucun söyler, işi sunucun yapar. Allotr ödemeyi kontrol eder, Base'de gönderir ve gas'ını öder.

<ol class="flow">
<li data-from="Agent" data-to="Sunucun"><span>Veriyi ister</span></li>
<li data-from="Sunucun" data-to="Agent"><span>402 ile fiyatı ve adresini söyler</span></li>
<li data-from="Agent" data-to="Sunucun"><span>İmzalı ödemeyle yeniden ister</span></li>
<li data-from="Sunucun" data-to="Allotr"><span><code>/verify</code>, sonra senin işin, sonra <code>/settle</code></span></li>
<li data-from="Sunucun" data-to="Agent"><span>Veriyi ve makbuzu teslim eder</span></li>
</ol>

<a id="setup"></a>

## Hesabını kur

Tarayıcıda çalışan bir kripto cüzdanı gerekir (eklenti ya da cüzdan uygulamasının içindeki tarayıcı).
`https://app.allotr.xyz/app/sellers` adresine git; e-posta kodu, Google ya da cüzdanınla giriş yap ve ödemeleri
aldığın cüzdanı bağla. **Kurulum** sayfasında dört adım var:

<ol class="steps">
<li>

### Ücret izni

"Allotr'a ücret izni ver" ile ücret toplayıcımıza, cüzdanından **sadece biriken facilitator ücretlerini**
çekebileceği, limitli bir izin verirsin (zincirde, SpendController sözleşmesinde).

- Hazır gelen değerler (günde en fazla 1 USDC, toplamda 5 USDC, 90 gün) bir öneridir; satış hacmine göre değiştir
([Ücretler ve kredi sayfasında](/tr/docs/sellers/fees) kabaca bir hesap var). İzin sonradan düzenlenemez: farklı limit için yeni izin verip
eskisini iptal edersin.
- İki imza atarsın (USDC `permit` + izin); ETH gerekmez. Bu izin ücretsizdir, ama cüzdanında en az **0.10 USDC** olmalı
(boş anahtarlarla spam'e karşı).
- Öneri: izni **ödemeleri aldığın cüzdandan** ver; her satış oraya para getirir, ücretler de oradan karşılanır.
- **İzin tükenirse tahsilatlar durur:** bir limit dolarsa, iznin süresi biterse ya da cüzdanında USDC azalırsa, yeni izin
verene kadar yeni tahsilatlar 402 (`fee_credit_insufficient`) ile reddedilir. `fee_grant.low`
[web kancası](/tr/docs/sellers/webhooks) seni önceden uyarır. İzni iptal etmek de tahsilatlarını durdurur.

</li>
<li>

### API anahtarı

"Anahtar oluştur"a bas ve imzala. Anahtar (`alk_live_…`) **bir kez** gösterilir; sunucunun gizli değişkenlerine
kaydet. Aşağıdaki örnekler onu `ALLOTR_FACILITATOR_KEY` ortam değişkeninden okur. Her sunucu için ayrı anahtar kullan;
en fazla 20 aktif anahtarın olabilir ve bunları tek tek iptal edebilirsin.

</li>
<li>

### Ödeme adresleri (payTo)

Tahsilat sadece bu listedeki adreslere yapılır. İlk anahtarı oluşturunca bağlı cüzdanların
kendiliğinden eklenir; başka adres eklemek ya da çıkarmak imza ister.

</li>
<li>

### Sunucuna ekle

Nasıl yapılacağı aşağıdaki bölümde.

</li>
</ol>

Allotr [bazı ülkelerde](/tr/docs/troubleshooting#countries) kullanılamaz.

<a id="connect"></a>

## Koduna ekle

Sunucunda değişen tek şey **facilitator adresi** ve `/settle` isteğine eklenen **API anahtarı** başlığı. Fiyatlar,
`payTo`, ücretli uç noktalar ve agent tarafı aynı kalır.

<a id="official"></a>

### Resmi x402 paketleri (`@x402/hono`)

`@x402/core` 2.31.0, `@x402/hono` 2.31.0, `@x402/evm` 2.31.0 ile canlı ortamda denendi:

```ts
import { Hono } from "hono";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { HTTPFacilitatorClient } from "@x402/core/server";

const facilitator = new HTTPFacilitatorClient({
  url: "https://facilitator.allotr.xyz",
  // /settle anahtar ister; /verify'da da gönder: kendi sınırların geçerli olur.
  createAuthHeaders: async () => ({
    verify: { Authorization: `Bearer ${process.env.ALLOTR_FACILITATOR_KEY}` },
    settle: { Authorization: `Bearer ${process.env.ALLOTR_FACILITATOR_KEY}` },
  }),
});

const resourceServer = new x402ResourceServer(facilitator).register("eip155:8453", new ExactEvmScheme());

const app = new Hono();
app.use(
  paymentMiddleware(
    {
      "GET /api/veri": {
        accepts: [{ scheme: "exact", price: "$0.01", network: "eip155:8453", payTo: "0xSENIN_CUZDANIN" }],
        description: "Örnek ücretli veri",
      },
    },
    resourceServer,
  ),
);
app.get("/api/veri", (c) => c.json({ ok: true }));
```

`payTo` adresi paneldeki **Ödeme adresleri** listende olmalı, yoksa tahsilat 403 ile reddedilir.

Diğer resmi paketler de facilitator'a `@x402/core`'daki `HTTPFacilitatorClient` üzerinden bağlanır; yukarıdaki gibi
`url` ve `createAuthHeaders` vermen yeterli. Sorun yaşarsan bize yaz.

<a id="own-package"></a>

### `@allotrxyz/server`

Hono için kendi ara katmanımız. Fiyatları USDC olarak yazarsın; Base ana ağı için `ALLOTR_NETWORK=base` ayarla (varsayılan Base
Sepolia).

```bash
npm install @allotrxyz/server hono viem
```

```ts
import { Hono } from "hono";
import { paymentMiddleware, httpFacilitator } from "@allotrxyz/server";

const facilitator = httpFacilitator("https://facilitator.allotr.xyz", { apiKey: process.env.ALLOTR_FACILITATOR_KEY });

const app = new Hono();
app.use(
  paymentMiddleware(facilitator, {
    "GET /api/data": { price: "0.01", payTo: "0xYOUR_WALLET", description: "Example paid data" },
  }),
);
app.get("/api/data", (c) => c.json({ ok: true }));
```

Ödemeyi doğrular, isteği işler ve yalnızca istek başarılıysa tahsil eder. Tahsilat her zamankinden uzun sürerse sonucu
kendisi yeniden sorar (en fazla 45 saniye).

Ücretli her adresi, uygulamanın kökünden başlayarak tam haliyle yaz. Parametreli (`/users/:id`) ve joker karakterli
(`/files/*`) adresler desteklenmiyor: sunucu açılmaz ve hangi adresin yanlış olduğunu söyler. 0.1.2'den eski sürümler böyle
adresleri ödeme almadan açıyordu; kullanıyorsan paketi güncelle.

<a id="any-language"></a>

### Başka bir dil / kendi x402 kodun

Kendi kodundan iki uç nokta çağırırsın. İkisi de örnekleriyle [Facilitator API'si](/tr/docs/facilitator-api) sayfasında. Önerilen sıra (varsayılan x402 akışı): **doğrula → işi yap → başarılıysa tahsil et**. Başarısız bir istek için tahsilat yapma.

<a id="before-live"></a>

## Yayına almadan önce

- **Önce test ağında dene.** Yalnızca facilitator adresi, ağ ve anahtar değişir: [Ağlar ve adresler](/tr/docs/networks).
- **“Henüz değil” cevabına hazır ol.** `settlement_pending` ve `settlement_in_progress` hata değildir; aynı isteği birkaç saniye sonra yeniden göndermen gerektiğini söyler: [Hatalar ve sınırlar](/tr/docs/sellers/errors).
- **Ücret iznini geniş tut.** Biterse satışların durur: [Ücretler ve kredi](/tr/docs/sellers/fees).

**Genel bakış** sayfası son 7 günde tahsil edileni gösterir ve eksik adım varsa uyarır. **Tahsilatlar**
sayfası her tahsilatı ücretiyle, reddettiklerimizi de nedeniyle birlikte listeler; listeyi CSV olarak da indirebilirsin.

<a id="security"></a>

## Güvenlik

- **API anahtarı para hareket ettiremez:** sadece "bu ödemeyi tahsil et" deme yetkisi verir. Sızsa bile tahsilat yalnızca
  **senin izinli adreslerine** yapılabilir; hırsız kendi adresine tahsilat yapıp ücreti sana yükleyemez. Fark edince
  panelden iptal et. Allotr anahtarın sadece SHA-256 özetini saklar.
- **Ücret izni sınırlıdır:** toplayıcı yalnızca biriken ücreti çeker, iznin günlük ve toplam limitini de aşamaz.
  İzin zincirde durur; panelden ya da doğrudan sözleşmeden iptal edebilirsin.
- **İmzalı panel işlemleri:** anahtar, payTo ve web kancası adresi değişiklikleri hesaba bağlı bir cüzdanın imzasını
  ister. E-postan ele geçirilse bile bunlar değiştirilemez.
- **Agent'ın riski:** agent en kötü durumda imzaladığı tutarı bir kez kaybeder; asıl mesele senin teslimat yapacağına güvenmesidir.
  Varsayılan akışta (doğrula → işi yap → tahsil et) agent başarısız bir istek için para ödemez.

<a id="faq"></a>

## Sık sorulanlar

### Parayı Allotr mu tutuyor?

Hayır. Ödeme agent'tan doğrudan senin `payTo` adresine geçer.

### Alıcıya nasıl iade yaparım?

USDC'yi kendi cüzdanından alıcının adresine gönder (`/settle` cevabındaki `payer`). Ters
ibraz yoktur: tahsil edilmiş bir ödemeyi ne alıcı ne de biz geri çekebiliriz.

### Agent'ların Allotr kullanması gerekiyor mu?

Hayır. Agent herhangi bir x402 istemcisiyle öder; facilitator'ın kim
olduğunu bilmez.

### Başka bir facilitator'a geçebilir miyim?

Evet: sunucundaki facilitator adresini değiştir. Ücret iznini iptal etmeden
önce son ücretlerin çekilmesini bekle (en geç 24 saat sürer; çekilince panelde "Ödenmemiş ücret" sıfır olur).
