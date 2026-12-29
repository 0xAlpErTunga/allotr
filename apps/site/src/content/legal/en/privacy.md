---
title: "Privacy Policy"
description: "What Allotr collects, why, who processes it and what you can do about it."
---

Effective: 28 December 2026

This policy explains what Allotr ("we", "us") collects when you use allotr.xyz, the Allotr panel and MCP service at
app.allotr.xyz, the facilitator at facilitator.allotr.xyz and the test network versions of these services, why, and what you
can do about it.

## The short version

- You can use Allotr without giving us your name. An account needs an email address, a Google sign-in or a wallet.
- Your money stays in your wallet. We see the grants you give and the payments your agents make, because they're on a public
  blockchain and because the service needs them to enforce your limits.
- We don't sell your data and we don't use it for advertising.
- Blockchain transactions are public and permanent. Nobody, us included, can delete them.

## What we collect

**Account.** Your email address (if you sign in with email or Google), your Google account identifier (if you use Google
sign-in), the wallet addresses you link and their order, when the account was created, and your acceptance of the Terms of Service
(version, time and method; the signed message and signature if you opened the account with a wallet). We don't receive your Google
password or your wallet's private key or recovery phrase, and we will never ask for them.

**Sign-in.** One-time codes we email you (we store only a salted hash, for up to 10 minutes), browser sessions (a random
identifier stored as a hash, with its expiry), and a random identifier for each browser you sign in from, so we can tell you
about sign-ins from a new browser.

**Agent service.** For each account we create an orchestrator wallet; its private key is stored encrypted and is used only to
make payments within the grants you give. We keep your tasks and budgets, the sub-agent names your AI tool chooses, payment
approvals and your decisions, alerts, your settings, the sites your agents paid and the amounts (URL, recipient address,
transaction hash), top-ups and refunds. Your AI tool's requests to Allotr can include task titles and URLs; please don't put
personal data in them.

**AI tool connections.** The name and redirect address an AI tool registers (for example "Claude"), and access tokens (stored
as hashes).

**Sellers.** API keys (as hashes), payment addresses, fee grants, settlements and their fees, collections, webhook URLs and their
encrypted signing secrets, delivery attempts, and seller directory entries (domain, payment addresses, appeal text).

**Selling an existing API.** If you sell an API without changing its code: its address, the proof that you control its domain, your
listing (name, description, endpoints, prices, inputs), the signed statements, our review and its notes, your API key (encrypted;
the panel can't show it again) and, per day, the number and total of paid calls and the number of unpaid answers.

**Buying from such an API.** The request's inputs and the answer pass through our servers in memory and aren't stored. Sold answers are
checked automatically for words that point to something that can't be sold here; on a match we keep the endpoint, the word and the time, not the answer. The seller's API
receives the inputs, not your IP address or wallet address (the seller can see the payment itself on the public blockchain). Our logs can hold the endpoint, the result, the time and the transaction hash.

**Shared reputation.** When an agent's payment to a seller is proven on-chain but the seller didn't deliver, a strike against
that seller's domain or address is recorded per account. A seller is flagged only when several different accounts report it;
which accounts reported it isn't shown to anyone.

**Problem reports.** If you report a payment, we keep what the report is about (the address with its inputs, the amount, the time and
the transaction hash), the reason you chose and what you wrote, for up to a year. The seller isn't told who reported it.

**Pro subscription.** The subscription's grant, status, period and payment transactions.

**Technical data.** Our servers see your IP address for rate limiting and abuse protection; it isn't stored with your account.
We also look up its country, on our own server, because the Service isn't available everywhere; with your account we keep only the
country code of your last visit and its time. Country data: [IP Geolocation by DB-IP](https://db-ip.com).
Error logs and, when we turn it on to diagnose a problem, an access log (path, status, browser type) are kept by our host for a
limited time.

**Cookies.** Only what the service needs: `allotr_session` (signed-in session), `allotr_device` (recognizing a browser you
signed in from before, kept up to 400 days), `allotr_lang` (your language), `allotr_code` (the browser that asked for a sign-in code, up to 2 days),
`allotr_invite` (an invite link you opened, up to 30 days) and short-lived cookies during Google sign-in. No
analytics or advertising cookies. The website allotr.xyz sets no cookies.

**Website visits.** We count visits to allotr.xyz with Cloudflare Web Analytics: the page you opened, the page that sent you,
your country, browser and device type, and how fast the page loaded. It uses no cookies and doesn't follow you across sites or
visits; we only see totals.

## Why we use it

To run the service you asked for (sign-in, enforcing limits, paying sellers, refunds, collecting fees), to keep it secure
(rate limits, fraud and abuse protection, the shared reputation network), to send you the emails the service needs (sign-in
codes, security notices, approvals, subscription and seller notices; there's no marketing email), and to meet legal obligations.

## Who else processes it

- **Fly.io** hosts the service (servers in Frankfurt, Germany).
- **Cloudflare** serves the website and DNS, counts website visits (Web Analytics) and stores our encrypted off-machine backups.
- **Resend** sends our emails.
- **Google** if you choose Google sign-in.
- **Blockchain RPC providers** (currently Alchemy, with the public Base endpoint as a fallback) relay our reads and transactions;
  they see wallet addresses and transactions, which are public anyway.
- **Coinbase Developer Platform**: when your AI tool searches for services, the search words are sent to Coinbase's public x402
  service catalog.
- **The sellers your agents pay** receive the payment and whatever request your AI tool sends them. They're independent of us;
  their own policies apply.

Some of these are outside your country, including outside the EU. Where the law requires it, these transfers are covered by safeguards such as the European Commission's standard contractual clauses.

## How long we keep it

Account data as long as the account exists. Payment history, settlements and fees for 5 years after the transaction, for
accounting and dispute purposes. Sign-in codes 10 minutes; sessions up to 90 days; unused AI tool registrations 30 days; webhook
deliveries 30 days. Backups: on the server for about a week, encrypted off-machine copies for 30 days. What's on the
blockchain stays there forever. After you delete an API you sold or your account, we keep a hash of
its host name and payment address for up to 2 years, only if we had stopped the sales or an introductory rate was used, so that neither
can be got around by starting again.

## Your choices and rights

You can change your email, remove wallets (except the last one), disconnect AI tools, sign out of
every browser, revoke grants and get your buffer refunded from the panel at any time. You can also delete your account from the
panel's Account page, confirmed with a linked wallet's signature (or a code sent to your email if the account has no wallet); the
agent wallet must be empty first. Deleting removes your email, wallet links, sessions, AI tool connections, settings and seller
data. Payment records are kept for the period above, without anything that links them to you. Deleting an account doesn't delete
blockchain records or revoke your grants: revoke them on the Wallet page. To get a copy of your data, write to hello@allotr.xyz.
Depending on where you live you may have further rights (access, correction, deletion, objection, portability, complaint to a
data protection authority, for example under the EU GDPR or Türkiye's KVKK). We answer requests within 30 days.

## Security

Secrets are stored as hashes or encrypted; orchestrator keys are encrypted with a key kept apart from the database; backups
leaving the server are encrypted with a key that isn't on the server. Report security issues to security@allotr.xyz.

## Children

Allotr isn't meant for anyone under 18.

## Changes

We'll post changes here and email account holders about significant ones before they take effect.

## Contact

Allotr · hello@allotr.xyz · security issues: security@allotr.xyz
