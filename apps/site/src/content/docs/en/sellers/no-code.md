---
title: "Sell without code"
description: "Put a price on an API you already run. Agents pay per call; your server stays as it is."
---

If your API uses a key, you can sell it without touching it. Agents call an address we provide; we take the payment, call your
API with your key and pass the response on. If your API doesn't respond properly, nobody pays.

<ol class="flow">
<li data-from="Agent" data-to="Allotr"><span>Calls <code>https://your-name.allotrapis.com/weather</code> and pays the price</span></li>
<li data-from="Allotr" data-to="Your API"><span>Checks the payment, then calls your API with your key</span></li>
<li data-from="Your API" data-to="Allotr"><span>Responds with JSON</span></li>
<li data-from="Allotr" data-to="Your wallet"><span>Settles the payment: the full price arrives at your address</span></li>
<li data-from="Allotr" data-to="Agent"><span>Delivers the response with a receipt</span></li>
</ol>

## Does your API fit?

| | |
|---|---|
| Method | `GET` |
| Response | JSON, up to 1 MB, within 12 seconds, without redirects |
| Key | In a header (`Authorization: Bearer …` or one you name) or in the address (`?key=…`) |
| Endpoints | Up to 5, with up to 10 inputs each |
| Price | 0.01 to 100 USDC per call |
| Address | https, on a domain you control, so you can prove that it's yours |

If your API doesn't fit one of these, [use your own server](/docs/sellers/server) instead.

## Put it on sale

You need a payment address and a [fee grant](/docs/sellers#set-up-your-account) first. Then open **Sellers → Sell without code** in
the panel.

<ol class="steps">
<li>

### Show that the address is yours

Enter your API's address and put a proof on its domain. The panel fills in your account id.

<div class="tabs">
<div data-label="With a file">

Put the file the panel shows you at this address on your API's domain:

```
https://api.example.com/.well-known/allotr.json
```

</div>
<div data-label="With a DNS record">

Add a TXT record where you manage your domain. It can take a few minutes to show up.

```
_allotr.api.example.com   TXT   allotr-account=<your account id>
```

</div>
</div>

Leave the proof in place, because we check it once a day. If it disappears, sales pause until it's back.

</li>
<li>

### Enter your API's key

Create a separate key for Allotr, so you can turn it off at any time. We store it encrypted and send it only to the address you
just proved. The panel can't show it again.

</li>
<li>

### Describe what you sell

For each endpoint, say what it returns, set a price and list the inputs a buyer can send. Agents read this text to decide whether
to buy and how to call you, so be concrete. Press **Try it** to see what your API returns.

After the test, we also suggest [rules for your answers](#rules). Remove the ones that aren't true every time.

</li>
<li>

### Publish

Choose a name for your address, for example `your-name.allotrapis.com`. It can't be changed later. Accept the
[Seller Terms](/seller-terms/) with a signature. We review every new service before it goes on sale, and email you if your
account has an email address.

</li>
</ol>

Once it's on sale, ask your own AI tool to buy from it:

```
Use Allotr to call https://your-name.allotrapis.com/weather and show me the result
```

## When a buyer pays, and when they don't

| Your API | Buyer pays? | What the buyer gets |
|---|---|---|
| Responds with JSON that has something in it | Yes | The response and a receipt |
| Responds with nothing (`{}`, `[]`, `null` or only empty fields) | No | A note that there's nothing for this request |
| Responds with only an error message | No | Your error message, if it's short |
| Breaks one of your [rules](#rules) | No | A note that says which field |
| Says the input is wrong (most 4xx codes) | No | Your error message, if it's short JSON |
| Rejects your key (401, 402, 403) | No | "This API didn't give a usable answer" |
| Fails (5xx), redirects or takes over 12 seconds | No | The same, or "took too long" |
| Responds with something other than JSON | No | The same |

<div class="note">

**Is "nothing found" something you sell?** Then say so in the response, for example with `{"results": [], "count": 0}` or
`{"found": false}`. That doesn't count as empty, and the buyer pays for it.

</div>

Every response with data in it is paid from the first call. The unpaid ones, meaning empty responses, error messages and wrong
inputs, are limited: after 50 of them in a day, a wallet can't call that API again until the next day (UTC). Each paid response
raises this limit by 10. This way, nobody can keep asking all day just to learn that there's no result.

In rare cases, your API does the work but the payment then fails. The buyer doesn't get the response, and you aren't paid for that call.

<a id="rules"></a>

## Rules for your answers

When you try an endpoint, we suggest a few simple rules from what your API returned, for example:

- the response names the city that was asked for
- `updated` is at most 1 hour old
- `temp` is between -130 and 350
- `wind.speed` isn't empty

You decide which ones stay. We check them in every response, before the buyer pays. If a response breaks one, the buyer doesn't
get it and isn't charged, and the panel shows you which field it was. These responses count toward the same daily limit as the other unpaid ones.

For the first ten sales, we only watch. If one of those responses breaks a rule, that rule is dropped, since it wasn't true every time.
After that, buyers can see your rules on your service's page. The rules catch mix-ups and stale data. They can't tell whether a value is true.

## What it costs

You pay 2% of each sale plus the settlement fee, which covers the network cost and is at least 0.001 USDC. For one call at
0.05 USDC:

| | |
|---|---|
| The buyer pays, and you receive | 0.05 USDC |
| Allotr's share, 2% | 0.001 USDC |
| Settlement fee, about | 0.0016 USDC |
| **You keep, about** | **0.0474 USDC** |

The full price arrives at your address. Both fees are collected later from your fee grant. No sale, no fee.

<div class="note">

Your fee grant has to cover the fees on each sale. If you sell something expensive, give it a higher daily limit: 2% of a
100 USDC call is already 2 USDC. The panel tells you when it's too low.

</div>

## Change, pause or stop

- **Price:** change it in the panel with a signature. It's live within a minute.
- **Anything else,** such as an endpoint or a description: we review it again, and sales are paused until we have.
- **Key:** we try the new one on your API before it replaces the old one.
- **Pause** stops sales until you start them again. **Delete** also erases your key. The address name stays yours.
- **If we put a warning on your address,** you see it in the panel under **Sell without code**, and we email you if your account has an email address. Write what happened and press **Appeal**. The decision comes by email too.

## What you can't sell

Gambling, betting and prediction markets, adult content, other people's data or content, and anything illegal. The full list is in
the [Seller Terms](/seller-terms/). It covers what your API returns, not only how you describe it.

## Is my key safe?

- It's encrypted, and only sent to the address you proved.
- Redirects aren't followed, so the key can't end up at another site.
- If a response from your API contains the key, it isn't passed on.
- Buyers can't choose what we call: only your endpoints and the inputs you listed go through.
