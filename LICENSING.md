# Licenses

Allotr is licensed with an "open core" model: the parts that run inside the agent, sign money and need to be inspectable
by anyone are **open source**; the hosted services we operate are **source-available** (readable, usable for your own
business, but not offerable as a competing commercial service; every release becomes Apache 2.0 after two years).

| Folder | License | Why |
|---|---|---|
| `packages/client` (`@allotrxyz/client`) | [Apache-2.0](LICENSE) | Signs with the agent's wallet: must be open for trust |
| `packages/server` (`@allotrxyz/server`) | Apache-2.0 | Added to sellers' APIs; wide adoption |
| `packages/facilitator` | Apache-2.0 | Verification/settlement core; a seller can run it embedded |
| `packages/spend-controller` | Apache-2.0 | Contract SDK |
| `packages/selflatch` (`selflatch`) | Apache-2.0 | Notices when a wallet's key is in other hands; for anyone to use, please say "Selflatch by Allotr" |
| `packages/delegation`, `packages/shared` | Apache-2.0 | Helper libraries |
| `contracts/` (SpendController) | Apache-2.0 | On-chain code must be verifiable by everyone |
| `apps/agent`, `apps/server` | Apache-2.0 | Example applications |
| `scripts/`, other root files | Apache-2.0 | |
| `apps/mcp` | [FSL-1.1-ALv2](apps/mcp/LICENSE.md) | Hosted MCP service (revenue) |
| `apps/budget-service` | FSL-1.1-ALv2 | Relay service (revenue) |
| `apps/facilitator` | FSL-1.1-ALv2 | Hosted facilitator service (revenue) |
| `apps/sell-proxy` | FSL-1.1-ALv2 | Selling an API without code (revenue) |
| `apps/signer` | [FSL-1.1-ALv2](apps/signer/LICENSE.md) | Signs for the hosted agents |

The `LICENSE` / `LICENSE.md` file in each folder and the `license` field in `package.json` apply. If a folder has no
license file of its own, the root [LICENSE](LICENSE) (Apache 2.0) applies. Third-party dependencies (including
OpenZeppelin and forge-std under `contracts/lib`) come with their own licenses. So does
`apps/facilitator/src/billing/suffixes.dat`, the [Public Suffix List](https://publicsuffix.org) (MPL 2.0).

## What do the licenses allow?

- **Apache 2.0:** any use including commercial, modification and distribution; copyright and license notices must be
  kept and changed files marked. It also grants patent rights (contributors can't later sue over patents).
- **FSL-1.1-ALv2 (Functional Source License):** the code can be read and modified; it can be used internally, for
  education, research and professional services to customers. **The only thing prohibited is "competing use":** offering
  this software, or a product that does the same job, to others as a commercial service. Each release automatically
  becomes Apache 2.0 two years after it's published.

## Note

The "Licensor" is currently written as "Allotr"; it will be replaced with the legal name once a company is formed.
This page is a summary, not legal advice; the license files are what applies.
