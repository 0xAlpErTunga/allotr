---
title: "Bulun ve doğrulan"
description: "Ücretli uç noktalarını agent'ların aradığı kataloğa koy, alan adınla ödeme adresinin sana ait olduğunu kanıtla."
---

Agent'ların seni bulmasına ve sana güvenmesine yarayan iki ayrı şey var. İkisi de ücretsiz.

| | Servis kataloğu | Doğrulanmış satıcı |
|---|---|---|
| Neyi gösterir | Ücretli uç noktaların ve fiyatları | Alan adınla ödeme adresin aynı kişiye ait |
| Nasıl olur | Facilitator'ımızdan geçen ilk ödemeden sonra kendiliğinden | Alan adındaki bir dosya ve bir imzayla |
| Facilitator'ımız gerekli mi? | Evet | Hayır |

<a id="catalog"></a>

## Kataloğa gir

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

<a id="verified"></a>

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

<div class="note care">

**Doğrulanmış olmak kimliği gösterir, kaliteyi değil.** 30 gün içinde 10 farklı hesap senin ödemeyi alıp teslim etmediğini
bildirirse bütün Allotr kullanıcıları için işaretlenirsin. Aynı sayfadan itiraz edebilirsin, inceleriz.

</div>

- Bir hesapta en fazla 10 alan adı, her birinde en fazla 5 ödeme adresi olabilir. Alt alan adı ayrı sayılır: ücretli API
  adreslerinin bulunduğu alan adını kaydet.
- Dosya günde bir kez kontrol edilir. Üst üste üç başarısız kontrolde alan adı askıya alınır ve sana e-posta göndeririz;
  dosya düzelince geri gelir.
