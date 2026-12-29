---
title: "Approvals and safeguards"
description: "When a payment waits for your signature, how bad sellers are kept away, and what each check can and can't do."
---

Your AI model decides what to buy. It doesn't decide what it's allowed to spend. All of these run in the MCP server. The on-chain grant is the last line in every case.

<a id="approval"></a>

## Payments that wait for you

<ol class="flow">
<li data-from="AI tool" data-to="Allotr"><span>Asks for a payment above the threshold. Nothing is paid</span></li>
<li data-from="You" data-to="Allotr"><span>You approve it in the panel with your wallet</span></li>
<li data-from="AI tool" data-to="Seller"><span>Repeats the same call, and now it pays</span></li>
</ol>

A single payment above the threshold (default 25% of the task budget; under
**Settings** you can set it from 1% to 100% or turn it off) isn't made. It waits under **Activity → Approvals** until
you approve it with a wallet signature. Then tell your AI tool that you approved, and it repeats the same call. No
answer, no payment. A request expires after 1 hour, an approval after 15 minutes, and each approval works once. We
don't email you about waiting payments: your AI tool tells you, and the panel shows a notice. Turning approval off
also needs a wallet signature; with it off, the limits are the task budget and the on-chain grant.

<a id="sellers"></a>

## Who your agents pay

### Your own blocklist

A seller that takes payment without delivering gets a strike (proven on-chain); repeated
strikes ban it for 24 hours, then 7 days, then permanently.

### Shared reputation

Each account's blocklist evidence is combined. When 10 different accounts report the same
seller within 30 days, the seller is flagged for everyone until it's reviewed.

### Verified sellers

Sellers can prove their domain and payout address in the Allotr directory, and your agent sees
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
your blocklist records it; asking for the money back is between you and the seller.

<div class="note">

Running several sub-agents? [Pro](/docs/pro) adds a share for each one, alerts for unusual behavior and pausing.

</div>
