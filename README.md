# Allotr

[![Test](https://github.com/0xAlpErTunga/allotr/actions/workflows/test.yml/badge.svg)](https://github.com/0xAlpErTunga/allotr/actions/workflows/test.yml)
[![npm](https://img.shields.io/npm/v/@allotrxyz/client?label=%40allotrxyz%2Fclient)](https://www.npmjs.com/package/@allotrxyz/client)
[![Tested with x402-conformance · Optitransfer](https://atsp-protocol.github.io/x402-conformance/badge/allotr.svg)](https://atsp-protocol.github.io/x402-conformance/matrix/#allotr)


**Payment rails for AI agents.** Give Claude, ChatGPT, Codex or your own agent a spending limit from your crypto wallet, and
it can pay for APIs by itself, in USDC on Base. The limit is enforced on-chain and you can stop it at any time.

Payments use [x402](https://www.x402.org/): an API answers "402 Payment Required" with its price, the agent signs a payment
and gets the data. No card, and no account with each API.

![The Allotr panel: what your agents can spend now, and the limit you gave (sample data)](docs/images/panel.png)

[Website](https://allotr.xyz) · [Panel](https://app.allotr.xyz/app/) · [Docs](https://allotr.xyz/docs) ·
[Test version](https://testnet.allotr.xyz/app/) (test USDC) · [Status](https://app.allotr.xyz/status)

## Let your AI tool pay

1. Open [app.allotr.xyz](https://app.allotr.xyz/app/), link a wallet that holds USDC on Base and give a limit, for example 5 USDC
   a day and 20 in total. You sign twice; you don't need ETH.
2. Connect your AI tool to `https://app.allotr.xyz/mcp`. In Claude Code:

   ```bash
   claude mcp add --transport http allotr https://app.allotr.xyz/mcp
   ```

3. Give it a task with a budget: *"Get today's weather report from a paid source. Budget 0.05 USDC."*

It also works with ChatGPT, Codex, Gemini, Cursor, VS Code and others: [setup for each tool](https://allotr.xyz/docs/agents).

**What keeps it safe**

- **Your money stays in your wallet.** You give a permission, not a deposit. The agent wallet holds only a small buffer
  (default 2 USDC, you can change it).
- **The limits are in a contract:** per day, in total and until when. Nobody can go past them, including us.
- **Large payments wait for your approval,** and sellers reported by many users are flagged.

## Charge for your API

```bash
npm install @allotrxyz/server hono viem
```

```ts
import { Hono } from "hono";
import { paymentMiddleware, httpFacilitator } from "@allotrxyz/server";

const facilitator = httpFacilitator("https://facilitator.allotr.xyz", { apiKey: process.env.ALLOTR_FACILITATOR_KEY });

const app = new Hono();
app.use(
  paymentMiddleware(facilitator, {
    "GET /api/data": { price: "0.01", payTo: "0xYOUR_WALLET", description: "Example paid data" },
  }),
);
app.get("/api/data", (c) => c.json({ ok: true }));
```

Set `ALLOTR_NETWORK=base` for real USDC (the default is the test network). Payments go straight from the agent to your
wallet; our facilitator sends the transaction and pays the gas. The official `@x402/*` packages work with it too.
[Seller guide](https://allotr.xyz/docs/sellers)

## See it work

Ask our paid sample API for its cheapest answer:

```bash
curl -i https://demo.allotr.xyz/api/joke
```

It answers `402 Payment Required` with the price (0.001 USDC), the network and the address to pay. An agent connected to
Allotr pays that and gets the answer, which is just the word "deneme" ("test" in Turkish).

On Base:

- [A payment](https://basescan.org/tx/0x97fa8e0bd9967d041c9afecab38829e5e3da4f5dbfbe6785edb9768959c84a50): an agent wallet
  pays the sample API 0.01 USDC, sent by our facilitator.
- [The SpendController contract](https://basescan.org/address/0x87e38D6913BbC0597726bc9761687249EB857d7f#code) that enforces
  the limits: source verified, no owner, holds no funds ([how it works](https://allotr.xyz/docs/spend-controller)).

## Fees

| | |
|---|---|
| Agents: usage | 0.25% of what the agent spends |
| Agents: giving a limit | 0.01 USDC, once per limit |
| Agents: stopping a limit | free |
| Sellers: each settled payment | real gas cost × 1.25, at least 0.001 USDC; verification is free |

Open beta on Base: a limit can be at most 100 USDC in total. All details, including refunds:
[agents](https://allotr.xyz/docs/agents#fees), [sellers](https://allotr.xyz/docs/sellers#fees-and-credit).

## Build on it without an account

The parts that sign, check and settle payments are on npm (Apache-2.0). Your keys stay with you and nothing calls our servers
unless you choose our facilitator or relay.

| Package | For |
|---|---|
| [`@allotrxyz/client`](packages/client) | your own agent: pays 402 responses within limits you set |
| [`@allotrxyz/server`](packages/server) | your API: makes an endpoint paid |
| [`@allotrxyz/facilitator`](packages/facilitator) | checking and settling payments inside your own server |
| [`@allotrxyz/spend-controller`](packages/spend-controller) | reading and signing for the limits contract |
| [`selflatch`](packages/selflatch) | your service that holds the keys of hot wallets: notices a stolen key and stops everything |

Examples: [developer guide](https://allotr.xyz/docs/developers).

## What's in this repository

| Folder | What it does |
|---|---|
| [`packages/shared`](packages/shared) | Shared chain settings, USDC address, x402 v2 types, RPC fallback, service wallets, SSRF-safe fetch |
| [`packages/facilitator`](packages/facilitator) | Verification + settlement core; HTTP-independent, embeddable |
| [`packages/server`](packages/server) | Middleware that makes an API paid (Hono), with an HTTP or embedded facilitator |
| [`packages/client`](packages/client) | Client that pays 402s according to a policy: limits, budget ledger, approval threshold, blocklist, spending wallet |
| [`packages/spend-controller`](packages/spend-controller) | SDK for the SpendController contract: EIP-712 typed data, top-up/refund senders, fee helpers |
| [`packages/delegation`](packages/delegation) | Spending grants via MetaMask delegations (EIP-7702, ERC-7710) and Coinbase Spend Permissions (optional adapters) |
| [`packages/selflatch`](packages/selflatch) | Selflatch: compares what leaves the wallets with what was signed, and latches when they differ. Our own servers run on it |
| [`contracts/`](contracts) | `SpendController`: limited, revocable, hierarchical spending grants from the user's wallet (Foundry) |
| `apps/facilitator` | Facilitator HTTP service (`/verify`, `/settle`, `/supported`) with API keys, fee ledger and webhooks |
| `apps/server` | Sample paid API, every answer is "deneme" ("test"): joke 0.001, quote 0.005, weather 0.01, report 0.02 USDC |
| `apps/budget-service` | Optional budget service: gasless relay for grants, top-ups and refunds (separate from the facilitator) |
| `apps/sell-proxy` | Selling an API without code: takes the call, has it paid, passes it to the seller's API |
| `apps/mcp` | Allotr MCP server: budget and payment tools for an orchestrator model and its sub-agents (local or hosted, OAuth 2.1) |
| `apps/agent` | Claude agent example: reads the catalog, uses paid services within the client policy |
| [`plugins/allotr`](plugins/allotr) | Plugin for Cursor and Grok Build: the MCP server address and a skill |

The website, the documentation at [allotr.xyz](https://allotr.xyz) and the panel's web pages aren't in this repository: their design
and code aren't open source. The panel's server side is here (`apps/mcp`). Found a mistake in one of them? Open an issue here.

## Run it from source

```bash
npm install
npm run wallets           # creates the test wallets, writes them to .env (never overwrites existing ones)
npm run balances          # shows ETH and USDC balances
npm run signed-transfer   # EIP-3009: the agent signs, the facilitator submits (0.01 USDC) + attack attempts
npm run facilitator       # facilitator service → http://localhost:4020
npm run server            # paid API → http://localhost:4021
npm run budget            # budget service (relay) → http://localhost:4030
npm run mcp               # MCP server → http://127.0.0.1:4040/mcp
npm run grant:orchestrator # gives the local MCP server's agent a spending limit from your test wallet
npm run agent             # Claude agent chat (needs ANTHROPIC_API_KEY)
npm test                  # unit and integration tests; no chain or Claude access
npm run contracts:test    # SpendController tests (needs Foundry)
```

Node 24+ is required (TypeScript files run directly, without a build step). Live end-to-end checks against the testnet:
`npm run facilitator:e2e`, `npm run server:e2e`, `npm run client:e2e`, `npm run interop:client`, `npm run interop:server`.

Solana settlement is being built and no service uses it yet. The first real payments run on Solana Devnet, with test money:

```bash
npm run svm:wallets       # creates a fee payer, a test buyer and a test seller, adds them to .env, shows their addresses
npm run svm:balances      # their SOL and USDC, and what each still needs from the faucets
npm run svm:e2e           # payments on devnet: one that settles, a repeat, ten at once, a tampered one, an expired one
npm run interop:svm       # the official x402 client pays our facilitator, and our payment passes at the official one
```

The faucets: [devnet SOL](https://faucet.solana.com) for the fee payer, [devnet USDC](https://faucet.circle.com) for the buyer
and once for the seller (that opens its USDC account).

`.env` holds testnet keys only; still, don't share it or add it to git. To host the whole service yourself, see
[docs/self-hosting.md](docs/self-hosting.md).

## License, contributing, security

- **License:** the packages, the contract and the examples are Apache-2.0. The hosted services (`apps/mcp`,
  `apps/budget-service`, `apps/facilitator`, `apps/sell-proxy`) are FSL-1.1: you can read, change and run them, but not offer them
  as a competing service; each version becomes Apache-2.0 after two years. Details: [LICENSING.md](LICENSING.md).
- **Contributing:** [CONTRIBUTING.md](CONTRIBUTING.md).
- **Security problems:** write to `security@allotr.xyz`, please don't open a public issue. How keys and money are protected:
  [allotr.xyz/docs/security](https://allotr.xyz/docs/security).
