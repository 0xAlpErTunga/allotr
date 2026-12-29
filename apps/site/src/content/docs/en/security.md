---
title: "Architecture and security"
description: "What each part of Allotr does, which keys exist and who holds them, what we store, and what happens if something goes wrong."
---

This page explains how Allotr is put together and where the trust boundaries are. The short version: your money stays
in your crypto wallet, limits are enforced by a contract nobody controls, and every key we hold can only do a narrow,
limited job.

> **Status:** open beta on Base (USDC): each grant's total budget is capped at 100 USDC.

---

## The parts

| Part | What it does | Where it runs | Holds money? |
|---|---|---|---|
| **SpendController** | Enforces grants: limits, expiry, hierarchy, revocation | Base (smart contract) | No, never holds tokens |
| **Agent wallet** | A small buffer the agent pays sellers from | An address per account | Yes, the buffer only |
| **MCP server** | Tools for your AI tool, task budgets and shares, approvals, alerts | `app.allotr.xyz` | No |
| **Relay** | Sends top-ups, refunds, grants and revocations so nobody needs ETH | Same machine, separate process and wallet | Only ETH for gas |
| **Facilitator** | Verifies and settles x402 payments for API providers | `facilitator.allotr.xyz` | Only ETH for gas |
| **Panel** | Sign in, link wallets, grant, approve, revoke, settings | `app.allotr.xyz/app/` | No |

The **facilitator and agent budgets are separate products.** The facilitator doesn't know about budgets, and agents
don't need our facilitator: they pay any x402 seller with a standard signed transfer.

---

## Keys and who holds them

| Key | Held by | What it can do | If it leaked |
|---|---|---|---|
| Your crypto wallet key | **You only** | Do anything with your money | We never see or store it |
| Agent wallet key | Our server, encrypted with AES-256-GCM and bound to your account | Top up within your grant; pay sellers from the buffer | Loss limited to the buffer plus your grant's daily limit, until you stop the grant with one signature |
| Relay key | Our server | Submit transactions others signed; pay their gas | Can't move user funds: every action needs the user's or agent's signature, and the recipient and fee are signed |
| Facilitator settlement key | Our server | Submit sellers' signed EIP-3009 transfers | Can't change amount or recipient; loss limited to its own gas ETH |
| Fee and subscription collectors | Our server | Collect facilitator fees and the Pro subscription from grants given to them | Limited to what those grants allow; each user can revoke theirs with one signature |
| Fee recipient (treasury) | A Safe on Base; its key is **not** on the server | Receives our fees | Not on the server, so a server breach can't take collected fees |

Master keys and service keys are backed up in a password manager, not in the code or repository.

### What we can and can't do

- **We can't** take more from your wallet than your grant allows, extend a grant, change its limits or stop you from
  revoking it. The contract has no function for that.
- **We hold the key of the agent wallet.** The buffer in it (default 2 USDC) stays there until it's spent or refunded;
  you decide how large it is.
- **We set the fee rate.** It isn't fixed in the contract. Every fee is written into the signed message and visible on-chain,
  a usage fee taken from your grant counts toward its limits, and changes are announced at least 30 days in advance.
- **Task budgets, shares, approvals and seller rules** are enforced by our server, not on-chain. If the server were broken
  into, your grant's limits would still hold.

---

## Signatures that protect money

An email session alone can't spend your money; the only transfer it can start is sending the buffer back to the wallet it
came from. These actions need an **EIP-712 signature from a linked crypto wallet**
(domain `Allotr MCP`):

- linking or removing a wallet, and changing their order,
- connecting an AI tool to your account (OAuth consent),
- approving a large or paused payment,
- changing agent settings (buffer, approval threshold, seller mode),
- changing the account's email address, or deleting the account,
- creating or revoking facilitator API keys, payment addresses and webhooks.

Every one of these signatures works once and expires (within an hour at most), so an old signature can't be replayed.
Giving and revoking grants is signed for the contract itself (domain `Allotr SpendController`).

---

## Sign-in and connections

- Accounts can be opened with an email code, Google or a wallet (SIWE, EIP-4361). One account can link several
  wallets.
- Email codes have 6 digits, last 10 minutes and work only in the browser that asked for them. A panel session lasts 30 days
  from its last use, 90 days at most. If your account has an email, we write to it when a wallet signs in from a new browser. You can
  sign out everywhere from the Account page.
- AI tools connect over **OAuth 2.1**: PKCE (S256) is required, tokens are bound to the MCP resource (RFC 8707), access
  tokens last 1 hour, refresh tokens 30 days and rotate on every use; reusing an old refresh token (after a 30-second
  grace period for lost responses) revokes the whole chain. Clients register dynamically (DCR).
- Sign-in pages use a strict Content Security Policy and can't be framed. Requests that change state are checked for origin and
  a CSRF token, and endpoints are rate limited per IP.

---

## What we store

- **On-chain (public):** grants, top-ups, fees, revocations, payments.
- **On our server (SQLite):** accounts and linked wallets, encrypted agent keys, tasks and shares, pending approvals,
  settings, spending history, blocklist entries, facilitator API keys (only as SHA-256 hashes), webhook secrets
  (encrypted). Email codes and tokens are stored only as hashes.
- **Not stored:** your wallet keys, card data (there are no cards).

**Backups:** every 6 hours to the server's encrypted volume, and once a day to a copy outside the hosting provider. That copy is
encrypted before it leaves the server, the key that decrypts it isn't on the server, and it's deleted after 30 days.

**Deleting your account:** from the Account page, with a wallet signature (or an email code if no wallet is linked). The agent
wallet must be empty first. Your email, wallet links, sessions, connections and settings are deleted; payment records are kept
without anything that links them to you. Grants live on-chain, so stop them before you delete the account. Details are in the
[privacy policy](/privacy).

---

<a id="base"></a>

## Which network, and what secures it

The contract that enforces limits, grants and revocations runs on **Base**, a network built by Coinbase that runs on
top of Ethereum (an Ethereum "L2"). Transactions are processed quickly and cheaply on Base, but the guarantees come
from Ethereum:

- **Data lives on Ethereum:** Base's transaction data is posted to Ethereum (EIP-4844 "blobs"). Anyone can recompute
  Base's state from it.
- **Anyone can challenge:** the state Base reports to Ethereum is checked by a proof system, and anyone can dispute an
  incorrect claim without asking permission.
- **Withdrawals need no permission:** anyone can prove and finalize a withdrawal from Base to Ethereum themselves, on
  Ethereum; there is a waiting period.

There are limits worth knowing about:

- **One sequencer:** a single sequencer orders transactions on Base today. It can delay transactions, but it cannot
  sign for you or take your money. A transaction that is left out can be submitted through Base's contract on Ethereum,
  and it must be included on Base within roughly 12 hours.
- **Upgrades:** Base's contracts on Ethereum can be upgraded. That takes signatures from both Coinbase and a Security
  Council of members independent of Coinbase; neither side can change them alone.
- **Maturity:** on the scale commonly used for L2s, Base is at "Stage 1": the proof system is live and open to
  everyone, but a security council can still step in for emergencies.

Our own contract (SpendController) neither adds to nor removes any of this: it has no owner or admin, it can't be
changed, and it holds no money. As long as the contract stays the same, neither we nor anyone else can change its
rules; how far you can trust the network itself depends on the points above.

The service runs on **Base** with USDC. A separate test deployment runs on Base Sepolia (`testnet.allotr.xyz`); the
money there isn't real. For details, see Base's own documentation: [docs.base.org](https://docs.base.org).

---

## What protects you if something goes wrong

1. **The contract:** no transaction can move more than your grant allows, whoever sends it. Revoking takes one
   signature and works immediately for the grant and everything below it.
2. **The MCP server:** task budgets, sub-agent shares, approvals for large payments, pauses for unusual behavior.
3. **The client:** the agent won't sign a payment above its policy or a fee above its cap.

If our servers disappeared tomorrow, your money would still be in your crypto wallet. You can
[revoke grants yourself](/docs/troubleshooting#stop-a-grant-without-us) on a block explorer (with a little ETH for gas). Only the
buffer in the agent wallet would be out of reach, and you decide how large it is.

## Sellers and payment safety

- Paid calls only go to public https addresses (resolved IPs are checked and the connection goes to that IP), with no
  redirects, a 20-second timeout and a 1 MB response limit.
- Agents pay with EIP-3009, so the worst a bad seller can do is keep one payment the agent signed. Repeat offenders
  are blocklisted, and when enough accounts report the same seller it's flagged for everyone, on every plan.

<a id="settleguard"></a>

## The guard contract (SettleGuard)

The facilitator sends some payments through a small contract called SettleGuard instead of straight to USDC, for example an agent's first payment through our facilitator. In a block explorer, the target of such a settlement is this address instead of USDC.

| | |
|---|---|
| Base | [`0xcE0004350983ad023eD0D259EC9a4EA78991dc66`](https://basescan.org/address/0xcE0004350983ad023eD0D259EC9a4EA78991dc66) |
| Base Sepolia (test network) | [`0x45bbB1ab65E94CA9D4B720Bc0d2B5B77058aF9CD`](https://sepolia.basescan.org/address/0x45bbB1ab65E94CA9D4B720Bc0d2B5B77058aF9CD) |
| Token | USDC only |
| Owner or admin | None; it can't be changed |
| Source code | [Verified on Basescan](https://basescan.org/address/0xcE0004350983ad023eD0D259EC9a4EA78991dc66#code) (Apache-2.0) |

**What it does.** Right before it passes a payment on to USDC, it checks three things: whether the agent's balance still covers it, whether the signed payment has already been used or cancelled, and whether the paying account is an ordinary wallet. If any of these checks fails, the transaction ends there and no money moves. A payment that can't go through therefore uses less gas.

**What it can't do.** It holds no money and asks nobody for a spending allowance. The agent's signature sets the amount and the recipient; the contract can't change them. The USDC goes from the agent's wallet straight to the seller's address.

Neither the seller nor the agent has to do anything. Don't send money to this address yourself: the contract has no way to pay it out, so it can't be recovered.

---

## Reporting a problem

Found a security problem? Write to [security@allotr.xyz](mailto:security@allotr.xyz); the scope is in our
[security.txt](https://allotr.xyz/.well-known/security.txt). Please don't test on other people's accounts or money: the test
network (`testnet.allotr.xyz`) runs the same code.

If you think someone got into your account, stop your grants first (Wallet page), then press "Sign out everywhere" on the Account
page, disconnect your AI tools under Settings, and write to us.

To see whether the services are up, check [app.allotr.xyz/status](https://app.allotr.xyz/status).

---

## Licensing

Libraries, the contract and examples are **Apache-2.0**. Hosted services (MCP server, relay, facilitator, panel) are
**FSL-1.1-ALv2**: you can read and run them, but not offer them as a competing hosted service; each version becomes
Apache-2.0 after two years. The source code is on [GitHub](https://github.com/0xAlpErTunga/allotr).
