---
title: "Satıcılar için: Allotr facilitator'ına geçiş"
description: "x402 ile ücret alan API'ler için kurulum, entegrasyon, ücretler, hata kodları ve web kancaları."
order: 10
group: sellers
---

API'n [x402](https://www.x402.org/) ile ücret alıyorsa (HTTP 402 → agent imzalı ödeme gönderir → sen tahsil edersin),
tahsilatı **Allotr facilitator'ı** yapabilir. Agent'ların ödemesi **doğrudan senin cüzdanına** gider; zincire işlemi biz
göndeririz, gas'ını biz öderiz. Senin sunucunda kripto altyapısı (RPC, gas cüzdanı, nonce yönetimi) gerekmez.

> **Base'de açık beta:** Base (`eip155:8453`), USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`; herkes hesap
> açabilir. Test USDC ile denemek için: `https://facilitator-testnet.allotr.xyz`, `eip155:84532`, anahtarlar
> `alk_test_` ile başlar.

| | |
|---|---|
| Facilitator adresi | `https://facilitator.allotr.xyz` |
| Panel | `https://app.allotr.xyz/app/sellers` |
| Protokol | x402 v2, `exact` şeması (EIP-3009 `transferWithAuthorization`) |
| Ücret | başarılı tahsilat başına **gerçek gas maliyeti × 1.25, en az 0.001 USDC**; doğrulama ücretsiz |

İçindekiler: [Nasıl çalışır](#nasıl-çalışır) · [Kurulum (panel)](#1-kurulum-panelde-bir-kez) ·
[Sunucuna bağla](#2-sunucuna-bağla) · [Agent'lar seni bulsun](#agentlar-seni-bulsun) ·
[Doğrulanmış satıcı ol](#doğrulanmış-satıcı-ol) · [Ücretler ve kredi](#ücretler-ve-kredi) ·
[Sonuçlar ve hata kodları](#sonuçlar-ve-hata-kodları) · [Web kancaları](#web-kancaları) · [Güvenlik](#güvenlik) ·
[Sık sorulanlar](#sık-sorulanlar)

---

## Nasıl çalışır

```
agent ──(1) GET /api/veri──────────────▶ senin sunucun ──▶ 402 + ödeme koşulları (fiyat, payTo = senin cüzdanın)
agent ──(2) imzalı ödeme (PAYMENT-SIGNATURE)▶ senin sunucun ──(3) POST /verify ─▶ Allotr facilitator
                                         senin sunucun: işi yapar
                                         senin sunucun ──(4) POST /settle + API anahtarı ─▶ Allotr facilitator ──▶ zincir
agent ◀──(5) veri + makbuz (PAYMENT-RESPONSE)── senin sunucun
                                         (sonra, isteğe bağlı) Allotr ──web kancası──▶ senin sunucun
```

- Agent Allotr'u bilmez ve bilmesi gerekmez; herhangi bir x402 istemcisiyle öder.
- Para agent'tan **doğrudan** senin `payTo` adresine geçer; Allotr parayı hiç tutmaz.
- Ücretimiz ödemeden kesilmez: agent 0.01 öderse sana 0.01 gelir. Ücretler ayrıca borç olarak yazılır ve verdiğin
  **ücret izninden** toplu çekilir ([aşağıda](#ücretler-ve-kredi)).

---

## 1. Kurulum (panelde, bir kez)

Tarayıcıda çalışan bir kripto cüzdanı gerekir (eklenti ya da cüzdan uygulamasının içindeki tarayıcı).
`https://app.allotr.xyz/app/sellers` adresine git, e-posta kodu, Google ya da cüzdanla giriş yap, ödemeleri aldığın cüzdanı
bağla. **Kurulum** sayfasında dört adım var:

Allotr [bazı ülkelerde](/tr/docs/troubleshooting#countries) kullanılamaz.

1. **Ücret izni.** "Allotr'a ücret izni ver" ile ücret toplayıcımıza, cüzdanından **sadece biriken facilitator ücretlerini**
   çekebileceği, limitli bir izin verirsin (zincirde, SpendController sözleşmesinde).
   - Hazır gelen değerler (günde en fazla 1 USDC, toplamda 5 USDC, 90 gün) bir öneridir; satış hacmine göre değiştir
     ([aşağıda](#ücretler-ve-kredi) kabaca hesap var). İzin sonradan düzenlenemez: farklı limit için yeni izin verip
     eskisini iptal edersin.
   - İki imza atarsın (USDC `permit` + izin); ETH gerekmez. Bu izin ücretsizdir, ama cüzdanında en az **0.10 USDC** olmalı
     (boş anahtarlarla spam'e karşı).
   - Öneri: izni **ödemeleri aldığın cüzdandan** ver; her satış oraya para getirir, ücretler de oradan karşılanır.
   - **İzin tükenirse tahsilatlar durur:** bir limit dolarsa, iznin süresi biterse ya da cüzdanında USDC azalırsa, yeni izin
     verene kadar yeni tahsilatlar 402 (`fee_credit_insufficient`) ile reddedilir. `fee_grant.low`
     [web kancası](#web-kancaları) seni önceden uyarır. İzni iptal etmek de tahsilatlarını durdurur.
2. **API anahtarı.** "Anahtar oluştur" (imza). Anahtar (`alk_live_…`) **bir kez** gösterilir; sunucunun gizli değerlerine
   kaydet. Aşağıdaki örnekler onu `ALLOTR_FACILITATOR_KEY` ortam değişkeninden okur. Her sunucu için ayrı anahtar kullan;
   en fazla 20 etkin anahtarın olabilir ve tek tek iptal edebilirsin.
3. **Ödeme adresleri (payTo).** Tahsilat sadece bu listedeki adreslere yapılır. İlk anahtarı oluşturunca bağlı cüzdanların
   kendiliğinden eklenir; başka adres eklemek ya da çıkarmak imza ister.
4. **Sunucuna ekle.** Bir sonraki bölüm.

**Genel bakış** sayfası son 7 günde tahsil edileni gösterir ve eksik adım varsa uyarır. **Tahsilatlar** her tahsilatı ücretiyle,
reddettiklerimizi nedeniyle listeler; CSV olarak da indirebilirsin.

---

## 2. Sunucuna bağla

Sunucunda değişen tek şey **facilitator adresi** ve `/settle` isteğine eklenen **API anahtarı** başlığı. Fiyatlar,
`payTo`, ücretli uçlar ve agent tarafı aynı kalır.

### Resmi x402 paketleri (`@x402/hono`)

`@x402/core` 2.31.0, `@x402/hono` 2.31.0, `@x402/evm` 2.31.0 ile canlıda doğrulandı:

```ts
import { Hono } from "hono";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { HTTPFacilitatorClient } from "@x402/core/server";

const facilitator = new HTTPFacilitatorClient({
  url: "https://facilitator.allotr.xyz",
  // /settle anahtar ister; /verify ve /supported açık.
  createAuthHeaders: async () => ({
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

### Diğer resmi paketler (`@x402/express`, `@x402/next` …)

Bu paketler de facilitator'la `@x402/core`'daki `HTTPFacilitatorClient` üzerinden konuşur; yukarıdaki gibi `url` ve
`createAuthHeaders` vermen yeterli. Sorun yaşarsan bize yaz.

### Başka bir dil / kendi x402 kodun

Facilitator standart x402 v2 HTTP arayüzünü sunar:

| Uç | Anahtar | Açıklama |
|---|---|---|
| `GET /supported` | hayır | desteklenen şema/ağ ve imzalayan adres |
| `POST /verify` | hayır | `{ x402Version, paymentPayload, paymentRequirements }` → `{ isValid, invalidReason?, invalidMessage?, payer? }` |
| `POST /settle` | **evet** | aynı gövde → `{ success, transaction, network, payer?, amount?, errorReason?, errorMessage? }` |
| `GET /pricing` | hayır | güncel tarife ve son 24 saatin ortalama ücreti |

`/settle` isteğine `Authorization: Bearer alk_live_…` başlığını ekle. Örnek:

```bash
curl https://facilitator.allotr.xyz/supported
curl https://facilitator.allotr.xyz/pricing
```

Önerilen sıra (varsayılan x402 akışı): **doğrula → işi yap → başarılıysa tahsil et**. Başarısız istekte tahsil etme.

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

---

## Agent'lar seni bulsun

Facilitator, kendi üzerinden tahsil edilen ücretli API adreslerinin herkese açık bir **servis kataloğunu** tutar. Allotr kullanan agent'lar bu katalogda `list_services` ile arama yapar; katalog panelin Servisler sayfasında da görünür. Ücretsizdir, kayıt gerekmez.

Listelenmek için API adresini, 402 yanıtında x402'nin [`bazaar` uzantısıyla](https://github.com/x402-foundation/x402/blob/main/specs/extensions/bazaar.md) tanımla. `@allotrxyz/server` kullanıyorsan adrese `discovery` ve `service` ekle:

```ts
"GET /api/weather": {
  price: "0.01", payTo: "0xYOUR_WALLET", description: "Weather for a city",
  discovery: {
    query: { city: { required: true, example: "istanbul", description: "City name" } },
    output: { example: { city: "istanbul", tempC: 14 } },
  },
  service: { serviceName: "Example Weather", tags: ["weather"] },
},
```

Bu bilgiyi taşıyan ilk ödeme senin API anahtarınla tahsil edilince facilitator adresi bir kez ödemesiz çağırır. Adres 402 dönüyor ve ödemeyi hesabının izinli adreslerinden birine istiyorsa listelenir. Fiyat, açıklama ve ad bu yanıttan okunur; alıcının gönderdiğinden asla alınmaz.

- Yalnızca `https` üzerindeki `GET` ve `POST` adresleri listelenir. Sorgu parametreleri kayda girmez; `/users/:id` gibi bir şablon tek kayıt olur.
- Kumar, bahis (oranlar ve tahmin piyasaları dahil) ve yetişkin içerik servisleri ne burada ne de doğrulanmış satıcılar arasında listelenir.
- Adres günde bir kez yeniden kontrol edilir. Üst üste üç başarısız kontrolde ya da 30 gün ödeme gelmezse listeden çıkar, sonraki ödemeyle geri gelir.
- Adreslerini, birinin neden listede olmadığını panelde görebilir, birini ya da hepsini gizleyebilirsin: **Satıcı → Dizin**.
- `/settle` yanıtı, bilginin kabul edilip edilmediğini söyleyen bir `EXTENSION-RESPONSES` başlığı (base64 JSON) taşır.

Kataloğu herkes okuyabilir:

```bash
curl "https://facilitator.allotr.xyz/discovery/search?query=weather"
curl "https://facilitator.allotr.xyz/discovery/resources?limit=20"
```

Katalogda olmak satıcının doğrulandığı anlamına gelmez. Onun için sonraki bölüme bak.

---

## Doğrulanmış satıcı ol

Doğrulanmış satıcı, bir alan adının ve ödeme adreslerinin aynı kişiye ait olduğunu kanıtlamıştır. Sana kazandırdığı:
`list_services` sonuçlarında ve Servisler sayfasında doğrulanmış satıcılar arasında çıkarsın, agent'lar sana ödemeden önce
"dizinde yok" notunu görmez ve **sadece doğrulanmış satıcılara** ödeyen agent'lar da sana ödeyebilir. Ücretsizdir ve
facilitator'ımızı kullanman gerekmez.

Panelde **Satıcı → Dizin**'e git, alan adını ve ödeme adreslerini yaz. Sonra:

1. Panelin gösterdiği dosyayı `https://<alan-adin>/.well-known/allotr.json` adresine koy:

   ```json
   {
     "allotr": 1,
     "account": "<panelde görünen hesap numaran>",
     "payTo": ["0xYOUR_WALLET"],
     "serviceName": "Example Weather",
     "description": "Weather for any city"
   }
   ```

   Dosya https üzerinden, yönlendirme olmadan doğrudan açılmalı. `serviceName` (en fazla 80 karakter) ve `description`
   (en fazla 400) isteğe bağlıdır.
2. Her ödeme adresinin cüzdanıyla imzala. Safe kullanıyorsan "Safe ile imzala"yı seç ve verdiği kodu yapıştır.
3. "Doğrula ve dizine ekle"ye bas. Onay beklemezsin.

- Bir hesapta en fazla 10 alan adı, her birinde en fazla 5 ödeme adresi olabilir. Alt alan adı ayrı sayılır: ücretli API
  adreslerinin bulunduğu alan adını kaydet.
- Dosya günde bir kez kontrol edilir. Üst üste üç başarısız kontrolde alan adı askıya alınır ve sana e-posta göndeririz;
  dosya düzelince geri gelir.
- **Doğrulanmış olmak kimliği gösterir, kaliteyi değil.** 30 gün içinde 10 farklı hesap senin ödemeyi alıp teslim etmediğini
  bildirirse bütün Allotr kullanıcıları için işaretlenirsin. Aynı sayfadan itiraz edebilirsin, inceleriz.

---

## Ücretler ve kredi

**Ücret:** başarılı her tahsilat için, o işlemin **gerçek** gas maliyeti (L2 yürütme + L1 veri ücreti, makbuzdan) ×
ETH/USD (Chainlink) × **1.25**, en az **0.001 USDC**. Doğrulama (`/verify`), başarısız tahsilat ve reddedilen istek
ücretsizdir. Ücretsiz kota yok. Güncel değerler: `GET /pricing`.

Gas'ın üstündeki %25, Allotr'un payıdır. Ölçülmüş bir tahsilatla örnek (yaklaşık 86 bin gas, tanesi yaklaşık
0.00128 USDC gas): 1.000 tahsilat sana yaklaşık **1.60 USDC** tutar; bunun 1.28 USDC'si ağa ödenen gas, **0.32 USDC**'si
Allotr'da kalır. Gas fiyatı değiştikçe rakamlar da değişir; gas maliyeti 0.0008 USDC'nin altına inerse en az 0.001
kuralı geçerli olur ve 1.000 tahsilat 1 USDC tutar.

**Toplama:** ücretler önce borç olarak birikir; borç **çekim eşiğini** geçince (en az 0.10 USDC, gas yükselirse daha
fazla) ya da en eski ücret 24 saati doldurunca, ücret toplayıcı tek işlemle ücret izninden çeker. Çekimi Allotr kendi
gas'ıyla gönderir. Örnek: günde 1000 tahsilat yapan satıcıdan günde ~16 çekim, günde 20 tahsilat yapandan günde 1 çekim.

**Kredi kontrolü:** her `/settle`'dan önce, ödenmemiş borcun + bu tahsilatın en büyük olası ücretinin şunların en
küçüğüne sığdığı kontrol edilir:

- ücret izinlerinden şu an çekilebilecek tutar (izin limiti, cüzdanındaki USDC, sözleşmeye verdiğin allowance),
- **borç tavanı:** yeni hesapta eşiğin 1.25 katı; en az 1 USDC ödemiş, 7 günlük ve son çekimi başarısız olmamış
  hesapta en az 1 USDC (eşiğin 3 katı).

Sığmazsa tahsilat **hiç gönderilmez** ve 402 döner (aşağıda). Yani ücret izni tükenirse ya da süresi biterse satışların
durur; bunun olmaması için limiti satış hacmine göre geniş tut ve `fee_grant.low` uyarısını dinle. İzin limitini dar tutma: limit fatura değil üst sınırdır,
sadece biriken gerçek ücret çekilir. Kabaca: günlük limit ≈ günlük tahsilat sayısı × ortalama ücret (`/pricing`) × 3,
en az 1 USDC (ör. günde 1000 tahsilat × ~0.0015 → ~5 USDC).

---

## Sonuçlar ve hata kodları

Geçersiz ödeme bir HTTP hatası değildir: `/verify` ve `/settle` **200** döner, sonuç gövdededir.

- `/verify`: `isValid`; yanlışsa `invalidReason`.
- `/settle`: `success`; yanlışsa `errorReason`.

En sık göreceğin nedenler:

- **`address_not_allowed`**: alıcının ya da senin adresin bir yaptırım listesinde. Teslim etme; yeniden sormak sonucu değiştirmez.
- **`insufficient_funds`**: alıcının yeterli USDC'si yok. Yeniden 402 dön.
- **`invalid_exact_evm_payload_authorization_valid_before`**: imzalı ödemenin süresi dolmuş. Yeniden 402 dön; işin uzun
  sürüyorsa `maxTimeoutSeconds`'ı büyüt.
- **`invalid_exact_evm_payload_authorization_value_mismatch`** ya da **`invalid_exact_evm_payload_recipient_mismatch`**:
  tutar ya da adres senin istediğin değil. Teslim etme; `/verify` ve `/settle`'a aynı koşulları gönderdiğini kontrol et.
- **`invalid_exact_evm_nonce_already_used`** ya da **`duplicate_settlement`**: bu ödeme daha önceki bir istek için zaten
  tahsil edilmiş. İkinci kez teslim etme.
- **`settlement_pending`**: işlem gönderildi ama henüz onaylanmadı; işlem numarası `transaction`'da. Birkaç saniye sonra aynı
  `/settle` isteğini yeniden gönder.
- **`settlement_in_progress`**: aynı ödeme şu an tahsil ediliyor. Birkaç saniye sonra aynı `/settle` isteğini yeniden gönder.
- **`invalid_exact_evm_facilitator_insufficient_balance`**: sorun bizim tarafımızda, ödeme geçerli. Kısa süre sonra yeniden
  dene.

Bir `/settle` isteğini tekrarlamak güvenlidir: imzalı bir ödeme parayı yalnızca bir kez hareket ettirir ve senden tek ücret
alınır.

HTTP hataları isteğin kendisiyle ilgilidir:

| Kod | `error` | Anlamı | Ne yapmalı |
|---|---|---|---|
| 400 | — | gövde biçimsiz (`x402Version`, `paymentPayload`, `paymentRequirements` yok) | isteği düzelt |
| 401 | `api_key_required` | `/settle`'da anahtar yok, geçersiz ya da iptal edilmiş | panelden anahtar oluştur / kontrol et |
| 402 | `fee_credit_insufficient` | ücret kredisi yetmiyor: ücret izni yok, izinde yeterli kalan yok ya da borç tavanında | `message` alanına bak; panelden yeni izin ver (Kurulum, 1. adım); borç tavanındaysa çekimden sonra düzelir |
| 403 | `pay_to_not_allowed` | `payTo` izinli adreslerde değil | panelden adresi ekle (Kurulum, 3. adım) |
| 403 | `region_blocked` | hesap bir haftadan uzun süredir [hizmet vermediğimiz bir ülkeden](/tr/docs/troubleshooting#countries) kullanılıyor | paneli başka bir ülkeden aç |
| 413 | — | gövde 16 KB'tan büyük | — |
| 429 | `rate_limited` | hız sınırı; `Retry-After` başlığı kadar bekle | — |
| 500 | `internal_error` | beklenmeyen hata | tekrar dene, sürerse bize yaz |
| 503 | `sanctions_unavailable` | yaptırım listesi şu an okunamıyor | bir dakika sonra yeniden dene |

**Hız sınırları:** IP başına dakikada 120 istek (`/verify`, `/supported`, `/pricing`); anahtar başına saniyede 10 ve
dakikada 300 tahsilat; geçersiz anahtarla deneme IP başına dakikada 30.

---

## Web kancaları

İsteğe bağlı. Bir olay olunca Allotr, panelde verdiğin **https** adresine imzalı bir JSON gönderir (POST). Agent'ın
ödeme akışını etkilemez: tahsilatın sonucunu sunucun `/settle` cevabından zaten anında öğrenir; web kancası muhasebe,
sipariş kaydı ve uyarı içindir.

Panelde: **Satıcı → Kurulum → Bildirimler** → adres ve olaylar → "Adres ekle (imza)". **İmza sırrı** (`whsec_…`) bir kez
gösterilir. "Deneme gönder" ile bir `ping` olayı yollayabilirsin.

| Olay | Ne zaman | `data` |
|---|---|---|
| `settlement.succeeded` | tahsilat zincirde; ücret hesaplanınca (birkaç saniye). Ücret 2 dakikada hesaplanamazsa `fee: null` | `transaction`, `payer`, `payTo`, `amount`, `fee`, `settledAt` |
| `settlement.failed` | `/settle` başarısız döndü (ödeme geçersiz, bakiye yok…) | `payer`, `payTo`, `amount`, `reason`, `transaction` |
| `settlement.rejected` | kredi yetmediği için tahsilat yapılmadı (402); hesap başına 10 dakikada en fazla bir | `payTo`, `amount`, `reason` |
| `fees.collected` | birikmiş ücretler ücret izninden çekildi | `collection`, `grantId`, `amount`, `transaction`, `charges` |
| `fee_grant.low` | ücret izinlerinden çekilebilecek tutar azaldı (borç tavanının 2 katının altı; bir kez) | `collectable`, `debtCap`, `grants` |
| `ping` | panelden deneme | `message` |

Tutarlar µUSDC (6 ondalık) dizgi olarak: `"1000"` = 0.001 USDC.

**Gövde:**

```json
{
  "id": "evt_…",
  "type": "settlement.succeeded",
  "created": 1795948688,
  "network": "eip155:8453",
  "data": { "transaction": "0x…", "payer": "0x…", "payTo": "0x…", "amount": "1000", "fee": "1824", "settledAt": 1795948687 }
}
```

**Başlıklar:** `Allotr-Signature: t=<unix sn>,v1=<hex>`, `Allotr-Event-Id`, `Allotr-Event-Type`.

**İmzayı doğrula** (`v1` = HMAC-SHA256(sır, `"<t>.<ham gövde>"`)). Gövdeyi JSON olarak ayrıştırmadan **önceki ham
metinle** doğrula; `t` 5 dakikadan eskiyse reddet (tekrar oynatmaya karşı):

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function allotrVerify(rawBody, signatureHeader, secret) {
  const { t, v1 } = Object.fromEntries(signatureHeader.split(",").map((p) => p.split("=")));
  if (!t || !v1 || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest();
  const given = Buffer.from(v1, "hex");
  return expected.length === given.length && timingSafeEqual(expected, given);
}
```

**Teslim kuralları:**

- **2xx** dön = teslim edildi. Diğer her şey (zaman aşımı 10 sn, 3xx dahil; yönlendirme izlenmez) yeniden denenir:
  30 sn, 2 dk, 10 dk, 30 dk, 1 sa, 3 sa, 6 sa, 12 sa (toplam 9 deneme, yaklaşık bir gün).
- **En az bir kez:** aynı olay birden çok kez gelebilir; `id` ile ayıkla. Sıra garanti değil.
- Adres 3 gün hiç teslim alamazsa kapanır; panelden yeniden açabilirsin. Panelde son teslimler ve hata nedenleri görünür.
- Adres herkese açık bir https adresi olmalı (yerel/özel ağ adresleri reddedilir). Hesap başına en fazla 5 adres.

---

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

---

## Sık sorulanlar

**Parayı Allotr mu tutuyor?** Hayır. Ödeme agent'tan doğrudan senin `payTo` adresine geçer.

**Ücret ödemeden mi kesiliyor?** Hayır. Ödemenin tamamı sana gelir; ücretler ayrıca, ücret izninden toplu çekilir.

**Neden ücret izni gerekiyor, fatura olmaz mı?** İzin, tahsilat gas'ını önden ödediğimiz için ödememe riskini küçük ve
önceden bilinen bir tutarla sınırlar (borç tavanı). Kart/fatura yok, hesap açmak dakikalar sürer.

**Alıcıya nasıl iade yaparım?** USDC'yi kendi cüzdanından alıcının adresine gönder (`/settle` cevabındaki `payer`). Ters
ibraz yoktur: tahsil edilmiş bir ödemeyi ne alıcı ne de biz geri çekebiliriz.

**Agent'ların Allotr kullanması gerekiyor mu?** Hayır. Agent herhangi bir x402 istemcisiyle öder; facilitator'ın kim
olduğunu bilmez.

**Başka bir facilitator'a geçebilir miyim?** Evet: sunucundaki facilitator adresini değiştir. Ücret iznini iptal etmeden
önce son ücretlerin çekilmesini bekle (en geç 24 saat; panelde "Ödenmemiş ücret" o zaman sıfır olur).

**Test ağı var mı?** Evet. Aynı hizmet Base Sepolia'da test USDC ile çalışır: panel `https://testnet.allotr.xyz/app/`,
facilitator `https://facilitator-testnet.allotr.xyz`, ağ `eip155:84532`. Oradaki anahtarlar `alk_test_` ile başlar.
