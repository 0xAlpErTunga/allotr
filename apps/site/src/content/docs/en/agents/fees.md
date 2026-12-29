---
title: "Fees for agents"
description: "0.25% of what your agents spend and 0.01 USDC per limit. What is charged, when, and what isn't."
---

| | Pay as you go |
|---|---|
| Usage fee (the relay sends the top-ups from your grant to the agent wallet and pays the gas) | 0.25% of what the agent spends, no minimum |
| Granting a spending permission (once per grant) | 0.01 USDC |
| Revocations | free |
| Refunds | free once the fees paid since the last refund reach 0.01 USDC (4 USDC of spending); below that, the difference is deducted from the refund, along with any unpaid usage fee |
| Transactions you send yourself | free (you pay the gas) |
| Number of transactions | unlimited |

<a id="example"></a>

## An example

You set one limit, and over a month your agents buy 1,000 answers at 0.01 USDC each:

| | |
|---|---|
| Paid to sellers | 10 USDC |
| Usage fee, 0.25% | 0.025 USDC |
| Creating the limit | 0.01 USDC |
| **Total** | **10.035 USDC** |

<a id="when"></a>

## When the usage fee is taken

The usage fee is charged only on money the agent actually pays out to services: spending 10 USDC costs 0.025 USDC.
There's no fee on money waiting in the agent wallet or refunded to you. The relay reads the agent wallet's outgoing
transfers on-chain (anything sent back to you doesn't count, no matter who sends it) and collects 0.25% of the
rest from your grant at the next top-up. If you stop and the remaining money is refunded, any unpaid fee is deducted
from the refund.

<a id="check"></a>

## How you can check it

Every fee and its recipient are written into the signed message and visible on-chain, and a fee taken from your grant
counts toward its limits (except the 0.01 USDC for creating it). The rate itself isn't in the contract: we set it, and we announce changes at least 30 days in advance
([terms](/terms)). As a safety check, our software refuses to sign a usage fee above 1% of what was spent.

<div class="note">

Sellers pay a different fee. See [Fees and credit](/docs/sellers/fees). Pro costs 9 USDC a month after the beta; see [Pro](/docs/pro).

</div>
