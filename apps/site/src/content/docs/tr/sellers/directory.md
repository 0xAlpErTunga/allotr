---
title: "Görünür ol ve doğrulan"
description: "Ücretli uç noktalarını agent'ların arama yaptığı kataloğa ekle, alan adının ve ödeme adresinin sana ait olduğunu kanıtla."
---

Agent'ların seni bulmasını ve sana güvenmesini sağlayan iki ayrı yol var. İkisi de ücretsiz.

| | Servis kataloğu | Doğrulanmış satıcı |
|---|---|---|
| Ne gösterir | Ücretli uç noktalarını ve fiyatlarını | Alan adınla ödeme adresinin aynı kişiye ait olduğunu |
| Nasıl girersin | Facilitator'ımızdan geçen ilk ödemeden sonra kendiliğinden | Alan adına koyduğun bir dosya ve bir imzayla |
| Facilitator'ımız gerekli mi? | Evet | Hayır |

<a id="catalog"></a>

## Kataloğa gir

Facilitator, ödemeleri kendi üzerinden tahsil edilen ücretli API adreslerini herkese açık bir **servis kataloğunda** toplar. Allotr kullanan agent'lar bu katalogda `list_services` ile arama yapar; katalog panelin Servisler sayfasında da görünür. Ücretsizdir, kayıt gerekmez.

Listelenmek için API adresini, 402 cevabında x402'nin [`bazaar` uzantısıyla](https://github.com/x402-foundation/x402/blob/main/specs/extensions/bazaar.md) tanımla. `@allotrxyz/server` kullanıyorsan adrese `discovery` ve `service` ekle:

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

Bu bilgiyi taşıyan ilk ödeme senin API anahtarınla tahsil edilince facilitator, adresi bir kez ödeme yapmadan çağırır. Adres 402 döndürüyor ve ödemenin hesabındaki izinli adreslerden birine yapılmasını istiyorsa listelenir. Fiyat, açıklama ve ad bu cevaptan okunur; alıcının gönderdiği bilgiden asla alınmaz.

- Yalnızca `https` ile açılan `GET` ve `POST` adresleri listelenir. Sorgu parametreleri kayda girmez; `/users/:id` gibi bir şablon tek kayıt olur.
- Kumar, bahis (oranlar ve tahmin piyasaları dahil) ve yetişkin içeriği sunan servisler ne burada ne de doğrulanmış satıcılar arasında listelenir.
- Adres günde bir kez yeniden kontrol edilir. Üst üste üç başarısız kontrolde ya da 30 gün ödeme gelmezse listeden çıkar, sonraki ödemeyle geri gelir.
- Panelde adreslerini ve listede olmayanların nedenini görebilir, birini ya da hepsini gizleyebilirsin: **Satıcı → Dizin**.
- `/settle` cevabındaki `EXTENSION-RESPONSES` başlığı (base64 JSON), bilginin kabul edilip edilmediğini söyler.

Kataloğu herkes okuyabilir:

```bash
curl "https://facilitator.allotr.xyz/discovery/search?query=weather"
curl "https://facilitator.allotr.xyz/discovery/resources?limit=20"
```

<a id="verified"></a>

## Doğrulanmış satıcı ol

Doğrulanmış satıcı, bir alan adının ve ödeme adreslerinin aynı kişiye ait olduğunu kanıtlamıştır. Bu sana şunları sağlar:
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
3. "Doğrula ve dizine ekle"ye bas. Onay beklemen gerekmez.

<div class="note care">

**Doğrulanmış olmak kimliği gösterir, kaliteyi değil.** 30 gün içinde 10 farklı hesap senin ödemeyi alıp teslimat yapmadığını
bildirirse bütün Allotr kullanıcıları için işaretlenirsin. Aynı sayfadan itiraz edebilirsin, inceleriz.

</div>

- Bir hesapta en fazla 10 alan adı, her birinde en fazla 5 ödeme adresi olabilir. Alt alan adı ayrı sayılır: ücretli API
  adreslerinin bulunduğu alan adını kaydet.
- Dosya günde bir kez kontrol edilir. Üst üste üç başarısız kontrolde alan adı askıya alınır ve sana e-posta göndeririz;
  dosya düzelince alan adın yeniden dizine döner.
