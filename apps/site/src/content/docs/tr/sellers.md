---
title: "AI agent'lardan ücret al"
description: "Agent'lardan çağrı başına, USDC ile, doğrudan cüzdanına ücret al. Bunun iki yolu ve ikisinin de arkasındaki facilitator uç noktaları."
---

Verini isteyen bir agent API'ne sorar, fiyatı öğrenir, öder ve cevabı alır. Bunun protokolü [x402](https://www.x402.org/).
Blokzincirle ilgili kısmı Allotr yapar: her ödemeyi kontrol eder, Base'de gönderir ve gas'ını öder. Para agent'tan doğrudan senin
adresine gider. Biz hiç tutmayız.

## Satmanın iki yolu

<div class="ways">
<div>

### Kodsuz

Anahtarla çalışan bir API'n var. Fiyatı panelde koyarsın, agent'lar onu bizim verdiğimiz bir adresten çağırır.

- Sunucunda hiçbir şey değişmez
- JSON cevap veren `GET` uç noktaları
- Çağrı başına en az 0.01 USDC
- Her satışın %2'si, artı tahsilat ücreti

[Kodsuz satış →](/tr/docs/sellers/no-code)

</div>
<div>

### Kendi sunucunda

API'ne birkaç satırla x402 eklersin; API'n Allotr'u facilitator olarak kullanır.

- Her metot, her tür cevap
- Kendi adresin, kendi kuralların
- İstediğin fiyat
- Yalnızca tahsilat ücreti

[Sunucunu bağla ↓](#sunucunu-bağla)

</div>
</div>

İki yol da aynı satıcı hesabını, aynı ödeme adreslerini ve aynı ücret iznini kullanır. Kodsuz başlayıp sonra kendi sunucuna
geçebilirsin.

## Hesabını kur

[app.allotr.xyz/app/sellers](https://app.allotr.xyz/app/sellers) adresini aç, giriş yap ve ödemelerin geleceği cüzdanı bağla. Sonra
**Kurulum** sayfasında:

<ol class="steps">
<li>

### Ücret izni ver

Ücretler satışlarından kesilmez. Birikir ve burada verdiğin küçük izinden çekilir. Önerilen değerler günde 1 USDC, toplamda 5
USDC ve 90 gündür. İki imza atarsın; ücretsizdir ve ETH gerekmez, ama cüzdanda en az 0.10 USDC olmalı.

</li>
<li>

### API anahtarı oluştur

Sunucun bir ödemeyi tahsil ederken bu anahtarı gönderir. `alk_live_` ile başlar ve bir kez gösterilir; sunucunun gizli değerlerine
kaydet. Kodsuz satışta gerekmez.

</li>
<li>

### Ödeme adreslerini kontrol et

Yalnızca bu listedeki adreslere tahsilat yaparız. Bağlı cüzdanların, ilk anahtarı oluşturduğunda eklenir. Çalınan bir anahtar
satışlarını başka yere gönderemez.

</li>
</ol>

<div class="note care">

**Ücret izni biterse satışların durur.** Bir limit dolduğunda, süresi bittiğinde ya da cüzdanda USDC azaldığında biter. Günlük
limiti ödemeyi beklediğin tutarın epey üstünde tut. Bu bir tavandır; yalnızca gerçek ücretler çekilir.

</div>

## Sunucunu bağla

Fiyatlar ve agent tarafı standart x402 olarak kalır. Eklediğin şey facilitator'ın adresi ve anahtarındır.

<div class="tabs">
<div data-label="@x402/hono">

Resmî x402 paketleri, 2.31.0 sürümüyle denendi:

```ts
import { Hono } from "hono";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { HTTPFacilitatorClient } from "@x402/core/server";

const facilitator = new HTTPFacilitatorClient({
  url: "https://facilitator.allotr.xyz",
  // /settle anahtarını ister; /verify'da da gönder
  createAuthHeaders: async () => ({
    verify: { Authorization: `Bearer ${process.env.ALLOTR_FACILITATOR_KEY}` },
    settle: { Authorization: `Bearer ${process.env.ALLOTR_FACILITATOR_KEY}` },
  }),
});
const server = new x402ResourceServer(facilitator).register("eip155:8453", new ExactEvmScheme());

const app = new Hono();
app.use(
  paymentMiddleware(
    {
      "GET /api/data": {
        accepts: [{ scheme: "exact", price: "$0.01", network: "eip155:8453", payTo: "0xCUZDANIN" }],
        description: "Example paid data",
      },
    },
    server,
  ),
);
app.get("/api/data", (c) => c.json({ ok: true }));
```

`@x402/express` ve `@x402/next` gibi diğer resmî paketler de aynı `HTTPFacilitatorClient`'ı alır.

</div>
<div data-label="@allotrxyz/server">

Hono için kendi ara katmanımız. Ortam değişkenlerinde `ALLOTR_NETWORK=base` olmalı; yoksa test ağı kullanılır.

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
    "GET /api/data": { price: "0.01", payTo: "0xCUZDANIN", description: "Example paid data" },
  }),
);
app.get("/api/data", (c) => c.json({ ok: true }));
```

</div>
<div data-label="Her dil">

Aşağıdaki iki uç noktayı kendin çağır, şu sırayla: **doğrula, işi yap, iş başarılıysa tahsil et**. Böylece başarısız bir istek
için hiç ücret alınmaz.

```bash
curl https://facilitator.allotr.xyz/supported
```

</div>
</div>

## Facilitator uç noktaları

Adres `https://facilitator.allotr.xyz`. Base'de (`eip155:8453`), x402 sürüm 2 ve `exact` şemasıyla çalışır.

| Uç nokta | Anahtar | Ne yapar |
|---|---|---|
| `POST /verify` | Önerilir | İmzalı ödemeyi göndermeden kontrol eder. Ücretsiz |
| `POST /settle` | **Evet** | Ödemeyi zincire gönderir ve işlemi döner |
| `GET /supported` | Hayır | Şemalar, ağlar ve gönderen adres |
| `GET /pricing` | Hayır | Güncel ücret ve son 24 saatin ortalaması |

`/verify` ve `/settle` aynı gövdeyi alır:

```json
{ "x402Version": 2, "paymentPayload": { }, "paymentRequirements": { } }
```

`paymentPayload`, agent'ın `PAYMENT-SIGNATURE` başlığında gönderdiğinin çözülmüş hâlidir. `paymentRequirements`, 402 cevabındaki
teklifindir; iki uç noktaya da aynısını, `Authorization: Bearer alk_live_…` başlığıyla gönder.

`/verify` anahtarsız da cevap verir. Anahtarınla kendi sınırların geçerli olur ve senin için tahsil edemeyeceğimiz bir ödeme (adres
listende yoksa ya da ücret iznin yetmiyorsa) sen işi yapmadan reddedilir.

| Uç nokta | Cevap |
|---|---|
| `/verify` | `isValid`, `payer` ve geçersizse `invalidReason` |
| `/settle` | `success`, `transaction`, `network`, `payer`, `amount` ve başarısızsa `errorReason` |

Geçersiz ödeme bir HTTP hatası değildir: durum kodu 200'dür, nedeni gövdededir.

<div class="note">

**`settlement_pending` ve `settlement_in_progress` hata değildir.** Ödeme yoldadır ya da şu an
gönderemiyoruzdur ve para hareket etmemiştir. İkincisi `/verify` cevabında `invalidReason` olarak da gelebilir. Birkaç saniye sonra
aynı isteği yeniden gönder; bunu `/verify` söylediyse işi yapmadan önce yeniden sor. Nedeni mesaj alanında yazar. Tekrarlamak güvenlidir, çünkü imzalı bir ödeme parayı yalnızca bir kez hareket
ettirebilir. Diğer cevaplar [Hatalar ve sınırlar](/tr/docs/sellers/errors) sayfasında.

</div>

## Ne kadar tutar

Her başarılı tahsilat için gerçek gas maliyeti × 1.25 ödersin, en az 0.001 USDC. Kontroller, başarısız ödemeler ve reddedilen
istekler ücretsizdir. Agent sana 0.01 USDC öderse sana 0.01 USDC gelir. Ölçtüğümüzde 1.000 tahsilat yaklaşık 1.60 USDC tuttu. Ücretlerin nasıl
çekildiği: [Ücretler ve kredi](/tr/docs/sellers/fees).

## Güvenlik

- **Anahtar para hareket ettiremez.** Yalnızca bir ödemeyi tahsil etmemizi ister, o da yalnızca senin adreslerine. Sızarsa panelden iptal et.
- **Ücret izni bir tavandır.** Yalnızca gerçekten biriken ücretleri, limitleri kadar çekebiliriz; izni istediğin an iptal edebilirsin.
- **Satıcılar birbirinden ayrı tutulur:** başarısız ödemeler satıcı bazında izlenir ve önlem ilgili satıcıda alınır. Bu sırada o satıcıda bazı ödemeler birkaç saniye uzun sürebilir ya da alıcının yeniden denemesi gerekebilir.

Gerisini, bazı ödemelerin içinden geçtiği sözleşmeyi de, [Mimari ve güvenlik](/tr/docs/security) anlatır.

## Gerçek para olmadan dene

Aynı servis Base Sepolia'da çalışır: panel [testnet.allotr.xyz/app](https://testnet.allotr.xyz/app/), facilitator
`https://facilitator-testnet.allotr.xyz`, ağ `eip155:84532`. Oradaki anahtarlar `alk_test_` ile başlar.
