---
title: "MCP tools"
description: "The seven tools your AI tool gets from Allotr: what each one does, what it takes and what it returns."
---

You don't call these yourself. You give your AI tool a task and a budget, and it uses them. This page is for people who want to know what happens, or who write prompts and agents.

<a id="order"></a>

## The usual order

```
start_task → list_services → paid_fetch → end_task
```

With several sub-agents, `allocate_budget` comes before each one's first payment, and `check_budget` and `release_budget` in between.

## `start_task`

Opens a task with a budget and returns a task number used in every other call. No money moves yet.

| Input | Meaning |
|---|---|
| `title` | Short name you'll see in the panel, up to 120 characters |
| `budget_usdc` | The task's total budget as text, for example `"0.40"`. At most 5 USDC |

## `list_services`

Lists paid services and prices: the example API and verified sellers; with `query` it also searches the Allotr facilitator's service catalog and the [x402 Bazaar](https://docs.cdp.coinbase.com/x402/bazaar) for other services payable on this network (listed by the sellers themselves, not verified).

| Input | Meaning |
|---|---|
| `query` | optional. Words to search for, up to 100 characters |

## `paid_fetch`

Calls a paid API (`url`, `GET`/`POST`, optional body) and pays with x402 if needed. The answer holds the HTTP status, what was paid, what's left of the share and the first 4,000 characters of the body.

| Input | Meaning |
|---|---|
| `task_id` | The task's number. Can be left out while only one task is open |
| `agent` | Whose share pays. The name used in `allocate_budget` |
| `url` | Full https address of the paid API |
| `path` | Instead of `url`, for our sample API: `/api/joke` |
| `method` | `GET` or `POST`. `POST` if there is a body |
| `body` | Text for `POST`, up to 16,000 characters |

<div class="note care">

**“Pending” means don't repeat.** The payment was signed but not confirmed. About 2 minutes later we check on-chain, and if the money didn't move it returns to the budget.

</div>

## `check_budget`

What has been spent, what's left and any warnings. Free, and safe to repeat.

| Input | Meaning |
|---|---|
| `task_id` | The task's number. Can be left out while only one task is open |

## `allocate_budget`

Gives a sub-agent a share of the task's budget. The amount is added to what it already has. No money moves; it's bookkeeping inside the task, up to 50 sub-agents.

| Input | Meaning |
|---|---|
| `task_id` | The task's number. Can be left out while only one task is open |
| `agent` | Name of the sub-agent, up to 64 letters, digits, `.`, `_` or `-` |
| `amount_usdc` | Amount to add, as text: `"0.15"` |

## `release_budget`

Takes back what a sub-agent hasn't used, so another one can have it. Money already spent, and payments still pending, stay counted.

| Input | Meaning |
|---|---|
| `task_id` | The task's number. Can be left out while only one task is open |
| `agent` | Name of the sub-agent, up to 64 letters, digits, `.`, `_` or `-` |

## `end_task`

Closes the task and reports; `refund: true` also returns the buffer to you. A closed task can't be reopened. One that isn't used for 24 hours closes by itself.

| Input | Meaning |
|---|---|
| `task_id` | The task's number. Can be left out while only one task is open |
| `refund` | `true` also sends what's left in the agent wallet back to you, once every 24 hours. Starts at `false` |

## Good to know

### Do the APIs need to use Allotr?

No. Agents pay any x402 seller with a standard signed transfer.

### Can I run the MCP server myself?

Yes. The same code runs locally; the source is on [GitHub](https://github.com/0xAlpErTunga/allotr) and
[Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md) lists what it needs.
