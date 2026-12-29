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

With several sub-agents, `allocate_budget` comes before each one's first payment, and `check_budget` and `release_budget` are used along the way.

## `start_task`

Opens a task with a budget and returns a task number used in every other call. No money moves yet.

| Input | Meaning |
|---|---|
| `title` | Short name you'll see in the panel, up to 120 characters |
| `budget_usdc` | The task's total budget as text, for example `"0.40"`. At most 5 USDC |

## `list_services`

Lists paid services and prices: the sample API and verified sellers. With `query`, it also searches the Allotr facilitator's service catalog and the [x402 Bazaar](https://docs.cdp.coinbase.com/x402/bazaar) for other services payable on this network (listed by the sellers themselves, not verified).

| Input | Meaning |
|---|---|
| `query` | Optional. Words to search for, up to 100 characters |

## `paid_fetch`

Calls a paid API (`url`, `GET`/`POST`, optional body) and pays with x402 if needed. The result contains the HTTP status, what was paid, what's left of the share and the first 4,000 characters of the body.

If the paid answer is empty or only an error message, the result says so, and the payment is marked in the panel.

| Input | Meaning |
|---|---|
| `task_id` | The task's number. Can be left out while only one task is open |
| `agent` | Whose share the payment comes out of. Use the same name as in `allocate_budget` |
| `url` | Full https address of the paid API |
| `path` | Instead of `url`, for our sample API: `/api/joke` |
| `method` | `GET` or `POST`. Defaults to `POST` if there is a body |
| `body` | Text for `POST`, up to 16,000 characters |

<div class="note care">

**“Pending” means don't repeat.** The payment was signed but not confirmed. About 2 minutes later we check on-chain, and if the money didn't move, the amount goes back to the budget.

</div>

## `check_budget`

Shows what has been spent, what's left and any warnings. It's free and safe to repeat.

| Input | Meaning |
|---|---|
| `task_id` | The task's number. Can be left out while only one task is open |

## `allocate_budget`

Gives a sub-agent a share of the task's budget. The amount is added to what it already has. No money moves; it's only bookkeeping inside the task. A task can have up to 50 sub-agents.

| Input | Meaning |
|---|---|
| `task_id` | The task's number. Can be left out while only one task is open |
| `agent` | Name of the sub-agent, up to 64 letters, digits, `.`, `_` or `-` |
| `amount_usdc` | Amount to add, as text: `"0.15"` |

## `release_budget`

Takes back what a sub-agent hasn't used, so another one can have it. Money already spent and payments still pending continue to count.

| Input | Meaning |
|---|---|
| `task_id` | The task's number. Can be left out while only one task is open |
| `agent` | Name of the sub-agent, up to 64 letters, digits, `.`, `_` or `-` |

## `end_task`

Closes the task and gives a report; `refund: true` also returns the buffer to you. A closed task can't be reopened. A task that isn't used for 24 hours closes automatically.

| Input | Meaning |
|---|---|
| `task_id` | The task's number. Can be left out while only one task is open |
| `refund` | `true` also sends what's left in the agent wallet back to you, at most once every 24 hours. Defaults to `false` |

## Good to know

### Do the APIs need to use Allotr?

No. Agents pay any x402 seller with a standard signed transfer.

### Can I run the MCP server myself?

Yes. The same code runs locally; the source is on [GitHub](https://github.com/0xAlpErTunga/allotr) and
[Self-hosting](https://github.com/0xAlpErTunga/allotr/blob/main/docs/self-hosting.md) lists what it needs.
