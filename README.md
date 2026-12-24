# Allotr

Spending controls and payment infrastructure for AI agents, built on x402 (machine-to-machine payments over HTTP 402).
The protocol pieces (facilitator, server middleware, client) are written from scratch, without the official SDK.
Networks: **Base** and **Base Sepolia** (development uses the testnet). Token: **USDC**. Language: **TypeScript + viem**.

The hosted service runs at [app.allotr.xyz](https://app.allotr.xyz) (open beta on Base; a test version at
[testnet.allotr.xyz](https://testnet.allotr.xyz)). Guides are at [allotr.xyz/docs](https://allotr.xyz/docs):
[giving an AI agent a limit](https://allotr.xyz/docs/agents), [charging for an API](https://allotr.xyz/docs/sellers),
[using the npm packages in your own code](https://allotr.xyz/docs/developers) and
[troubleshooting](https://allotr.xyz/docs/troubleshooting).

To use the libraries you don't need this repository: `npm install @allotrxyz/client viem` (agents) or
`npm install @allotrxyz/server hono viem` (APIs). To run the whole service yourself, see
[docs/self-hosting.md](docs/self-hosting.md).

## Parts

| Folder | What it does |
|---|---|
| [`packages/shared`](packages/shared) | Shared chain settings, USDC address, x402 v2 types, RPC fallback, service wallets, SSRF-safe fetch |
| [`packages/facilitator`](packages/facilitator) | Verification + settlement core; HTTP-independent, embeddable |
| [`packages/server`](packages/server) | Middleware that makes an API paid (Hono), with an HTTP or embedded facilitator |
| [`packages/client`](packages/client) | Client that pays 402s according to a policy: limits, budget ledger, approval threshold, blocklist, spending wallet |
| [`packages/spend-controller`](packages/spend-controller) | SDK for the SpendController contract: EIP-712 typed data, top-up/refund senders, fee helpers |
| [`packages/delegation`](packages/delegation) | Spending grants via MetaMask delegations (EIP-7702, ERC-7710) and Coinbase Spend Permissions (optional adapters) |
| [`contracts/`](contracts) | `SpendController`: limited, revocable, hierarchical spending grants from the user's wallet (Foundry) |
| `apps/facilitator` | Facilitator HTTP service (`/verify`, `/settle`, `/supported`) with API keys, fee ledger and webhooks |
| `apps/server` | Sample paid API: joke 0.001, quote 0.005, weather 0.01, report 0.02 USDC |
| `apps/budget-service` | Optional budget service: gasless relay for grants, top-ups and refunds (separate from the facilitator) |
| `apps/mcp` | Allotr MCP server: budget and payment tools for an orchestrator model and its sub-agents (local or hosted, OAuth 2.1) |
| `apps/web` | Web panel: connect a wallet, grant budgets, approvals, settings, seller setup |
| `apps/agent` | Claude agent example: reads the catalog, uses paid services within the client policy |
| `apps/site` | Website and documentation (allotr.xyz) |
| [`plugins/allotr`](plugins/allotr) | Plugin for Cursor and Grok Build: the MCP server address and a skill |

## Development setup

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

Contributing: [CONTRIBUTING.md](CONTRIBUTING.md). Licensing: open core, see [LICENSING.md](LICENSING.md). Security problems:
`security@allotr.xyz`, not a public issue.

> ⚠️ `.env` holds testnet keys only; still, don't share it or add it to git.
