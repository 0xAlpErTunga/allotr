---
title: "Approvals and safeguards"
description: "When a payment waits for your signature, how bad sellers are kept out, and what each check can and can't do."
---

Your AI model decides what to buy. It doesn't decide what it's allowed to spend. The safeguards below all run in the MCP server; in every case, the on-chain grant is the last line of defense.

<a id="approval"></a>

## Payments that wait for you

<ol class="flow">
<li data-from="AI tool" data-to="Allotr"><span>Requests a payment above the threshold. Nothing is paid</span></li>
<li data-from="You" data-to="Allotr"><span>You approve it in the panel with your wallet</span></li>
<li data-from="AI tool" data-to="Seller"><span>Repeats the same call, and this time it pays</span></li>
</ol>

A single payment above the threshold (default 25% of the task budget; under
**Settings** you can set it from 1% to 100% or turn it off) isn't made right away. It waits under **Activity → Approvals** until
you approve it with a wallet signature. Then tell your AI tool that you've approved it, and it repeats the same call. If you
don't respond, nothing is paid. A request expires after 1 hour and an approval after 15 minutes; each approval works once. We
don't email you about waiting payments: your AI tool tells you, and the panel shows a notice. Turning approval off
also needs a wallet signature; with it off, the only limits are the task budget and the on-chain grant.

<a id="sellers"></a>

## Who your agents pay

### Your own blocklist

A seller that takes payment without delivering gets a strike (proven on-chain); repeated
strikes ban it for 24 hours, then 7 days, then permanently.

### Shared reputation

Blocklist evidence from all accounts is combined. When 10 different accounts report the same
seller within 30 days, the seller is flagged for everyone until it's reviewed.

### Verified sellers

Sellers can prove their domain and payment address in the Allotr directory, and your agent sees
whether a seller is verified before it pays. In the default *open* mode you choose what happens with suspended or
flagged sellers: warn, require approval (the default) or block. In *verified* mode your agents pay only verified
sellers. Both are under **Settings** in the panel.

<a id="calls"></a>

## What a paid call can't do

### Safe fetching

Paid calls only go to public https addresses, and redirects are never followed, so a payment
signature can't be passed on to another site.

### Prompt injection

Text from sellers in listings and error messages is cleaned up, and payment limits never
depend on what the model decides.

<a id="reverse"></a>

## Can a payment be reversed?

No. A payment is final once it's on-chain. If a seller takes the money without delivering,
your blocklist records it; getting your money back is between you and the seller.

<a id="report"></a>

## Report a bad answer

Paid for an answer that was empty, wrong or about something else? In the panel, open **Activity**, choose the task and press
**Report a problem** next to the payment. You can report each payment once, up to 90 days after it.

We receive the address of the payment, including what was asked, and whatever you write. The seller isn't told who reported it. We look at the
reports ourselves and decide what to do: nothing happens to a seller automatically, and a report doesn't bring the money back.

<div class="note">

Running several sub-agents? [Pro](/docs/pro) adds a separate share for each one, unusual-behavior alerts and pausing.

</div>
