---
title: "Fees and credit for sellers"
description: "What a settlement costs, when fees are collected from your fee grant, and how to size it so sales never stop."
---

The buyer's payment reaches you in full. Our fee is separate: it adds up as a small debt and is collected from the fee grant you gave.

<a id="price"></a>

## Fee

For every successful settlement, you pay that transaction's **actual** gas cost (L2 execution + L1 data fee, from the
receipt) × ETH/USD (Chainlink) × **1.25**, at least **0.001 USDC**. Verification (`/verify`), failed settlements and
rejected requests are free. There is no free tier. For current values, call `GET /pricing`.

Selling [without code](/docs/sellers/no-code) adds 2% of each sale.

<a id="example"></a>

### An example

The 25% on top of gas is Allotr's margin. Here is an example based on a measured settlement (about 86k gas, about 0.00128 USDC of
gas each): 1,000 settlements cost you about **1.60 USDC**, of which 1.28 USDC is gas paid to the network and
**0.32 USDC** stays with Allotr. Gas prices change, so these numbers will too; when gas costs less than 0.0008 USDC,
the 0.001 minimum applies and 1,000 settlements cost 1 USDC.

## Collection

Fees first accrue as a debt. When the debt passes the **collection threshold** (at least 0.10 USDC, or from 0.02 USDC for a new
account; more if gas rises) or the oldest fee turns 24 hours old, the fee collector withdraws it from your fee grant in a
single transaction. Allotr pays the gas for the withdrawal. For example, a seller with 1000 settlements a day sees
~16 withdrawals a day; one with 20 settlements a day sees one.

<a id="credit"></a>

## Credit check

Before every `/settle`, we check that your unpaid debt plus the largest possible fee for this settlement
fits within the smaller of:

- the amount currently withdrawable from your fee grants (grant limit, USDC in your wallet, the allowance you gave
  the contract),
- the **debt cap:** at least 0.50 USDC (1.25 × the threshold) for a new account, reached step by step: it starts at about 0.06 USDC and grows with every withdrawal; at least 1 USDC (3 × the threshold) for an account that has
  paid at least 1 USDC, is 7 days old and whose last withdrawal didn't fail.

<div class="note care">

If it doesn't fit, the settlement is **not sent at all** and 402 is returned ([Errors and limits](/docs/sellers/errors)). In other words, if your fee
grant runs out or expires, your sales stop; keep the limit comfortably above your volume and listen for `fee_grant.low`. Don't set the grant limit too tight:
it's a ceiling, not an invoice, and only fees that have actually accrued are withdrawn. As a rough guide: daily limit ≈ settlements per
day × average fee (`/pricing`) × 3, at least 1 USDC (for example 1000 settlements a day × ~0.0015 → ~5 USDC).

</div>

### Is the fee deducted from the payment?

No. You receive the full payment; fees are withdrawn separately, in batches,
from your fee grant.

### Why a fee grant instead of an invoice?

We pay settlement gas up front, and the permission caps the risk of
non-payment at a small, known amount (the debt cap). There's no card or invoice, and opening an account takes minutes.
