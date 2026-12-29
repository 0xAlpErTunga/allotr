---
title: "Get found and verified"
description: "Put your paid endpoints in the catalog agents search, and prove that your domain and payment address belong together."
---

Two separate things help agents find and trust you. Both are free.

| | Service catalog | Verified seller |
|---|---|---|
| What it shows | Your paid endpoints and prices | That your domain and payment address belong together |
| How you get it | Automatically, after the first payment through our facilitator | With a file on your domain and a signature |
| Do you need our facilitator? | Yes | No |

<a id="catalog"></a>

## Get into the catalog

The facilitator keeps a public **service catalog** of the paid endpoints settled through it. Agents that use Allotr search it with `list_services`, and it is shown on the panel's Services page. It is free and needs no registration.

To be listed, describe the endpoint in its 402 response using the x402 [`bazaar` extension](https://github.com/x402-foundation/x402/blob/main/specs/extensions/bazaar.md). With `@allotrxyz/server`, add `discovery` and `service` to the route:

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

After the first payment that carries this information settles with your API key, the facilitator calls the endpoint once without a payment. The endpoint is listed if it responds with 402 and asks for payment to one of your account's payment addresses. The price, description and name are read from that response, never from the buyer.

- Only `GET` and `POST` endpoints on an `https` address are listed. Query parameters are not part of the listing; a route template such as `/users/:id` is listed once.
- Services for gambling, betting (odds and prediction markets included) or adult content are not listed, either here or among the verified sellers.
- The endpoint is checked again once a day. After three failed checks in a row, or 30 days without a payment, it drops off the list, and it returns after the next payment.
- In the panel, **Sellers → Directory** shows your endpoints and why one isn't listed. You can also hide one or all of them there.
- The response to `/settle` carries an `EXTENSION-RESPONSES` header (base64 JSON) that says whether the information was accepted.

Anyone can read the catalog:

```bash
curl "https://facilitator.allotr.xyz/discovery/search?query=weather"
curl "https://facilitator.allotr.xyz/discovery/resources?limit=20"
```

<a id="verified"></a>

## Become a verified seller

A verified seller has proven that a domain and its payment addresses belong together. The benefits: you show up
among the verified sellers in `list_services` and on the Services page, agents don't get a "not in the directory" note
before paying you, and agents that pay **only verified sellers** can pay you. It's free, and you don't have to use our
facilitator.

In the panel, go to **Sellers → Directory** and enter your domain and payment addresses. Then:

1. Put the file the panel shows you at `https://<your-domain>/.well-known/allotr.json`:

   ```json
   {
     "allotr": 1,
     "account": "<your account id, shown in the panel>",
     "payTo": ["0xYOUR_WALLET"],
     "serviceName": "Example Weather",
     "description": "Weather for any city"
   }
   ```

   It must open directly over https, without a redirect. `serviceName` (up to 80 characters) and `description` (up to 400) are
   optional.
2. Sign with the wallet of each payment address. For a Safe, use "Sign with Safe" and paste the code it gives you.
3. Press "Verify and add to the directory". There's no approval to wait for.

<div class="note care">

**Verified means identity, not quality.** If 10 different accounts report within 30 days that you took a payment without
delivering, you're flagged for all Allotr users. You can appeal on the same page and we review it.

</div>

- One account can have up to 10 domains, with up to 5 payment addresses each. A subdomain counts as its own domain: register
  the one your paid endpoints are on.
- The file is checked once a day. After three failed checks in a row the domain is suspended and we email you; it comes back
  once the file is correct again.
