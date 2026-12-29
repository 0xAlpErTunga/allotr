---
title: "Sunucunu bağla"
description: "Çalıştırdığın bir API'ye x402 ekle, facilitator olarak Allotr'u kullan: hesap, anahtar, kod ve yayından önce bakılacaklar."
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
`https://app.allotr.xyz/app/sellers` adresine git, e-posta kodu, Google ya da cüzdanla giriş yap, ödemeleri aldığın cüzdanı
bağla. **Kurulum** sayfasında dört adım var:

<ol class="steps">
<li>

### Ücret izni

"Allotr'a ücret izni ver" ile ücret toplayıcımıza, cüzdanından **sadece biriken facilitator ücretlerini**
çekebileceği, limitli bir izin verirsin (zincirde, SpendController sözleşmesinde).

- Hazır gelen değerler (günde en fazla 1 USDC, toplamda 5 USDC, 90 gün) bir öneridir; satış hacmine göre değiştir
([Ücretler ve kredi sayfasında](/tr/docs/sellers/fees) kabaca hesap var). İzin sonradan düzenlenemez: farklı limit için yeni izin verip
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

"Anahtar oluştur" (imza). Anahtar (`alk_live_…`) **bir kez** gösterilir; sunucunun gizli değerlerine
kaydet. Aşağıdaki örnekler onu `ALLOTR_FACILITATOR_KEY` ortam değişkeninden okur. Her sunucu için ayrı anahtar kullan;
en fazla 20 etkin anahtarın olabilir ve tek tek iptal edebilirsin.

</li>
<li>

### Ödeme adresleri (payTo)

Tahsilat sadece bu listedeki adreslere yapılır. İlk anahtarı oluşturunca bağlı cüzdanların
kendiliğinden eklenir; başka adres eklemek ya da çıkarmak imza ister.

</li>
<li>

### Sunucuna ekle

Aşağıdaki bölüm nasıl yapılacağını gösterir.

</li>
</ol>

Allotr [bazı ülkelerde](/tr/docs/troubleshooting#countries) kullanılamaz.

<a id="connect"></a>

## Koduna ekle

Sunucunda değişen tek şey **facilitator adresi** ve `/settle` isteğine eklenen **API anahtarı** başlığı. Fiyatlar,
`payTo`, ücretli uçlar ve agent tarafı aynı kalır.

<a id="official"></a>

### Resmi x402 paketleri (`@x402/hono`)

`@x402/core` 2.31.0, `@x402/hono` 2.31.0, `@x402/evm` 2.31.0 ile canlıda doğrulandı:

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

`payTo` adresi paneldeki **Ödeme adresleri** listende olmalı, yoksa tahsilat 403 alır.

Bu paketler de facilitator'la `@x402/core`'daki `HTTPFacilitatorClient` üzerinden konuşur; yukarıdaki gibi `url` ve
`createAuthHeaders` vermen yeterli. Sorun yaşarsan bize yaz.

<a id="own-package"></a>

### `@allotrxyz/server`

Kendi Hono ara katmanımız. Fiyatlar USDC tutarıdır; Base ana ağı için `ALLOTR_NETWORK=base` ayarla (varsayılan Base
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

<a id="any-language"></a>

### Başka bir dil / kendi x402 kodun

Kendi kodundan iki uç nokta çağırırsın. İkisini de örneklerle [Facilitator API'si](/tr/docs/facilitator-api) sayfası gösterir. Önerilen sıra (varsayılan x402 akışı): **doğrula → işi yap → başarılıysa tahsil et**. Başarısız istekte tahsil etme.

<a id="before-live"></a>

## Yayına almadan önce

- **Önce test ağında dene.** Yalnızca facilitator adresi, ağ ve anahtar değişir: [Ağlar ve adresler](/tr/docs/networks).
- **“Henüz değil” cevabını ele al.** `settlement_pending` ve `settlement_in_progress` hata değil, birkaç saniye sonra yeniden sor demektir: [Hatalar ve sınırlar](/tr/docs/sellers/errors).
- **Ücret iznini bol tut.** Biterse satışların durur: [Ücretler ve kredi](/tr/docs/sellers/fees).

**Genel bakış** sayfası son 7 günde tahsil edileni gösterir ve eksik adım varsa uyarır. **Tahsilatlar** her tahsilatı ücretiyle,
reddettiklerimizi nedeniyle listeler; CSV olarak da indirebilirsin.

<a id="security"></a>

## Güvenlik

- **API anahtarı para taşıyamaz:** sadece "bu ödemeyi tahsil et" deme yetkisidir. Sızarsa bile tahsilat yalnızca
  **senin izinli adreslerine** yapılabilir; hırsız kendi adresine tahsilat yapıp ücreti sana yükleyemez. Fark edince
  panelden iptal et. Allotr anahtarın sadece SHA-256 özetini saklar.
- **Ücret izni sınırlıdır:** toplayıcı sadece izindeki günlük ve toplam limit kadar, sadece biriken ücret kadar çeker.
  İzin zincirde; panelden ya da doğrudan sözleşmeden iptal edebilirsin.
- **İmzalı panel işlemleri:** anahtar, payTo ve web kancası adresi değişiklikleri hesaba bağlı bir cüzdanın imzasını
  ister. E-postan ele geçirilse bile bunlar değiştirilemez.
- **Agent'ın riski:** agent en kötü durumda imzaladığı tutarı bir kez kaybeder; asıl güven konusu senin teslimatındır.
  Varsayılan akış (doğrula → işi yap → tahsil et) agent'a başarısız istekte para ödetmez.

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
önce son ücretlerin çekilmesini bekle (en geç 24 saat; panelde "Ödenmemiş ücret" o zaman sıfır olur).
