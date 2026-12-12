# Allotr

Spending controls and payment infrastructure for AI agents, built on x402 (machine-to-machine payments over HTTP 402).
The protocol pieces (facilitator, server middleware, client) are written from scratch, without the official SDK.
Networks: **Base** and **Base Sepolia** (development uses the testnet). Token: **USDC**. Language: **TypeScript + viem**.

The hosted service runs at [app.allotr.xyz](https://app.allotr.xyz) (open beta on Base; a test version at
[testnet.allotr.xyz](https://testnet.allotr.xyz)). Guides for agents and sellers: [allotr.xyz/docs](https://allotr.xyz/docs).

## Parts

| Folder | What it does |
|---|---|
| `packages/shared` | Shared chain settings, USDC address, x402 v2 types, RPC fallback, service wallets, SSRF-safe fetch |
| `packages/facilitator` | Verification + settlement core; HTTP-independent, embeddable |
| `packages/server` | Middleware that makes an API paid (Hono), with an HTTP or embedded facilitator |
| `packages/client` | Client that pays 402s according to a policy: limits, budget ledger, approval threshold, blocklist, spending wallet |
| `packages/spend-controller` | SDK for the SpendController contract: EIP-712 typed data, top-up/refund senders, fee helpers |
| `packages/delegation` | Spending grants via MetaMask delegations (EIP-7702, ERC-7710) and Coinbase Spend Permissions (optional adapters) |
| `contracts/` | `SpendController`: limited, revocable, hierarchical spending grants from the user's wallet (Foundry) |
| `apps/facilitator` | Facilitator HTTP service (`/verify`, `/settle`, `/supported`) with API keys, fee ledger and webhooks |
| `apps/server` | Sample paid API: joke 0.001, quote 0.005, weather 0.01, report 0.02 USDC |
| `apps/budget-service` | Optional budget service: gasless relay for grants, top-ups and refunds (separate from the facilitator) |
| `apps/mcp` | Allotr MCP server: budget and payment tools for an orchestrator model and its sub-agents (local or hosted, OAuth 2.1) |
| `apps/web` | Web panel: connect a wallet, grant budgets, approvals, settings, seller setup |
| `apps/agent` | Claude agent example: reads the catalog, uses paid services within the client policy |
| `apps/site` | Website and documentation (allotr.xyz) |

## Setup

```bash
npm install
npm run wallets           # creates the test wallets, writes them to .env (never overwrites existing ones)
npm run balances          # shows ETH and USDC balances
npm run signed-transfer   # EIP-3009: the agent signs, the facilitator submits (0.01 USDC) + attack attempts
npm run facilitator       # facilitator service → http://localhost:4020
npm run server            # paid API → http://localhost:4021
npm run budget            # budget service (relay) → http://localhost:4030
npm run mcp               # MCP server → http://127.0.0.1:4040/mcp
npm run web               # local web page → http://localhost:5173
npm run agent             # Claude agent chat (needs ANTHROPIC_API_KEY)
npm test                  # unit and integration tests; no chain or Claude access
npm run contracts:test    # SpendController tests (needs Foundry)
```

Node 24+ is required (TypeScript files run directly, without a build step). Live end-to-end checks against the testnet:
`npm run facilitator:e2e`, `npm run server:e2e`, `npm run client:e2e`, `npm run interop:client`, `npm run interop:server`.

Licensing: open core, see [LICENSING.md](LICENSING.md).

> ⚠️ `.env` holds testnet keys only; still, don't share it or add it to git.
