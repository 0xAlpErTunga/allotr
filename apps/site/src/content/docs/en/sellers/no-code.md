---
title: "Sell without code"
description: "Put a price on an API you already run. Agents pay per call; your server stays as it is."
---

If your API works with a key, you can sell it without touching it. Agents call an address of ours, we take the payment, call your
API with your key and pass the answer on. If your API doesn't answer properly, nobody pays.

<ol class="flow">
<li data-from="Agent" data-to="Allotr"><span>Calls <code>https://your-name.allotrapis.com/weather</code> and pays the price</span></li>
<li data-from="Allotr" data-to="Your API"><span>Checks the payment, then calls your API with your key</span></li>
<li data-from="Your API" data-to="Allotr"><span>Answers with JSON</span></li>
<li data-from="Allotr" data-to="Your wallet"><span>Settles the payment: the full price arrives at your address</span></li>
<li data-from="Allotr" data-to="Agent"><span>Delivers the answer with a receipt</span></li>
</ol>

## Does your API fit?

| | |
|---|---|
| Method | `GET` |
| Answer | JSON, up to 1 MB, within 12 seconds, without redirects |
| Key | In a header (`Authorization: Bearer …` or one you name) or in the address (`?key=…`) |
| Endpoints | Up to 5, with up to 10 inputs each |
| Price | 0.01 to 100 USDC per call |
| Address | On a domain you control over https, so you can prove that it's yours |

If one of these doesn't fit, [use your own server](/docs/sellers#connect-your-server) instead.

## Put it on sale

You need a payment address and a [fee grant](/docs/sellers#set-up-your-account) first. Then open **Sellers → Sell without code** in
the panel.

<ol class="steps">
<li>

### Show that the address is yours

Enter your API's address and leave a proof there. The panel fills in your account id.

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

### Give your API's key

Create a separate key for Allotr, so you can turn it off at any time. We store it encrypted and send it only to the address you
just proved. The panel can't show it again.

</li>
<li>

### Describe what you sell

For each endpoint, say what it returns, set a price and list the inputs a buyer can send. Agents read this text to decide whether
to buy and how to call you, so be concrete. Press **Try it** to see what your API answers.

</li>
<li>

### Publish

Choose a name for your address, for example `your-name.allotrapis.com`. It can't be changed later. Accept the
[Seller Terms](/seller-terms/) with a signature. We look at every new service before it goes on sale, and write to you if your
account has an email address.

</li>
</ol>

Once it's on sale, ask your own AI tool to buy from it:

```
Use Allotr to call https://your-name.allotrapis.com/weather and show me the result
```

## When a buyer pays, and when not

| Your API | Buyer pays? | What the buyer gets |
|---|---|---|
| Answers with JSON | Yes | The answer and a receipt |
| Says the input is wrong (most 4xx codes) | No | Your error message, if it's short JSON |
| Refuses your key (401, 402, 403) | No | "This API didn't give a usable answer" |
| Fails (5xx), redirects or takes over 12 seconds | No | The same, or "took too long" |
| Answers with something other than JSON | No | The same |

<div class="note care">

**An empty answer is still an answer.** We check that it's JSON, not what it says. If you have nothing for a request, answer with
an error code such as 404, so the buyer isn't charged for `{}`.

</div>

In rare cases your API does the work and the payment then fails. The buyer doesn't get the answer, and that call isn't paid.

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

Your fee grant has to cover the fee of a sale. If you sell something expensive, give it a higher daily limit: 2% of a
100 USDC call is already 2 USDC. The panel tells you when it's too low.

</div>

## Change, pause or stop

- **Price:** change it in the panel with a signature. It's live within a minute.
- **Anything else,** such as an endpoint or a description: we look at it again, and sales wait until then.
- **Key:** the new one is tried on your API before it replaces the old one.
- **Pause** stops sales until you start them again. **Delete** also erases your key. The address name stays yours.

## What you can't sell

Gambling, betting and prediction markets, adult content, other people's data or content, and anything illegal. The full list is in
the [Seller Terms](/seller-terms/). It covers what your API answers, not only how you describe it.

## Is my key safe?

- It's encrypted, and only sent to the address you proved.
- Redirects aren't followed, so the key can't travel to another site.
- If an answer from your API contains the key, the answer isn't passed on.
- Buyers can't choose what we call: only your endpoints and the inputs you listed go through.
