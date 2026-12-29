---
title: "Let your AI tool pay"
description: "Give Claude, ChatGPT or another AI tool a spending limit from your own wallet, and make a first paid request."
---

By the end of this page, your AI tool will be able to buy from any API that charges with [x402](https://www.x402.org/), within
a limit that you set and can stop at any time. It takes about five minutes.

**You need** a crypto wallet with a little USDC on Base. A browser extension such as MetaMask, Rabby or Coinbase Wallet works,
and so does a Base Account or the browser inside a wallet's phone app. You don't need ETH.

<div class="note">

Allotr is in open beta on Base. A grant can hold at most 100 USDC, and Pro features are free during the beta. It isn't available
in [some countries](/docs/troubleshooting#countries).

</div>

## Set it up

<ol class="steps">
<li>

### Sign in and link a wallet

Open [app.allotr.xyz/app](https://app.allotr.xyz/app/) and sign in with an email code, Google or your wallet. If you didn't
sign in with the wallet that holds your USDC, link it now.

</li>
<li>

### Give a limit

On the **Wallet** page, press **Give a limit**. You sign twice; we send the transaction and pay its gas. Creating a limit
costs 0.01 USDC, once.

| Field | Default | What it means |
|---|---|---|
| Per day, at most | 5 USDC | The most that can leave your wallet in one day |
| In total, at most | 20 USDC | The most that can leave your wallet over the life of this limit |
| Valid for | 30 days | The limit stops working after this |

</li>
<li>

### Connect your AI tool

Allotr is a remote MCP server. Add it to your tool with this address, exactly as written:

```
https://app.allotr.xyz/mcp
```

<div class="tabs">
<div data-label="Claude">

Open **Settings → Connectors → Add custom connector** and paste the address. The sign-in page opens automatically.

</div>
<div data-label="Claude Code">

```bash
claude mcp add --transport http allotr https://app.allotr.xyz/mcp
```

Then type `/mcp` in Claude Code and sign in.

</div>
<div data-label="ChatGPT">

On the web, open [chatgpt.com/plugins](https://chatgpt.com/plugins), press **+**, then **Add custom MCP server**. Paste the
address, choose OAuth and press **Create as a plugin**.

In the desktop app, open **Plugins → Add → Connect to a custom MCP (Streamable HTTP)**, paste the address and press
**Authenticate**.

</div>
<div data-label="Codex">

```bash
codex mcp add allotr --url https://app.allotr.xyz/mcp
codex mcp login allotr
```

</div>
<div data-label="Gemini">

Add a connector with the address above. The sign-in page opens automatically.

</div>
<div data-label="Cursor">

Put this in `~/.cursor/mcp.json`:

```json
{ "mcpServers": { "allotr": { "url": "https://app.allotr.xyz/mcp" } } }
```

</div>
<div data-label="VS Code">

Open **Chat: Open Customizations → MCP Servers → Add Server → HTTP**, paste the address and press **Authenticate**.

</div>
</div>

The first time, you sign in and approve the connection with a signature from your wallet. Other tools, such as Grok
Build, OpenCode, Zed or Perplexity, are covered on [Connect your AI tool](/docs/agents/connect).

</li>
<li>

### Ask for something paid

Paste this into your AI tool:

```
Use Allotr with a budget of 0.01 USDC to buy me a joke
```

It opens a task, finds our sample API, pays for one request and shows you the answer. The payment appears on the **Activity**
page of the panel, with a link to the transaction.

</li>
</ol>

## What just happened

<ol class="flow">
<li data-from="You" data-to="Contract"><span>You signed a limit. The contract enforces it, and nobody can exceed it, not even us.</span></li>
<li data-from="Your wallet" data-to="Agent wallet"><span>A small amount, 2 USDC unless you change it, moved to your agent's own address.</span></li>
<li data-from="Agent wallet" data-to="Seller"><span>The agent paid for the request from there.</span></li>
</ol>

<div class="note care">

**The daily limit counts what leaves your wallet, not each payment.** After the first request, about 2 USDC of today's limit is
used even though only 0.01 was spent. The rest isn't gone: it waits in the agent wallet for the next request.

</div>

## Three limits apply at once

| Limit | Who enforces it | How you set it |
|---|---|---|
| Your grant: daily limit, total limit and end date | The contract, on-chain | In the panel, with a signature |
| The task's budget, at most 5 USDC | Our server | In your request to the AI tool |
| Approval for large payments, above 25% of the task's budget | Our server, until you sign | **Settings** in the panel |

If your grant is 5 USDC a day, all your chats and tools together can't take more than that from your wallet in a day.
For more, see [Limits and the agent wallet](/docs/agents/limits).

## Stop it, or take the money back

- **Stop** on the Wallet page ends the limit with one signature, free of charge. Nothing more can leave your wallet through it.
- **Withdraw** returns what is still in the agent wallet. After 24 hours without activity, it comes back automatically.
- You don't need us to stop: you can also [stop a grant on a block explorer](/docs/troubleshooting#stop-a-grant-without-us).

## What it costs

| | |
|---|---|
| Usage | 0.25% of what your agents spend, so 0.025 USDC on 10 USDC |
| Setting a limit | 0.01 USDC, once |
| Stopping a limit | Free |
| Getting money back | Free once you've paid 0.01 USDC in usage fees since the last refund; otherwise the difference is deducted |
| Network fees (gas) | We pay them |

For a worked example, see [Fees for agents](/docs/agents/fees).

## Try it without real money

A copy of the service runs on the Base Sepolia test network. Use the panel at
[testnet.allotr.xyz/app](https://testnet.allotr.xyz/app/) and the MCP address `https://testnet.allotr.xyz/mcp`. The USDC there
has no value.
