---
title: "AI agent'lardan ücret al"
description: "Agent'lardan çağrı başına USDC ile ücret al, para doğrudan cüzdanına gelsin. Bunun iki yolu ve ikisinin de kullandığı facilitator uç noktaları."
---

Verini isteyen bir agent API'ne istek gönderir, fiyatı öğrenir, öder ve cevabı alır. Bu protokolün adı [x402](https://www.x402.org/).
Blokzincirle ilgili kısmı Allotr yapar: her ödemeyi kontrol eder, Base'de gönderir ve gas'ını öder. Para agent'tan doğrudan senin
adresine gider; hiçbir aşamada bizde durmaz.

## Satmanın iki yolu

<div class="ways">
<div>

### Kodsuz

Anahtarla çalışan bir API'n var. Fiyatı panelde belirlersin, agent'lar API'ni bizim verdiğimiz bir adresten çağırır.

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

Ücretler satışlarından kesilmez; birikir ve burada verdiğin küçük bir izinden çekilir. Önerilen değerler günde 1 USDC, toplamda 5
USDC ve 90 gündür. İki imza atarsın; ücretsizdir ve ETH gerekmez, ama cüzdanında en az 0.10 USDC olmalı.

</li>
<li>

### API anahtarı oluştur

Sunucun bir ödemeyi tahsil ederken bu anahtarı gönderir. `alk_live_` ile başlar ve bir kez gösterilir; sunucunun gizli değişkenlerine
kaydet. Kodsuz satışta gerekmez.

</li>
<li>

### Ödeme adreslerini kontrol et

Yalnızca bu listedeki adreslere tahsilat yaparız. Bağlı cüzdanların, ilk anahtarı oluşturduğunda kendiliğinden eklenir. Anahtarın
çalınsa bile satışlarının parası başka bir adrese gönderilemez.

</li>
</ol>

<div class="note care">

**Ücret izni biterse satışların durur.** İzin; bir limiti dolduğunda, süresi geçtiğinde ya da cüzdanında USDC azaldığında
biter. Günlük limiti, ödemeyi beklediğin ücretin epey üstünde tut. Limit bir tavandır; yalnızca gerçekten biriken ücretler çekilir.

</div>

## Sunucunu bağla

Fiyatlar ve agent tarafı standart x402 olarak kalır. Senin eklediğin, facilitator'ın adresi ve kendi anahtarın.

<div class="tabs">
<div data-label="@x402/hono">

Resmi x402 paketleri; 2.31.0 sürümüyle denendi:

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

`@x402/express` ve `@x402/next` gibi diğer resmi paketler de aynı `HTTPFacilitatorClient`'ı alır.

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
| `POST /settle` | **Evet** | Ödemeyi zincire gönderir ve işlemi döndürür |
| `GET /supported` | Hayır | Şemalar, ağlar ve işlemleri gönderdiğimiz adresler |
| `GET /pricing` | Hayır | Güncel ücret ve son 24 saatin ortalama ücreti |

`/verify` ve `/settle` aynı gövdeyi alır:

```json
{ "x402Version": 2, "paymentPayload": { }, "paymentRequirements": { } }
```

`paymentPayload`, agent'ın `PAYMENT-SIGNATURE` başlığında gönderdiği verinin çözülmüş hâlidir. `paymentRequirements`, 402 cevabındaki
teklifindir; iki uç noktaya da aynısını, `Authorization: Bearer alk_live_…` başlığıyla gönder.

`/verify` anahtarsız da cevap verir. Anahtarını da gönderirsen kendi sınırların geçerli olur ve senin için tahsil edemeyeceğimiz
bir ödeme (adres listende yoksa ya da ücret iznin yetmiyorsa) sen işi yapmadan reddedilir.

| Uç nokta | Cevap |
|---|---|
| `/verify` | `isValid`, `payer` ve geçersizse `invalidReason` |
| `/settle` | `success`, `transaction`, `network`, `payer`, `amount` ve başarısızsa `errorReason` |

Geçersiz ödeme HTTP hatası sayılmaz: durum kodu 200'dür, nedeni gövdede yazar.

<div class="note">

**`settlement_pending` ve `settlement_in_progress` hata değildir.** Ödeme ya yoldadır ya da onu şu an gönderemiyoruz
ve para hareket etmemiştir. İkinci kod, `/verify` cevabında `invalidReason` olarak da gelebilir. Birkaç saniye sonra
aynı isteği yeniden gönder; cevap `/verify` isteğinden geldiyse bunu işi yapmadan önce yap. Nedeni mesaj alanında yazar. Tekrarlamak güvenlidir, çünkü imzalı bir ödeme parayı yalnızca bir kez hareket
ettirebilir. Diğer cevaplar [Hatalar ve sınırlar](/tr/docs/sellers/errors) sayfasında.

</div>

## Ne kadar tutar

Her başarılı tahsilat için gerçek gas maliyetinin 1.25 katını ödersin; ücret en az 0.001 USDC'dir. Kontroller, başarısız ödemeler ve reddedilen
istekler ücretsizdir. Agent 0.01 USDC öderse sana da 0.01 USDC gelir. Ölçtüğümüzde 1.000 tahsilat yaklaşık 1.60 USDC tuttu. Ücretlerin nasıl
çekildiği: [Ücretler ve kredi](/tr/docs/sellers/fees).

## Güvenlik

- **Anahtar para hareket ettiremez.** Anahtarla yalnızca bir ödemeyi tahsil etmemiz istenebilir, tahsilat da yalnızca senin adreslerine yapılır. Sızarsa panelden iptal et.
- **Ücret izni bir tavandır.** Yalnızca gerçekten biriken ücretleri, iznin limitleri içinde çekebiliriz; izni istediğin an iptal edebilirsin.
- **Satıcılar birbirinden ayrı tutulur:** başarısız ödemeler satıcı bazında izlenir ve önlem ilgili satıcı için alınır. Bu sırada o satıcının bazı ödemeleri birkaç saniye daha uzun sürebilir ya da alıcının yeniden denemesi gerekebilir.

Gerisi, bazı ödemelerin üzerinden geçtiği sözleşme de dahil, [Mimari ve güvenlik](/tr/docs/security) sayfasında.

## Gerçek para olmadan dene

Aynı servis Base Sepolia'da çalışır: panel [testnet.allotr.xyz/app](https://testnet.allotr.xyz/app/), facilitator
`https://facilitator-testnet.allotr.xyz`, ağ `eip155:84532`. Oradaki anahtarlar `alk_test_` ile başlar.
