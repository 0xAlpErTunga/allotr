---
title: "Pro: orchestration, history and reputation"
description: "9 USDC a month. Your AI tool coordinates sub-agents with their own shares, plus spending history, unusual-behaviour alerts, the shared reputation network and a lower usage fee."
order: 2
group: agents
---

Pro is for running several agents together. Your AI tool becomes an **orchestrator**: it starts a task, splits the
budget among sub-agents and keeps track of what each one spends. Everything in [Pay as you go](/docs/agents) still
applies; Pro adds the features below.

> **Testnet:** while Allotr is on testnet, every Pro feature is available to everyone at no cost. The subscription
> and the 0.10% usage fee apply once we're on mainnet.

| | Pay as you go | Pro |
|---|---|---|
| Price | none | 9 USDC / month |
| Usage fee | 0.25% of spending | 0.10% of spending |
| Granting a spending permission | 0.01 USDC, once | 0.01 USDC, once |
| Transactions | unlimited | unlimited |
| Orchestrator: sub-agents with their own shares | – | ✓ |
| Several tasks at the same time | – | ✓ |
| Unusual-behaviour alerts and pausing | – | ✓ |
| Spending history in the panel | – | ✓ |
| Shared reputation network and verified-sellers mode | – | ✓ |

---

## How Pro is paid

You pay from your crypto wallet with no card involved. You give Allotr a spending permission of 9 USDC a month in the
same SpendController contract your agents use, and it's collected once every 30 days. You can cancel on the Plan page
of the panel at any time: Pro stays until the paid period ends and nothing more is charged. If a payment fails (the
permission was revoked or the wallet is short), Pro stays on for 3 more days while we retry daily, then ends. Your
agents carry on with Pay as you go; your grants, limits and refunds don't change.

---

## The orchestrator

```
your crypto wallet ──grant (limits on-chain)──▶ orchestrator (your AI tool, via Allotr MCP)
                                                  ├─ share ─▶ sub-agent A ──x402──▶ any paid API
                                                  ├─ share ─▶ sub-agent B ──x402──▶ any paid API
                                                  └─ share ─▶ sub-agent C ──x402──▶ any paid API
```

Give your AI tool a task, a budget and how many sub-agents to use, for example: *"Research these three companies with
paid data sources. Budget 0.10 USDC, use up to three sub-agents."* On top of the basic tools it uses:

| Tool | What it does |
|---|---|
| `allocate_budget` | gives a sub-agent a share of the task budget |
| `paid_fetch` with `agent` | pays as a named sub-agent, out of that sub-agent's share |
| `release_budget` | takes back a sub-agent's unused share so it can be given to another |
| `check_budget` | spending per sub-agent: payments, distinct sellers, most-bought content, what's left |

- **Shares are free.** They're limits inside the MCP server, not on-chain grants, so splitting and moving budget costs
  nothing.
- **The model splits, the server enforces.** The LLM decides who gets how much; the MCP server refuses any payment over
  a sub-agent's share, and the on-chain grant still caps everything.
- Sub-agents are your AI tool's own sub-agent feature. They share one MCP connection, so shares are a logical split;
  the real security boundary is your grant.

## Several tasks at once

Different chats on the same account can each run a task at the same time (up to 10 by default). Each task has its own
number, budget and shares, and they don't mix. They all draw on the same grant and the same buffer.

---

## Unusual-behaviour alerts

The MCP server watches each sub-agent and tells the orchestrator (and you, in the panel under "Approvals and alerts"):

- **Information:** a sub-agent has spent 50%, 80% and 100% of its share; the same content bought from 3 different
  addresses within 10 minutes; the same URL 5 times in 10 minutes; 30 requests in 60 seconds.
- **Pause:** 3 attempts to go over its share within 10 minutes, 3 payments that weren't settled within 10 minutes, or
  paying a seller that has blocklist strikes. A paused sub-agent's payments wait for your approval; you resume it from
  the panel.
- **Share approval (optional, off by default):** any payment that would take a sub-agent past a percentage of its share
  that you choose waits for your approval. Once approved, the rest of that share is unlocked for the task.

## Spending history

The panel lists every payment, top-up and refund with time, amount, fee, seller and task, so you can see where the
money went after the fact.

## Shared reputation and verified sellers

- **Shared reputation:** each account's blocklist evidence (payments taken without delivery, proven on-chain) is
  combined. When 5 different accounts report the same seller within 30 days, the seller is flagged for everyone until
  it's reviewed.
- **Verified-sellers mode:** in *verified* mode your agents only pay sellers that proved their domain and payout
  address in the Allotr directory. In the default *open* mode you choose what happens with suspended or flagged
  sellers: warn, require approval (the default) or block. Both settings are under Agent settings in the panel.

---

## Fees on Pro

| | Pro |
|---|---|
| Subscription | 9 USDC / month |
| Usage fee (the relay sends the top-ups and pays the gas) | 0.10% of what the agents spend, no minimum |
| Granting a spending permission (once per grant) | 0.01 USDC |
| Revocations | free |
| Refunds | free once the fees paid since the last refund reach 0.01 USDC (10 USDC of spending at 0.10%); below that the difference is deducted from the refund, along with any unpaid usage fee |

At 0.10%, spending 10 USDC costs 0.01 USDC. For someone whose agents spend 50 USDC a month, the lower fee saves 0.075
USDC; Pro is worth it for its features rather than the discount.
