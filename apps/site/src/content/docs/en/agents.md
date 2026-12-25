---
title: "Pay as you go: budgets from your crypto wallet"
description: "No subscription and no transaction limit. Give an agent a spending permission, connect Claude, ChatGPT or Gemini and pay x402 APIs."
order: 1
group: agents
---

Allotr lets an AI agent pay for APIs that charge with [x402](https://www.x402.org/), **within limits you set on-chain**.
Your money stays in your crypto wallet: you give a limited permission (a *grant*), not a deposit. This guide covers the
plan without a subscription. It has no transaction limit; the only ongoing fee is 0.25% of what your agents
spend, plus 0.01 USDC each time you create a grant. For sub-agents, concurrent tasks and spending history, see
[Pro](/docs/pro). If something doesn't work, see [Troubleshooting](/docs/troubleshooting).

> **Open beta on Base:** Base (`eip155:8453`) and USDC. Anyone can open an account, each grant's total budget is
> capped at 100 USDC, and Pro features are included at no charge during the beta. A test version (Base Sepolia,
> test USDC) runs at `testnet.allotr.xyz`.

| | |
|---|---|
| MCP server | `https://app.allotr.xyz/mcp` |
| Panel | `https://app.allotr.xyz/app/` |
| Status | `https://app.allotr.xyz/status` |
| Contract | [SpendController](/docs/spend-controller) (daily limit, total limit, expiry; no owner, holds no funds) |

---

## How it works

```
your crypto wallet ──grant (limits on-chain)──▶ agent wallet ──x402──▶ any paid API
```

- **Grant:** you sign a permission in the SpendController contract: who may spend (your account's agent), how much per
  day, how much in total and until when. The contract enforces it, and nobody can go past it, including us.
- **Agent wallet:** the agent keeps a small buffer (default 2 USDC, you can change it in the panel) at its own address
  and tops it up from your grant when it runs low. It pays sellers with standard EIP-3009 transfers, so **every x402
  seller works**. There is one agent wallet per account; all your AI tools and chats share it.
- **No ETH needed:** neither you nor the agent pays gas. The Allotr relay sends the grant, top-ups, refunds and
  revocations.

---

## 1. Give a limit

You need a crypto wallet with USDC on Base. The panel works with wallets that run in the browser: an extension such as
MetaMask, Rabby or Coinbase Wallet, or on a phone the browser inside the wallet app. A Base Account (a smart wallet that
needs no extension) works too.

Allotr isn't available in [some countries](/docs/troubleshooting#countries).

Go to `https://app.allotr.xyz/app/`.

1. **Sign in** with an email code, Google or a wallet. The first sign-in opens your account.
2. **Link a wallet** that holds USDC on Base (if you signed in with a wallet, it's already linked). You can link several
   and put them in order; their grants are used in that order.
3. **Give a limit:** on the **Wallet** page press **Give a limit** and choose the amounts. You sign twice (a USDC
   `permit` and the grant), the relay sends both in one transaction, and you don't need ETH. Creating a grant costs
   0.01 USDC, once.

| Field | Default (you can change it) | What it means |
|---|---|---|
| Per day, at most | 5 USDC | the most that can move from your wallet to the agent wallet in one day |
| In total, at most | 20 USDC | the most over the life of the grant (up to 100 USDC during the beta) |
| Valid for | 30 days | the grant stops working after this |

You do this once. Every chat and every task uses the same grant until it ends or you stop it.

- **The daily limit counts money leaving your wallet**, not each payment. When the agent wallet is topped up to 2 USDC,
  2 USDC of that day's limit is used, even if the agent has spent only 0.01 so far; the rest waits in the agent wallet.
- **The day starts when you create the grant** and renews every 24 hours from that moment, not at midnight.
- **A grant can't be edited on-chain.** To change a limit, give a new one and stop the old one.

---

## 2. Connect your AI tool

The server is a standard remote MCP server (Streamable HTTP + OAuth 2.1). Use the address **exactly**:
`https://app.allotr.xyz/mcp` (no trailing dot or slash). The first connection opens a sign-in page: sign in, then
approve the connection with a signature from a linked crypto wallet. You can see and disconnect your tools under
**Settings → Connected AI tools** in the panel.

The sign-in page usually opens by itself. If it doesn't, use the step in the last column.

| Client | Add it | Sign in |
|---|---|---|
| **Claude** (web, desktop) | Settings → Connectors → Add custom connector → the URL above | – |
| **Claude Code** | `claude mcp add --transport http allotr https://app.allotr.xyz/mcp` | `/mcp` |
| **ChatGPT** (web) | [chatgpt.com/plugins](https://chatgpt.com/plugins) → + → Add custom MCP server → the URL above, OAuth → Create as a plugin | – |
| **ChatGPT** (desktop) | Plugins → Add → Connect to a custom MCP (Streamable HTTP) → the URL above | Authenticate |
| **Codex** | `codex mcp add allotr --url https://app.allotr.xyz/mcp` | `codex mcp login allotr` |
| **Gemini** (app) | add a connector with the URL above | – |
| **Google Antigravity** | Plugins → Installed → MCP Servers → + → Custom → the URL above<br>CLI: `agy mcp add --type http allotr https://app.allotr.xyz/mcp` | Authenticate<br>CLI: `/mcp` |
| **Hermes Agent** | `hermes mcp add allotr --url https://app.allotr.xyz/mcp --auth oauth` | `hermes mcp login allotr` |
| **OpenClaw** | `openclaw mcp set allotr '{"url":"https://app.allotr.xyz/mcp","transport":"streamable-http","auth":"oauth"}'` | `openclaw mcp login allotr` |
| **Cursor** | `~/.cursor/mcp.json` | – |
| **Grok Build** | `grok mcp add --transport http allotr https://app.allotr.xyz/mcp` | `/mcps` → `i` |
| **VS Code** (GitHub Copilot) | Chat: Open Customizations → MCP Servers → Add Server → HTTP → the URL above | Authenticate |
| **GitHub Copilot CLI** | `copilot mcp add --transport http allotr https://app.allotr.xyz/mcp` | – |
| **OpenCode** | `opencode mcp add allotr --url https://app.allotr.xyz/mcp` | `opencode mcp auth allotr` |
| **Goose** | `goose configure` → Add Extension → Remote Extension (Streamable HTTP) → the URL above | – |
| **Kiro** | `~/.kiro/settings/mcp.json` | – |
| **Devin** (formerly Windsurf) | `devin mcp add allotr https://app.allotr.xyz/mcp` | `devin mcp login allotr` |
| **Zed** | Settings → AI → MCP Servers → Add Server → Add Remote Server → the URL above | – |
| **Perplexity** | [Plugins](https://www.perplexity.ai/computer/plugins) → Add custom → Add MCP connector → Remote → the URL above | Connect |

For Cursor and Kiro, put this in the file:

```json
{ "mcpServers": { "allotr": { "url": "https://app.allotr.xyz/mcp" } } }
```

---

## 3. Use it

Give your AI tool a task and a budget, for example: *"Get today's weather report from a paid source. Budget 0.05
USDC."* The tools it uses:

| Tool | What it does |
|---|---|
| `start_task` | opens a task with a budget and returns a task number used in every other call |
| `list_services` | lists paid services and prices: the example API and verified sellers; with `query` it also searches the Allotr facilitator's service catalog and the [x402 Bazaar](https://docs.cdp.coinbase.com/x402/bazaar) for other services payable on this network (listed by the sellers themselves, not verified) |
| `paid_fetch` | calls a paid API (`url`, `GET`/`POST`, optional body) and pays with x402 if needed |
| `check_budget` | what has been spent, what's left and any warnings |
| `end_task` | closes the task and reports; `refund: true` also returns the buffer to you |

**Three limits apply at the same time:**

1. **Task budget:** a limit inside the MCP server, at most 5 USDC per task. It costs nothing to set.
2. **Approval:** a single large payment waits for your signature ([below](#safeguards-on-every-plan)).
3. **Your grant:** the hard ceiling above all tasks, enforced on-chain. If you granted 5 USDC a day, all your chats
   together can't take more than 5 USDC from your wallet that day.

You can look for services yourself on the panel's **Services** page and copy a ready prompt for your AI tool. What was
paid is on the **Activity** page, task by task.

---

## Safeguards on every plan

All of these run in the MCP server. The on-chain grant is the last line in every case.

- **Approval for large payments:** a single payment above the threshold (default 25% of the task budget; under
  **Settings** you can set it from 1% to 100% or turn it off) isn't made. It waits under **Activity → Approvals** until
  you approve it with a wallet signature. Then tell your AI tool that you approved, and it repeats the same call. No
  answer, no payment. A request expires after 1 hour, an approval after 15 minutes, and each approval works once. We
  don't email you about waiting payments: your AI tool tells you, and the panel shows a notice. Turning approval off
  also needs a wallet signature; with it off, the limits are the task budget and the on-chain grant.
- **Your own blocklist:** a seller that takes payment without delivering gets a strike (proven on-chain); repeated
  strikes ban it for 24 hours, then 7 days, then permanently.
- **Shared reputation:** each account's blocklist evidence is combined. When 10 different accounts report the same
  seller within 30 days, the seller is flagged for everyone until it's reviewed.
- **Verified sellers:** sellers can prove their domain and payout address in the Allotr directory, and your agent sees
  whether a seller is verified before it pays. In the default *open* mode you choose what happens with suspended or
  flagged sellers: warn, require approval (the default) or block. In *verified* mode your agents pay only verified
  sellers. Both are under **Settings** in the panel.
- **Safe fetching:** paid calls only go to public https addresses, and redirects are never followed, so a payment
  signature can't be passed on to another site.
- **Prompt injection:** text from sellers in listings and error messages is cleaned up, and payment limits never
  depend on what the model decides.

---

## Buffer and refunds

- **Top-ups:** when the agent wallet falls below the refill threshold (default 0.05 USDC), it's topped up to the amount
  you keep ready (default 2 USDC, at least 1). Both can be changed under **Settings** with a signature. One top-up moves
  at least 1 USDC (or what the grant can still give today) and at most 10 USDC. A payment larger than the buffer is
  topped up for, within the same limits.
- **After a task** the buffer stays for the next one, so the next task starts without waiting.
- **Refunds:** what's left goes back to the wallet it came from in three ways: by itself after 24 hours without activity,
  when you ask your AI tool to send the money back (`end_task` with `refund: true`), or with **Withdraw** on the Wallet
  page. You can ask once every 24 hours, and not while a task is open. The automatic refund isn't limited.
- **Money that didn't come from your grants:** if someone sends USDC to the agent's address by mistake, it isn't
  refunded automatically. The Wallet page shows it separately and you can withdraw it with a signature.

---

## Stopping the agent

- **Stop** on the Wallet page revokes a grant with one signature, at no charge. From then on nothing more can leave your
  wallet through it.
- What's already in the agent wallet can still be spent. Press **Withdraw** to take it back.
- To cut off one AI tool, disconnect it under **Settings → Connected AI tools**. The others keep working.
- You don't depend on us to stop: [revoke the grant yourself](/docs/troubleshooting#stop-a-grant-without-us) on a block
  explorer.

---

## Fees

| | Pay as you go |
|---|---|
| Usage fee (the relay sends the top-ups from your grant to the agent wallet and pays the gas) | 0.25% of what the agent spends, no minimum |
| Granting a spending permission (once per grant) | 0.01 USDC |
| Revocations | free |
| Refunds | free once the fees paid since the last refund reach 0.01 USDC (4 USDC of spending); below that the difference is deducted from the refund, along with any unpaid usage fee |
| Transactions you send yourself | free (you pay the gas) |
| Number of transactions | unlimited |

The usage fee is charged only on money the agent actually pays out to services: spending 10 USDC costs 0.025 USDC.
Money waiting in the agent wallet, and money refunded to you, isn't charged. The relay reads the transfers leaving the
agent's wallet from the chain (anything sent back to you doesn't count, whoever sends it) and collects 0.25% of the
rest at the next top-up, from your grant. If you stop and the rest is refunded, any unpaid part is deducted from the
refund.

Every fee and its recipient are written into the signed message and visible on-chain, and a fee taken from your grant
counts toward its limits (except the 0.01 USDC for creating it). The rate itself isn't in the contract: we set it, and we announce changes at least 30 days ahead
([terms](/terms)). As a safety check, our software refuses to sign a usage fee above 1% of what was spent.

---

## Limits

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

---

## Security

- **We never hold your wallet key.** The server holds the key of the agent wallet, encrypted. It can take money from
  your wallet only inside your grant; if it leaked, the loss would be limited to the buffer plus your daily limit until
  you stop the grant.
- **Money-moving actions need your crypto wallet.** Linking a wallet, connecting an AI tool, approving a payment and
  changing settings all need a signature from a linked wallet; an email session alone isn't enough.
- More detail: [Architecture and security](/docs/security) and the [SpendController contract](/docs/spend-controller).

---

## FAQ

**Does Allotr hold my money?** No. It stays in your crypto wallet until it's spent, except for the small buffer in the
agent wallet, which comes back to you.

**Is there a separate permission for every chat?** No. You grant once; every chat, task and AI tool uses the same grant.

**Why does my wallet show a warning when I give a limit?** You sign a USDC allowance for a contract, and wallets warn
about contracts they don't know well yet. Check that the site is `app.allotr.xyz` and that the spender is the
[SpendController address](/docs/spend-controller). The allowance equals what your active grants can still use.

**Can a payment be reversed?** No. A payment is final once it's on-chain. If a seller takes the money without delivering,
your blocklist records it; asking for the money back is between you and the seller.

**Do the APIs need to use Allotr?** No. Agents pay any x402 seller with a standard signed transfer.

**Can I run the MCP server myself?** Yes. The same code runs locally; the source is on [GitHub](https://github.com/0xAlpErTunga/allotr) and
[Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md) lists what it needs.
