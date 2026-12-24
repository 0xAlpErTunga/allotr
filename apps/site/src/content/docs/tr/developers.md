---
title: "Geliştiriciler: açık kaynak paketler"
description: "x402 istemcisini, sunucu ara katmanını, facilitator çekirdeğini ve sözleşme SDK'sını Allotr hesabı olmadan kendi kodunda kullan."
order: 22
group: reference
---

Allotr'un ödemeleri imzalayan, denetleyen ve tahsil eden parçaları npm'de açık kaynak paketlerdir. Bunları kendi kodunda **Allotr
hesabı olmadan** kullanabilirsin: anahtarların sende kalır ve facilitator'ımızı ya da relay'imizi sen seçmedikçe hiçbir şey
sunucularımıza istek göndermez. Lisans Apache-2.0.

| Paket | Ne yapar |
|---|---|
| [`@allotrxyz/client`](https://www.npmjs.com/package/@allotrxyz/client) | agent'lar için: 402 yanıtlarını koyduğun sınırlar içinde öder (bütçe, fiyat sınırı, onay, kara liste) |
| [`@allotrxyz/server`](https://www.npmjs.com/package/@allotrxyz/server) | API'ler için: bir API adresini ücretli yapar (Hono ara katmanı) |
| [`@allotrxyz/facilitator`](https://www.npmjs.com/package/@allotrxyz/facilitator) | API'ler için: ödemeleri kendi sürecinde doğrular ve tahsil eder |
| [`@allotrxyz/spend-controller`](https://www.npmjs.com/package/@allotrxyz/spend-controller) | [SpendController sözleşmesi](/tr/docs/spend-controller) için okuma ve imzalama |
| [`@allotrxyz/delegation`](https://www.npmjs.com/package/@allotrxyz/delegation) | MetaMask delegation ve Coinbase harcama izinleri için isteğe bağlı uyarlayıcılar |
| [`@allotrxyz/shared`](https://www.npmjs.com/package/@allotrxyz/shared) | diğerlerinin ortak kullandığı: ağlar, USDC adresleri, x402 tipleri |

Paketler Node 22 ve üstü için ES modülleridir. Bir süreç tek bir ağda çalışır; ağı `ALLOTR_NETWORK` ortam değişkeni seçer: `base` ya
da test USDC'si için `base-sepolia` (varsayılan). Değişkeni süreç başlamadan ayarla.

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

Agent'ın adresinde az USDC tut: burada sınırlar zincirde değil, senin programında durur. ETH gerekmez; gas'ı satıcının
facilitator'ı öder.

**Politika**

| Seçenek | Ne yapar |
|---|---|
| `assets` | harcanabilecek token ve ağlar (zorunlu) |
| `maxPerRequest` | tek ödemenin en fazla tutarı |
| `budget` | toplamda (`"total"`) ya da son 24 saatte (`"24h"`) en fazla tutar |
| `confirmAbove` | eşiğin üstündeki ödemeden önce senin fonksiyonuna sorar |
| `allowedHosts`, `allowedPayTo` | sadece bu sitelere ya da adreslere öder |
| `maxValiditySeconds` | imzalı ödemenin ne kadar geçerli kalacağı (varsayılan 120) |

**Bilmende yarar var**

- **Bütçe imzadan önce ayrılır.** Satıcı ödemeyi onaylamazsa tutar, imzanın süresi dolana kadar ayrılmış kalır; çünkü satıcı onu
  hâlâ kullanabilir. Sonra `paidFetch.reconcile()` zincire bakıp serbest bırakır. Bunun için bir zincir okuyucusu gerekir;
  aşağıda.
- **Defter varsayılan olarak bellekte durur.** Yukarıdaki gibi dosyaya yazarsan bütçe yeniden başlatmada sıfırlanmaz.
- **Yönlendirmeler izlenmez;** böylece imza başka bir siteye aktarılamaz.
- **Ödemeyi alıp teslim etmeyen satıcılar** kara listeye girer (`paidFetch.blocklist`): 7 gün içinde iki ceza puanı 24 saat, sonra
  7 gün, sonra süresiz yasak getirir.

Ödemeleri zincirden kontrol etmek için bir viem istemcisinden üretilen iki fonksiyon ver:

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

`@allotrxyz/server` barındırılan bir facilitator'la ([örnek](/tr/docs/sellers#allotrxyzserver)) ya da senin sürecinde çalışan
biriyle kullanılır:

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

Bu anahtar sadece gas öder; ödemeler doğrudan `payTo` adresine gider. Bunun için ayrı bir anahtar kullan, anahtar başına tek süreç
çalıştır ve kendi RPC adresini `BASE_MAINNET_RPC_URL` ile ver. Bu bölüm Node 24 ve üstünü ister (yerleşik SQLite'ı kullanır).

Varsayılan olarak ödeme doğrulanır, isteğin işlenir ve yalnızca başarılıysa tahsil edilir. Yapması pahalı işlerde adrese
`flow: "upfront"` verirsen önce tahsil edilir.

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
durur ve kendi makinende çalıştırılabilir; neye ihtiyaç duyduklarını
[Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md) belgesi (İngilizce) listeler. Lisansları
(FSL-1.1-ALv2) onları rakip bir hizmet olarak sunmaya izin vermez; her sürüm iki yıl sonra Apache-2.0 olur.

Hata mı buldun, eksik mi gördün? GitHub'da bir issue aç. Güvenlik sorunlarını ise
[security@allotr.xyz](mailto:security@allotr.xyz) adresine yaz.
