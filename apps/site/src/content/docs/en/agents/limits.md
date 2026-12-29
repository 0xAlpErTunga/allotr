---
title: "Limits and the agent wallet"
description: "How a limit works, why the daily amount runs out faster than you might expect, how to get money back and how to stop."
---

Your money doesn't move to Allotr. You sign a limit, and small amounts move from your wallet to your agent's own address as the agent needs them.

<a id="money"></a>

## How the money moves

<ol class="flow">
<li data-from="Your wallet" data-to="Agent wallet"><span>Topped up to 2 USDC when it runs low. This counts toward your limit</span></li>
<li data-from="Agent wallet" data-to="Seller"><span>Each paid request</span></li>
<li data-from="Agent wallet" data-to="Your wallet"><span>What's left comes back when you ask, or after 24 hours without activity</span></li>
</ol>

- **Agent wallet:** the agent keeps a small buffer (default 2 USDC, you can change it in the panel) at its own address
  and tops it up from your grant when it runs low. It pays sellers with standard EIP-3009 transfers, so **every x402
  seller works**. There is one agent wallet per account; all your AI tools and chats share it.
- **No ETH needed:** neither you nor the agent pays gas. The Allotr relay sends the grant, top-ups, refunds and
  revocations.

<a id="grant"></a>

## Your limit

You sign a permission in the SpendController contract: who may spend (your account's agent), how much per
day, how much in total and until when. The contract enforces it, and nobody can exceed it, not even us.

| Field | Default (you can change it) | What it means |
|---|---|---|
| Per day, at most | 5 USDC | the most that can move from your wallet to the agent wallet in one day |
| In total, at most | 20 USDC | the most that can move over the life of the grant (up to 100 USDC during the beta) |
| Valid for | 30 days | the grant stops working after this |

You do this once. Every chat and every task uses the same grant until it ends or you stop it.

<div class="note care">

**The daily limit counts money leaving your wallet**, not each payment. When the agent wallet is topped up to 2 USDC,
2 USDC of that day's limit is used, even if the agent has spent only 0.01 so far; the rest waits in the agent wallet.

</div>

- **The day starts when you create the grant** and renews every 24 hours from that moment, not at midnight.
- **A grant can't be edited on-chain.** To change a limit, give a new one and stop the old one.

<a id="money-back"></a>

## Top-ups and getting money back

### Top-ups

When the agent wallet falls below the refill threshold (default 0.05 USDC), it's topped up to the amount
you keep ready (default 2 USDC, at least 1). Both can be changed under **Settings** with a signature. One top-up moves
at least 1 USDC (or what the grant can still give today) and at most 10 USDC. If a payment is larger than the
buffer, the wallet is topped up to cover it, within the same limits.

**After a task,** the buffer stays where it is, so the next task can start without waiting.

### Refunds

What's left goes back to the wallet it came from in three ways: automatically after 24 hours without activity,
when you ask your AI tool to send the money back (`end_task` with `refund: true`), or with **Withdraw** on the Wallet
page. You can ask once every 24 hours, and not while a task is open. The automatic refund isn't restricted this way.

### Money that didn't come from your grants

If someone sends USDC to the agent's address by mistake, it isn't
refunded automatically. The Wallet page shows it separately and you can withdraw it with a signature.

<a id="stop"></a>

## Stop the agent

- **Stop** on the Wallet page revokes a grant with one signature, at no charge. From then on nothing more can leave your
  wallet through it.
- What's already in the agent wallet can still be spent. Press **Withdraw** to take it back.
- To cut off one AI tool, disconnect it under **Settings → Connected AI tools**. The others keep working.
- You don't need us to stop the agent: you can [revoke the grant yourself](/docs/troubleshooting#stop-a-grant-without-us) on a
  block explorer.

<a id="caps"></a>

## Fixed ceilings

| | |
|---|---|
| Total budget of one grant (beta) | 100 USDC |
| Budget of one task | 5 USDC |
| Amount kept ready | 1 to 10 USDC; above 2 USDC, at most 25% of your grants' combined daily limits |
| Tasks open at the same time | 10 |
| Top-ups and refunds together | 30 per hour |
| Calls to the MCP server | 600 per minute |
| Paid call | `GET` or `POST`, body up to 16 KB, 20 seconds, response up to 1 MB |
| Text passed to the model | the first 4,000 characters of the response |

## FAQ

### Does Allotr hold my money?

No. It stays in your crypto wallet until it's spent, except for the small buffer in the
agent wallet, which comes back to you.

### Is there a separate permission for every chat?

No. You grant once; every chat, task and AI tool uses the same grant.

### Why does my wallet show a warning when I give a limit?

You sign a USDC allowance for a contract, and wallets warn
about contracts they don't know well yet. Check that the site is `app.allotr.xyz` and that the spender is the
[SpendController address](/docs/spend-controller). The allowance equals what your active grants can still use.
