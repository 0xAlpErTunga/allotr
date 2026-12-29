---
title: "Troubleshooting"
description: "What the common messages mean, what to do about them, and how to stop a grant without the panel."
---

Most problems come down to one of a few causes: a pending approval, a limit that's used up, or a wallet the browser can't see. Find
the message or the symptom below. If it isn't here, write to [hello@allotr.xyz](mailto:hello@allotr.xyz) with the task
number and the time.

Current status of the services: [app.allotr.xyz/status](https://app.allotr.xyz/status).

---

## Messages in your AI tool

**`APPROVAL REQUIRED (#…)`**<br>
The payment is above your approval threshold, or that sub-agent is paused. Nothing was paid. Open **Activity → Approvals** in
the panel, approve the payment with your wallet, then tell your AI tool that you've approved it.

**`the grant limit isn't enough`**<br>
Today's limit or the total limit is used up, or the grant has ended. Check the **Wallet** page: wait for the daily limit to renew,
or give a new limit. Your wallet also needs enough USDC.

**`the task budget can be at most …`**<br>
A task's budget can be at most 5 USDC. Ask for a smaller budget, or split the work into several tasks.

**`…'s share is insufficient`**<br>
The sub-agent has used up its share. Have your AI tool give it a larger share, or start a new task.

**`no open task: #…`**<br>
The task was closed, either by your AI tool or after 24 hours without activity. Ask your AI tool to start a new one.

**`… pending`, `don't retry this call`**<br>
The payment was signed but the seller didn't confirm it. Don't repeat it: after about 2 minutes we check on-chain, and if the
money didn't move, it's returned to the budget.

**`no payment made`, `rejected by policy`**<br>
The seller wants to be paid on another network or in another token, is on your blocklist, or your settings don't allow it. The rest of the message
says which. The rules for sellers are under **Settings**.

**`isn't in the verified seller directory`**<br>
On its own, this is only information: the seller hasn't proven its domain and address, and it can still be paid. If the message says
`verified seller mode is on`, nothing was paid, because you chose to pay only verified sellers. You can change that under
**Settings**.

**`unusual behavior … paused`**<br>
A sub-agent kept trying to go over its share, had several unsettled payments, or tried to pay a suspicious seller. Look at
**Activity → Approvals** and resume it there with your signature.

---

## Connecting an AI tool

- **The tool can't connect, or shows "not found".** Check the address: `https://app.allotr.xyz/mcp`, without a dot, slash
  or space at the end.
- **The sign-in page doesn't open.** Start it from the tool. The step for each tool is on [Connect your AI tool](/docs/agents/connect).
- **The page shows the wrong account or wallet.** Choose "Use another Allotr account" on the connection page. If you have
  several linked wallets, pick the one that should sign.
- **It worked and then stopped.** A connection that isn't used for 30 days expires. Sign in again from the tool.
- **The tools don't appear in the chat.** Some tools load them only in a new chat, and some have a separate switch for each chat.

---

## Signing in and wallets

- **"No crypto wallet extension found".** The panel needs a wallet in the browser. Install an extension, or open the panel in
  the browser inside your wallet's phone app.
- **The sign-in code isn't accepted.** A code works for 10 minutes and only in the browser that asked for it. After 5 wrong
  attempts, ask for a new one. You can request 5 codes an hour.
- **The panel asks for another wallet.** Signatures are accepted only from wallets linked to your account, and stopping a
  grant needs the wallet that gave it. Pick that account in your wallet and try again.
- **My wallet warns about the signature.** Check that the site is `app.allotr.xyz` and that the spender is the
  [SpendController address](/docs/spend-controller).
- **I lost access to my wallet.** If you have another linked wallet or an email on the account, you can still sign in. We
  can't recover a wallet or its keys for you.

---

## Money

- **My daily limit is used up, but I spent less.** The limit counts money moved to the agent wallet. The part that isn't
  spent waits there and is used first.
- **"Your wallet can pay … right now" is less than the limit.** The Wallet page shows how much your wallet can really cover: the smallest of the limit, your
  USDC balance and the allowance. Add USDC or give a new limit.
- **Withdraw doesn't work.** It's possible once every 24 hours, not while a task is open, and not while a payment is waiting
  to settle. Ask your AI tool to end the task, wait a few minutes and try again. After 24 hours without activity, the money
  comes back automatically.
- **The refund is smaller than I expected.** The unpaid usage fee is deducted, and if you paid less than 0.01 USDC in fees since
  the last refund, the difference too. See [Fees](/docs/agents/fees).
- **"The grant was sent but isn't confirmed yet".** Open the transaction link and refresh the page after a minute. Don't create
  the same limit twice.
- **A seller took the money and sent nothing.** We can't reverse the payment. The seller gets a strike on your blocklist;
  after two strikes your agents stop paying it for a while.

---

## Countries

Allotr isn't available in these countries, because crypto payments are banned there or the country is under sanctions:

Afghanistan, Algeria, Bangladesh, mainland China, Cuba, Egypt, Ethiopia, Indonesia, Iran, Iraq, Kazakhstan, Morocco,
Nepal, North Korea, Russia, Thailand, Tunisia, Türkiye, Vietnam.

From there you can't open an account, connect an AI tool, give a limit or set up selling, and your agents can't pay.
You can always sign in to an existing account to stop limits, take your money back and delete it.

We determine the country from your IP address. For agents' payments, what counts is the country where the account last opened
the panel, so if you've been traveling or using a VPN, open the panel again once you're back. A seller's keys keep working for a week.

We also don't work with wallets on international sanctions lists.

---

## Stop a grant without us

The contract doesn't need our panel or servers. You need the wallet that gave the grant and a little ETH on Base for gas.
There are two ways to do it:

**Revoke one grant**

1. Find the grant's number: open the transaction that created it on [Basescan](https://basescan.org) and look for
   `GrantCreated` in the logs. The first value is `grantId`.
2. Open the [SpendController contract](https://basescan.org/address/0x87e38D6913BbC0597726bc9761687249EB857d7f#writeContract),
   connect your wallet, and call `revoke` with that number.

**Stop all your grants at once**

Set the USDC allowance of the SpendController contract to 0, in your wallet's list of token approvals or on Basescan. No grant
can take money from your wallet after that. The grants stay on record, though: giving a new limit in the panel raises the
allowance again for every grant you haven't revoked.

What's already in the agent wallet isn't covered by either step. It comes back with **Withdraw**, or automatically after
24 hours without activity.
