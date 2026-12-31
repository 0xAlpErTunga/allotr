# Self-hosting

The hosted services (MCP, facilitator, budget relay, sample API) run as one container. `scripts/start-stack.ts`
starts and supervises them; only the MCP service listens publicly.

| Service | Port | Exposed? |
|---|---|---|
| MCP + OAuth + sign-in + panel (`/app`) + the panel's relay proxy (`/relay`) | 4041 | Yes |
| Facilitator | 4020 | No (127.0.0.1); reachable on its own domain through the MCP service when `FACILITATOR_PUBLIC_HOST` is set |
| Sample paid API | 4021 | No; reachable on its own domain when `DEMO_PUBLIC_HOST` is set |
| Budget relay | 4030 | No (the panel only reaches `/relay/spend/grant`, `/relay/spend/revoke`, `/relay/info`) |

The panel's web pages aren't in this repository, only its server side (`apps/mcp/src/panel-http.ts` lists the endpoints). Without
them the services run, but there is no page to link a wallet, give a limit or approve a large payment on. A build of your own
in `apps/web/dist-panel` is served under `/app`.

Every service listens on 127.0.0.1 unless its `*_HOST` variable says otherwise (`MCP_HOST`, `FACILITATOR_HOST`,
`BUDGET_HOST`, `SERVER_HOST`); the start script sets `MCP_HOST=0.0.0.0` only for the MCP service.

Each child process gets a V8 heap cap (MCP 256 MB, facilitator 128 MB, relay 128 MB, sample API 96 MB); override one
with `STACK_HEAP_MB_MCP`, `STACK_HEAP_MB_FACILITATOR`, `STACK_HEAP_MB_BUDGET` or `STACK_HEAP_MB_SERVER`.
The MCP service keeps at most `MCP_MAX_LOADED_TENANTS` (default 5000) accounts loaded in memory (about 15 KB each);
past that the least recently used idle ones are dropped and reloaded on their next request. It doesn't limit accounts or
requests.

Persistent data lives under `/data` (SQLite databases and backups). The stack is single-machine by design: SQLite and
in-process nonce managers, so run exactly one instance.

The included `fly.toml` targets Fly.io, but any host that runs a container with a persistent volume works.

## Network

`ALLOTR_NETWORK` picks the network (`base-sepolia` or `base`; the registry is `packages/shared/src/networks.ts`). Every
database is tied to the network it was created on and refuses to open on another, so test and real money are separate
deployments with their own volume, keys and domain. Run `npm run network:check` before deploying to compare the
registry with the chain. Without a SpendController deployment for the network (registry entry or
`SPEND_CONTROLLER_ADDRESS` + `SPEND_CONTROLLER_DEPLOY_BLOCK`) MCP and the relay refuse to start.

## Secrets

Give secrets through your host's secret store, never in the image or the repository. Generate fresh keys for each
deployment (sharing a key with local development makes nonces collide). `npm run -s key:new -- <NAME>` prints a
`NAME=0x…` line for piping into a secret store; it refuses to write to a terminal.

| Variable | What | Required |
|---|---|---|
| `FACILITATOR_PRIVATE_KEY` | The facilitator's settlement wallet (pays gas) | Yes |
| `BUDGET_RELAYER_PRIVATE_KEY` | The budget relay's wallet (pays gas) | Yes |
| `SELLER_ADDRESS` | The sample API's payment address | Yes |
| `MCP_MASTER_KEY` | 32 bytes hex (`openssl rand -hex 32`); encrypts orchestrator keys. Keep it apart from backups: losing it makes every account's orchestrator key unreadable | Yes |
| `RESEND_API_KEY` | Sends sign-in codes by email | Yes (production) |
| `BUDGET_FEE_RECIPIENT` | Address that receives relay fees. Use an address whose key is not on the server | Recommended |
| `TREASURY_ADDRESS` | Where the collectors sweep their USDC (defaults to `BUDGET_FEE_RECIPIENT`) | Optional |
| `BASE_BUILDER_CODE` | Base Builder Code (e.g. `bc_b7k3p9da`, from Base Dashboard) appended as an ERC-8021 suffix to every transaction the relay, facilitator and collectors send, so Base attributes the activity to you. Unset = no suffix; a malformed value stops the service at startup | Optional |
| `BASE_SEPOLIA_RPC_URL` / `BASE_MAINNET_RPC_URL` | RPC provider URLs, comma-separated; the public endpoint is always the last fallback | Recommended |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Sign in with Google | Optional |
| `MCP_ADMIN_ACCOUNTS` | Account ids or account emails that see the panel's Admin section and get operational emails; the country rule (`MCP_REGION_BLOCK`) doesn't apply to them | Optional |
| `MCP_INVITE_ONLY` | `1` = invite-only: a new account needs an admin's invite link (Admin page); admin emails open theirs without one | Optional |
| `BUDGET_MAX_GRANT_TOTAL` / `MCP_MAX_GRANT_TOTAL` | Beta grant cap in USDC (same value on both): the relay won't create a bigger grant, the MCP won't top up from one | Required with `MCP_INVITE_ONLY` on mainnet |
| `MCP_REGION_BLOCK` | `1` = Allotr is refused in the countries listed in `apps/mcp/src/regions.ts` (by IP address; the free DB-IP country file is downloaded next to the database and renewed monthly, its license asks for a link to db-ip.com). Needs `MCP_TRUST_PROXY` | Required on mainnet |
| `MCP_MAX_TASK_BUDGET` | The largest budget one task can have, in USDC (default 5) | Optional |
| `FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY` | Turns on the hosted facilitator's fee layer (API keys, fee ledger, collection) | Optional |
| `FACILITATOR_WEBHOOK_KEY` | 32 bytes hex; encrypts seller webhook secrets | Optional |
| `MCP_SUBSCRIPTION_COLLECTOR_PRIVATE_KEY` | Turns on the Pro subscription | Optional |
| `MCP_OFFSITE_PUBLIC_KEY` + `R2_ENDPOINT`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | Encrypted off-machine backups to S3-compatible storage (post-quantum hybrid X25519 + ML-KEM-768; `npm run -s backup:keygen` creates the key pair) | Optional |

Fee settings (`BUDGET_FEE_BPS`, `BUDGET_FEE_PRO_BPS`, `BUDGET_GRANT_FEE`, `BUDGET_REFUND_MIN_FEE`, `BUDGET_FEE=off`) have
defaults and are announced at the relay's `/info`.

Optional limits, with their defaults:

| Variable | What | Default |
|---|---|---|
| `BUDGET_CONTRACT_GRANTS_PER_HOUR` | Relay: grants per hour, all together, whose signer is a smart-contract wallet | 50 |
| `BUDGET_CONTRACT_REVOKES_PER_HOUR` | Relay: revocations per hour, all together, whose signer is a smart-contract wallet | 20 |
| `BUDGET_CONTRACT_SIGNER_PER_HOUR` | Relay: requests per hour from one smart-contract wallet signer | 3 |
| `BUDGET_CONTRACT_REVERT_BLOCK_HOURS` | Relay: hours a smart-contract wallet signer is refused after its transaction reverted | 6 |
| `BUDGET_FEE_FREE_PER_OWNER_PER_HOUR` | Relay: fee-free grants per hour from one owner | 2 |
| `BUDGET_USAGE_SCAN_SECONDS` | Relay: seconds between background scans of agents' outgoing USDC transfers (the usage fee). The fee is always scanned up to date right before it is quoted or charged, so this only keeps the scan close to the chain's head; each round is three RPC calls. Base makes 150 blocks in 300 s: above about 400 s a round needs more than one `eth_getLogs` range | 300 |
| `BUDGET_LOG_CHUNK` | Relay: blocks per `eth_getLogs` call of that scan; lower it if your RPC provider allows fewer | 200 |
| `FACILITATOR_LOG_CHUNK` | Facilitator: blocks per `eth_getLogs` call when a settlement is looked up by its nonce; lower it if your RPC provider allows fewer | 200 |
| `FACILITATOR_DISCOVERY` | Facilitator and MCP: the public service catalog (`GET /discovery/*`) built from settled payments; needs the fee ledger. `off` disables it | on |
| `MCP_ALLOTR_DISCOVERY_URL` | MCP: the facilitator catalog searched first by `list_services` and the panel's Services page (`off` = none) | your own facilitator when it runs next to the MCP service, otherwise Allotr's |
| `MCP_BAZAAR_URL` | MCP: the second catalog, Coinbase's public x402 Bazaar by default (`off` = none) | Coinbase CDP |
| `FACILITATOR_ETH_USD` | Facilitator: fallback ETH/USD price for fees when the Chainlink feed can't be read, e.g. `1700` | none |

In production mode (`NODE_ENV=production`) MCP refuses to start without an https `MCP_PUBLIC_URL`, `RESEND_API_KEY` and
`MCP_TRUST_PROXY`, or with the development header (`MCP_DEV_ACCOUNT_HEADER`) on.

Send a little ETH to the facilitator and relay addresses for gas (and to the collectors if you turn them on).

## Backups

Every 6 hours MCP takes a consistent copy with `VACUUM INTO` and gzips it into `/data/backups`
(`MCP_BACKUP_HOURS`, `MCP_BACKUP_KEEP`, `MCP_BACKUP_MAX_PCT`). These live on the same volume, so also use your host's
volume snapshots or the off-machine backup above. Restore: stop the service, `gunzip -k` the copy over the database
file, start again. `npm run backup:restore -- <file.enc> <out.db>` decrypts an off-machine copy.

## Operations

- `/health` reports gas balances, disk use, backups and sweeps; low gas doesn't fail the health check.
- Low gas is emailed to the `MCP_ADMIN_ACCOUNTS` admins (facilitator settlement wallet, fee collector, relay, subscription
  collector; checked every 5 minutes, repeated daily while low, once more when topped up). Thresholds: `FACILITATOR_MIN_GAS_ETH` (0.0025),
  `BUDGET_MIN_GAS_ETH` (0.001), `FACILITATOR_COLLECTOR_MIN_GAS_ETH`, `MCP_SUBSCRIPTION_MIN_GAS_ETH` (0.0005).
- While the facilitator's settlement wallet can't pay for about five settlements at the current gas price, `/verify` refuses with
  `invalid_exact_evm_facilitator_insufficient_balance`, so sellers don't do work that couldn't be settled. After you send ETH it accepts
  again within about 15 seconds.
- Settlement transactions that revert are kept with their gas cost (`settlement_reverts` in the settlements database) and
  logged; 20 of them within an hour also send the admins an email, at most one an hour.
- The same admins get an email when a service logs an event that needs a person (log lines starting with `!!!`: an
  operation whose outcome isn't known, a failed treasury sweep, a ledger write that failed) and when the off-machine backup is
  overdue. At most 6 such emails an hour; the facilitator and the relay list their recent events in their internal `/health`.
- Tiny payments through [Circle Gateway](https://developers.circle.com/gateway): payments below 0.01 USDC are booked by Circle and
  settled in batches, so none of them costs a transaction. Off by default, one switch per service: `FACILITATOR_GATEWAY=1` (settles
  them for sellers; the panel's button that brings a seller's balance from Circle to its wallet needs `BUDGET_INTERNAL_KEY`, the same
  value for the relay and the MCP service), `SERVER_GATEWAY=1` (the sample API accepts them; in your own server: `gateway: true` on the route), and for
  agents `MCP_GATEWAY=1` together with `BUDGET_GATEWAY=1` (each user then turns it on in the panel's settings; up to 1 USDC of the
  agent's balance waits at Circle). Turning `MCP_GATEWAY` off again brings users' money back by itself; the relay always serves
  those withdrawals.
- Selling without code (test networks only for now; a start on mainnet with it is refused): sellers put a price on an API they
  already have, without changing it. `SELL_PROXY=1` starts a fifth service, `apps/sell-proxy`, which takes the buyer's payment, calls the
  seller's API with the seller's own key and settles only if the answer is good. It needs the fee collector, `SELL_PUBLIC_BASE` (an https address on a
  domain of its own, for example `https://sell.example`; every seller lives at `<name>.sell.example`, so it needs a wildcard DNS record and a
  wildcard certificate) and `SELL_PRIVATE_KEY` (`npm run -s sell:keygen`; opens the sellers' stored keys, only this service sees it; back
  it up). Each listing waits for an admin's approval in the panel. Allotr's share is added to the settlement fee and collected with
  it: `SELL_FEE_BPS` (200 = 2%), and for sellers approved with the introductory rate `SELL_FEE_INTRO_BPS` (100) during
  `SELL_FEE_INTRO_DAYS` (90) from their first sale. The service holds at most `SELL_HOLD_MB` of answers that wait for
  their payment (32, or 8 on a machine with less than 1 GB of memory; also the number of paid calls at once) and says 429 before
  taking money above that. The sellers' domain must not be, or contain, one of your own hosts. On a stop
  the service finishes the calls it has taken money for, for at most `SELL_STOP_SECONDS` (the launcher gives it 50), before the
  others stop: allow the container 75 s (`docker stop -t 75`; `kill_timeout` in `fly.toml`).
- While the gas price is above `MCP_DEFER_GAS_GWEI` (default 0.1 gwei, `0` = off) background buffer top-ups and idle refunds
  wait for a cheaper moment: the relay pays their gas and its fee doesn't follow the gas price. A top-up a payment needs and a
  refund the user asks for always go ahead. `/health` → `gasPrice` (`checkedAt`: when the price was last read).
- A crashed service is restarted with an increasing delay; SIGTERM is forwarded and databases close cleanly.
- The machine must stay on: idle refunds, reconciliation, collection and backups run on timers.

## Trying the image locally

```bash
docker build -t allotr-app:local .
```

```bash
docker run --rm --env-file .env -e NODE_ENV=development -e MCP_PUBLIC_URL=http://localhost:8080 -p 8080:4041 -v "$PWD/data/docker-local:/data" allotr-app:local
```

`http://localhost:8080/health` is the health check, `http://localhost:8080/app/` your panel if you added one.
