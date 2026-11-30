---
title: "For agents: budgets from your wallet"
description: "Give an AI agent a spending limit, connect Claude, ChatGPT or Gemini to the Allotr MCP server and pay x402 APIs."
order: 1
---

Allotr lets an AI agent pay for APIs that charge with [x402](https://www.x402.org/), **inside limits you set on-chain**.
Your money stays in your wallet: you give a limited permission (a *grant*), not a deposit. Your AI tool (Claude,
ChatGPT, Gemini…) acts as the orchestrator: it starts a task, splits the budget across sub-agents and pays through the
Allotr MCP server.

> **Testnet only for now:** Base Sepolia (`eip155:84532`) and Circle test USDC. Mainnet follows an independent
> security audit. Test USDC is free from Circle's faucet.

| | |
|---|---|
| MCP server | `https://app.allotr.xyz/mcp` |
| Panel | `https://app.allotr.xyz/app/` |
| Contract | SpendController (daily limit, total limit, expiry; no owner, holds no funds) |

Contents: [How it works](#how-it-works) · [1. Give a budget](#1-give-a-budget) ·
[2. Connect your AI tool](#2-connect-your-ai-tool) · [3. Use it](#3-use-it) · [Guardrails](#guardrails) ·
[Buffer and refunds](#buffer-and-refunds) · [Fees](#fees) · [Security](#security) · [FAQ](#faq)

---

## How it works

```
your wallet ──grant (on-chain limits)──▶ orchestrator (your AI tool, via Allotr MCP)
                                           ├─ share ─▶ sub-agent A ──x402──▶ any paid API
                                           ├─ share ─▶ sub-agent B ──x402──▶ any paid API
                                           └─ share ─▶ sub-agent C ──x402──▶ any paid API
```

- **Grant:** you sign a permission in the SpendController contract: who may spend (your account's orchestrator), how
  much per day, how much in total, until when. The contract enforces it; nobody can go past it, including us.
- **Spending wallet:** the orchestrator keeps a small buffer (0.20 USDC by default, adjustable in the panel) in its own address and tops it up
  from your grant when it runs low. Payments to sellers are standard EIP-3009 transfers, so **every x402 seller works**.
- **Gasless:** neither you nor the agent needs ETH. The Allotr relay sends top-ups and refunds; you can also send them
  yourself.
- **Shares:** inside a task, the orchestrator allocates a share to each sub-agent. Shares are enforced by the MCP server;
  the on-chain grant is the hard ceiling over everything.

---

## 1. Give a budget

Go to `https://app.allotr.xyz/app/`.

1. **Sign in** with an email code, Google or a wallet (SIWE).
2. **Link a wallet** that holds test USDC. You can link several and order them; grants are used in that order.
3. **Grant a permission** to your account's orchestrator: you pick the daily limit, total budget and duration. You sign twice (a USDC
   `permit` and the grant); no ETH needed, the relay sends the transaction. Creating a grant costs 0.01 USDC.

You can see each grant's remaining amount in the panel and revoke it with one signature.

---

## 2. Connect your AI tool

The server is a standard remote MCP server (Streamable HTTP + OAuth 2.1). Use the address **exactly**:
`https://app.allotr.xyz/mcp` (no trailing dot or slash). The first connection opens a sign-in page: sign in, then
approve the connection with a signature from your linked wallet.

| Client | How to add | Status |
|---|---|---|
| **claude.ai** (web, desktop) | Settings → Connectors → Add custom connector → the URL above | tested with real payments |
| **Claude Code** | `claude mcp add --transport http allotr https://app.allotr.xyz/mcp`, then sign in from `/mcp` | tested with real payments |
| **ChatGPT desktop / Codex** | Plugins → Add → Connect to a custom MCP (Streamable HTTP) → the URL above | tested with real payments |
| **Gemini app** | add a connector with the URL above | tested with real payments |
| **Gemini CLI** | `~/.gemini/settings.json` → `mcpServers.allotr.httpUrl` = the URL above | sign-in works; payments not yet tested |

---

## 3. Use it

Give your AI tool a task and a budget, for example: *"Research these three companies with paid data sources. Budget
0.10 USDC, use up to three sub-agents."* The tools it uses:

| Tool | What it does |
|---|---|
| `start_task` | opens a task with a budget; returns a task number used in every other call |
| `list_services` | lists paid services and prices (the example API and verified sellers; `query` searches) |
| `allocate_budget` | gives a sub-agent a share of the task budget |
| `paid_fetch` | calls a paid API as a sub-agent (`url`, `GET`/`POST`, optional body); pays with x402 if needed |
| `check_budget` | spending per sub-agent, remaining shares, warnings |
| `release_budget` | takes back a sub-agent's unused share |
| `end_task` | closes the task and reports; `refund: true` also returns the buffer to you |

Several sessions can run tasks at the same time on the same account; each uses its own task number.

---

## Guardrails

All of these run in the MCP server. The on-chain grant is the last line in every case.

- **Approval for large payments:** a single payment above the threshold (25% of the task budget by default; change it
  anywhere from 1% to 100% under Agent settings in the panel) is not made; it
  waits in the panel under "Approvals and alerts" until you approve it with a wallet signature. The agent then repeats
  the same call. No answer, no payment. Approvals expire (pending 1 hour, approved 15 minutes) and are single-use.
- **Share approval (optional, off by default):** pause any payment that would push a sub-agent past a percentage of its
  share that you pick. Recommended if you
  run a single agent.
- **Unusual behaviour:** information lines when a sub-agent has spent 50/80/100% of its share or buys the same content
  repeatedly; the sub-agent is **paused** after repeated over-share attempts, repeated unsettled payments, or paying a
  seller with blocklist strikes.
- **Sellers:** in *open* mode (default) your agent can pay any x402 seller, with limits and a blocklist. In *verified*
  mode it pays only sellers that proved their domain and payout address in the Allotr directory. For suspended or
  flagged sellers you choose: warn, require approval (default) or block. Both settings live under Agent settings in the
  panel.
- **Blocklist and shared reputation:** a seller that takes payment without delivering gets a strike (proven on-chain);
  repeated strikes ban it for 24 hours, then 7 days, then permanently. When 5 different accounts report the same seller
  within 30 days, it is flagged for everyone until it is reviewed.
- **Safe fetching:** paid calls go only to public https addresses; redirects are never followed, so a payment signature
  can't be sent to another site.

---

## Buffer and refunds

- The orchestrator's spending wallet is topped up to the **buffer target** when it falls below a threshold (default
  0.20 USDC; you can change it in the panel with a signature). Larger single payments are still covered, up to 10 USDC.
- When a task ends, the buffer stays for the next task (so it starts without a top-up). After 24 hours without activity,
  or when you ask (`end_task` with `refund: true`), what's left goes back to the wallet it came from.

---

## Fees

| | |
|---|---|
| Moving money from your grant to the agent's spending wallet (a top-up; the Allotr relay sends it and pays the gas) | 0.25% of the amount moved, no minimum |
| Granting a spending permission (once per grant, when you give your agent a permission from your crypto wallet in the panel; the same for an on-chain sub-grant). Giving a task a budget and sharing it among sub-agents are free | 0.01 USDC |
| Refunds and revocations | free |
| Transactions you send yourself | free (you pay the gas) |

Top-up fee examples: moving 0.15 USDC costs 0.000375 USDC and moving 10 USDC costs 0.025 USDC. The fee is deducted
from your grant along with the amount. Because the wallet is topped back up to its target, the amount moved is usually
what the agents spent since the last top-up, so in practice you pay 0.25% of what they spend.

Fees are part of the message you sign, and the client refuses to sign a fee above its cap (by default a minimum of at
most 0.01 USDC and at most 1%; if you run your own client, you can change the cap).
The relay can't take more than what you signed.

---

## Security

- **We never hold your wallet key.** The server holds the orchestrator's session key (encrypted at rest). It can only
  spend inside your grant; if it leaked, the loss would be limited by your daily limit, and you can revoke the grant
  with one signature.
- **Money-moving actions need your wallet.** Linking a wallet, connecting an AI tool, approving a payment and changing
  settings all require a signature from a linked wallet; an email session alone is not enough.
- **The model doesn't decide limits.** The LLM chooses how to split the budget; the MCP server and the contract enforce
  the limits regardless of what the model says.

---

## FAQ

**Does Allotr hold my money?** No. It stays in your wallet until it is spent, except for the small buffer in the
orchestrator's spending wallet, which is refunded to you.

**Do the APIs need to use Allotr?** No. Agents pay any x402 seller with a standard signed transfer.

**Can I run the MCP server myself?** Yes, the same code runs locally. The hosted server is the default so you don't
have to set anything up.

**When is mainnet?** After an independent security audit. For now it runs on testnet (test USDC, no real money).
