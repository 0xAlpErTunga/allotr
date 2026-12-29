---
title: "Geliştiriciler: açık kaynak paketler"
description: "x402 istemcisini, sunucu ara katmanını, facilitator çekirdeğini ve sözleşme SDK'sını Allotr hesabı olmadan kendi kodunda kullan."
---

Allotr'un ödemeleri imzalayan, denetleyen ve tahsil eden parçaları npm'de açık kaynak paketler olarak yayımlanır. Bunları kendi kodunda **Allotr
hesabı olmadan** kullanabilirsin: anahtarların sende kalır ve facilitator'ımızı ya da relay'imizi sen seçmedikçe hiçbir paket
sunucularımıza istek göndermez. Lisansları Apache-2.0'dır.

| Paket | Ne yapar |
|---|---|
| [`@allotrxyz/client`](https://www.npmjs.com/package/@allotrxyz/client) | agent'lar için: 402 cevabı gelince, koyduğun sınırlar içinde ödeme yapar (bütçe, fiyat sınırı, onay, kara liste) |
| [`@allotrxyz/server`](https://www.npmjs.com/package/@allotrxyz/server) | API'ler için: bir API adresini ücretli yapar (Hono ara katmanı) |
| [`@allotrxyz/facilitator`](https://www.npmjs.com/package/@allotrxyz/facilitator) | API'ler için: ödemeleri kendi sürecinde doğrular ve tahsil eder |
| [`@allotrxyz/spend-controller`](https://www.npmjs.com/package/@allotrxyz/spend-controller) | [SpendController sözleşmesi](/tr/docs/spend-controller) için okuma ve imzalama fonksiyonları |
| [`@allotrxyz/delegation`](https://www.npmjs.com/package/@allotrxyz/delegation) | MetaMask delegation ve Coinbase harcama izinleri için isteğe bağlı uyarlayıcılar |
| [`@allotrxyz/shared`](https://www.npmjs.com/package/@allotrxyz/shared) | diğer paketlerin ortak kullandıkları: ağlar, USDC adresleri, x402 tipleri |

Paketler Node 22 ve üstü için ES modülleridir. Bir süreç tek bir ağda çalışır; ağı `ALLOTR_NETWORK` ortam değişkeniyle
seçersin: `base` ya da test USDC'si için `base-sepolia` (varsayılan). Değişkeni süreç başlamadan önce ayarla.

> Paketler 0.1 sürümünde; ayrıntılar sürümler arasında değişebilir. Kullandığın sürümü sabitle.

---

## Hangisi bana lazım?

- **AI aracım API'lere ödesin:** pakete gerek yok. [Barındırılan MCP sunucusunu](/tr/docs/agents) bağla.
- **Kendi agent'ımı yazıyorum ve anahtarı onda duracak:** `@allotrxyz/client`.
- **API satıyorum:** bir facilitator'la birlikte `@allotrxyz/server` ya da resmi x402 paketleri. Bkz.
  [satıcı kılavuzu](/tr/docs/sellers).
- **Barındırılan bir facilitator'a bağlı kalmak istemiyorum:** sunucunun içinde `@allotrxyz/facilitator`.

---

## Kendi cüzdanı olan bir agent

```bash
npm install @allotrxyz/client viem
```

```ts
import { privateKeyToAccount } from "viem/accounts";
import { createPaidFetch, PolicyRejectedError, usdc, USDC_ASSET } from "@allotrxyz/client";
import { JsonFileLedgerStore } from "@allotrxyz/client/node";

const paidFetch = createPaidFetch({
  signer: privateKeyToAccount(process.env.AGENT_PRIVATE_KEY as `0x${string}`),
  policy: {
    assets: [USDC_ASSET],
    maxPerRequest: usdc("0.05"),
    budget: { limit: usdc("1"), window: "24h" },
    confirmAbove: { threshold: usdc("0.02"), confirm: ({ url, amount }) => askSomeone(url, amount) },
  },
  ledgerStore: new JsonFileLedgerStore("data/ledger.json"),
});

try {
  const res = await paidFetch("https://demo.allotr.xyz/api/joke");
  console.log(await res.json());
} catch (e) {
  if (e instanceof PolicyRejectedError) console.log("not paid:", e.message);
  else throw e;
}

// Kendi sorma yolun; true dışındaki her cevap "ödeme" demektir.
async function askSomeone(url: string, amount: bigint) {
  return false;
}
```

Agent'ın adresinde az USDC tut: burada sınırları zincir değil, senin programın uygular. ETH gerekmez; gas'ı satıcının
facilitator'ı öder.

**Politika**

| Seçenek | Ne yapar |
|---|---|
| `assets` | harcanabilecek token ve ağlar (zorunlu) |
| `maxPerRequest` | tek bir ödemede en fazla tutar |
| `budget` | toplamda (`"total"`) ya da son 24 saatte (`"24h"`) en fazla tutar |
| `confirmAbove` | eşiği aşan bir ödemeden önce senin fonksiyonuna sorar |
| `allowedHosts`, `allowedPayTo` | sadece bu sitelere ya da adreslere öder |
| `maxValiditySeconds` | imzalı ödemenin ne kadar geçerli kalacağı (varsayılan 120) |

**Bilmekte fayda var**

- **Bütçe imzadan önce ayrılır.** Satıcı ödemeyi onaylamazsa tutar, imzanın süresi dolana kadar ayrılmış kalır; çünkü satıcı imzayı
  hâlâ kullanabilir. Süre dolunca `paidFetch.reconcile()` zincire bakar ve tutarı serbest bırakır. Bunun için bir zincir
  okuyucusu gerekir; nasıl ekleneceği aşağıda.
- **Defter varsayılan olarak bellekte durur.** Yukarıdaki gibi dosyaya yazarsan program yeniden başlayınca bütçe sıfırlanmaz.
- **Yönlendirmeler izlenmez;** böylece imza başka bir siteye aktarılamaz.
- **Ödemeyi alıp teslimat yapmayan satıcılar** kara listeye girer (`paidFetch.blocklist`): 7 gün içinde iki ceza puanı alan
  satıcı önce 24 saat, sonra 7 gün, sonra da süresiz olarak yasaklanır.

Ödemeleri zincirden kontrol etmek için bir viem istemcisiyle oluşturduğun şu iki fonksiyonu ver:

```ts
import { createPublicClient, http, type Chain } from "viem";
import { base } from "viem/chains";
import { viemAuthorizationChecker, viemSettlementVerifier } from "@allotrxyz/client";

const chain = createPublicClient({ chain: base as Chain, transport: http() });
const checks = {
  isAuthorizationUsed: viemAuthorizationChecker(chain),
  verifySettlement: viemSettlementVerifier(chain),
};
// createPaidFetch({ ...checks, signer, policy })
```

---

## Kendi facilitator'ı olan ücretli bir API

`@allotrxyz/server` barındırılan bir facilitator'la ([örnek](/tr/docs/sellers/server#own-package)) ya da kendi sürecinde
çalıştırdığın bir facilitator'la kullanılır:

```bash
npm install @allotrxyz/server @allotrxyz/facilitator hono viem
```

```ts
import { Hono } from "hono";
import { paymentMiddleware } from "@allotrxyz/server";
import { createNodeFacilitator } from "@allotrxyz/facilitator/node";

const { facilitator } = createNodeFacilitator({
  privateKey: process.env.FACILITATOR_PRIVATE_KEY as `0x${string}`, // gas'ı öder: üzerinde biraz ETH tut
  dbPath: "data/settlements.db",
});

const app = new Hono();
app.use(
  paymentMiddleware(facilitator, {
    "GET /api/data": { price: "0.01", payTo: "0xYOUR_WALLET", description: "Example paid data" },
  }),
);
app.get("/api/data", (c) => c.json({ ok: true }));
```

Bu anahtar sadece gas öder; ödemeler doğrudan `payTo` adresine gider. Bunun için ayrı bir anahtar kullan, her
anahtarla tek bir süreç çalıştır ve kendi RPC adresini `BASE_MAINNET_RPC_URL` ile ver. Bu bölüm için Node 24 ya da üstü
gerekir (yerleşik SQLite kullanılır).

Varsayılan akışta önce ödeme doğrulanır, sonra istek işlenir ve ödeme yalnızca istek başarılıysa tahsil edilir. Maliyeti
yüksek işlerde API adresine `flow: "upfront"` eklersen tahsilat işten önce yapılır.

---

## İzinleri okumak

`@allotrxyz/spend-controller` sözleşmenin ABI'sini, izin okuma fonksiyonlarını ve bütün imzalı işlemlerin EIP-712 mesajlarını içerir:

```ts
import { createPublicClient, http } from "viem";
import { base } from "viem/chains";
import { availableToTopUp, readGrant } from "@allotrxyz/spend-controller";

const client = createPublicClient({ chain: base, transport: http() });
const grant = await readGrant(client, 1n);
console.log(grant.owner, grant.agent, await availableToTopUp(client, 1n)); // µUSDC olarak
```

---

## Bütün hizmeti kendin çalıştırmak

Barındırılan servisler (MCP sunucusu, panel, relay, facilitator) aynı [GitHub deposunda](https://github.com/0xAlpErTunga/allotr)
durur ve kendi makinende çalıştırılabilir; gerekenleri
[Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md) belgesinde (İngilizce) bulabilirsin.
Lisansları (FSL-1.1-ALv2) bunları rakip bir hizmet olarak sunmana izin vermez; her sürüm iki yıl sonra Apache-2.0 olur.

Hata mı buldun, eksik mi gördün? GitHub'da bir issue aç. Güvenlik sorunlarını ise
[security@allotr.xyz](mailto:security@allotr.xyz) adresine yaz.
