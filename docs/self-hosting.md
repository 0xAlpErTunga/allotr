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
A service that still runs but leaves five health checks in a row unanswered is ended, started again and mailed to the admins; `STACK_WATCH_MS`
is the time between two checks (default 15000, `0` = off).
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
| `MCP_MASTER_KEY` | 32 bytes hex (`openssl rand -hex 32`); encrypts orchestrator keys. Keep it apart from backups: losing it makes every account's orchestrator key unreadable | Yes, without a signer |
| `MCP_MASTER_KEY_OLD` | Only while you change the key above: the one before (see "Changing the master key") | Optional |
| `MCP_HISTORY_KEY` | 32 bytes hex (`openssl rand -hex 32`); encrypts where the users buy in the database (see "The spending history"). Losing it makes everybody's history unreadable; money doesn't depend on it | Yes on mainnet |
| `MCP_HISTORY_KEY_OLD` | Only while you change the key above: the one before | Optional |
| `MCP_SIGNER_URL`, `MCP_SIGNER_KEY` | A separate signer keeps the say over the agents' keys (see "The signer"): its address, and the key it shares with this server | Recommended |
| `RESEND_API_KEY` | Sends sign-in codes by email | Yes (production) |
| `MCP_MAIL_CODES_PER_HOUR` | Most sign-in codes sent in an hour, all addresses together (default 300). Keep it below what your email service allows | No |
| `BUDGET_FEE_RECIPIENT` | Address that receives relay fees. Use an address whose key is not on the server | Recommended |
| `TREASURY_ADDRESS` | Where the collectors sweep their USDC (defaults to `BUDGET_FEE_RECIPIENT`) | Optional |
| `BASE_BUILDER_CODE` | Base Builder Code (e.g. `bc_b7k3p9da`, from Base Dashboard) appended as an ERC-8021 suffix to every transaction the relay, facilitator and collectors send, so Base attributes the activity to you. Unset = no suffix; a malformed value stops the service at startup | Optional |
| `BASE_SEPOLIA_RPC_URL` / `BASE_MAINNET_RPC_URL` | RPC provider URLs, comma-separated; the public endpoint is always the last fallback | Recommended |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Sign in with Google | Optional |
| `MCP_ADMIN_ACCOUNTS` | Account ids or account emails that see the panel's Admin section and get operational emails; the country rule (`MCP_REGION_BLOCK`) doesn't apply to them | Optional |
| `MCP_CSP_ENFORCE` | `1` = the panel's full content policy is binding. Without it browsers only report what it would stop (log lines "panel page, content policy: …") | Optional |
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
| `BUDGET_USAGE_SCAN_SECONDS` | Relay: seconds between background scans of agents' outgoing USDC transfers (the usage fee). The fee is always scanned up to date right before it is quoted or charged, so this only keeps the scan close to the chain's head; each round is one RPC call plus two for every `BUDGET_LOG_CHUNK` blocks. Base makes 1,500 blocks in 300 s | 300 |
| `BUDGET_LOG_CHUNK` | Relay: blocks per `eth_getLogs` call of that scan. 200 is what public endpoints allow; set it as high as your RPC provider takes (9500 at many): with 200 a round costs 17 calls instead of 3, and after a stop of more than half an hour the scan needs several rounds to catch up | 200 |
| `BUDGET_MAX_DAILY_LOSS_ETH` | Relay: gas that failed transactions, and revokes of grants made elsewhere, may cost in 24 hours. After that no new grant is relayed for wallets the relay doesn't know (two fifths each for ordinary and for smart-contract wallets) and no revoke of a grant it didn't make (the last fifth); owners of the grants it made can always stop them. 0 = no limit | 0.001 |
| `BUDGET_STOP_RESERVE_ETH` | Relay: below this balance the relay wallet sends only revokes and refunds, no grants and no top-ups | 0.0003 |
| `GUARD_RESCUE` | MCP: `1` = when a stolen agent key is proven, revoke every grant of our agents and send the USDC in their wallets back to its owners, besides stopping everything. Without it an admin does that by hand (`npm run -s grants:revoke-all -- --send`) | off |
| `FACILITATOR_LOG_CHUNK` | Facilitator: blocks per `eth_getLogs` call when a settlement is looked up by its nonce; lower it if your RPC provider allows fewer | 200 |
| `FACILITATOR_TILLS` | Facilitator: settle from this many small sender wallets at the same time. On Base Sepolia they send with conditions the chain checks before it includes a transaction, so a payment that would fail isn't included and costs no gas. Base doesn't include such transactions yet: there they send the ordinary way, and a payer gets more places the more of its payments went through. The wallets are derived from `FACILITATOR_PRIVATE_KEY` and topped up from its wallet (which keeps `FACILITATOR_MIN_GAS_ETH`). When all of them together have gas for fewer than 5,000 payments left, one caller gets at most a twentieth of it an hour (sending without conditions) | 0 (off) |
| `FACILITATOR_MAX_DAILY_LOSS_ETH` | Facilitator, with `FACILITATOR_TILLS`: gas that failed settlements may cost per UTC day; after that, payments without a free sender wallet wait; without conditions it is shared out: each caller has its own part, which grows with its payments that go through and refills by itself over the day, and only a caller whose part is used up has payers without an earlier payment wait. Part of it is kept for payers whose money didn't only just arrive (needs an endpoint that knows balances an hour back, otherwise this rule is off) | 0.002 |
| `FACILITATOR_TILLS_PLAIN` | Facilitator, with `FACILITATOR_TILLS`: `1` = send without conditions on every network | off |
| `GUARD_WS_URL` | MCP: a `wss://` address of your RPC provider, which then announces money leaving the agents' wallets at once (`eth_subscribe`, logs) instead of it being searched for every two minutes only. Not needed with Alchemy: its address follows from the RPC URL. `off` turns it off | from the RPC URL |
| `GUARD_LIMITS_FILE` | MCP: a JSON file with your own limits for the security engine and the look at outside sellers, e.g. `{ "signups": { "anHour": 20 } }`; the names are in `apps/mcp/src/guard-limits.ts` | built-in ones; not what allotr.xyz uses |
| `FACILITATOR_SETTLE_GUARD` | Facilitator, with `FACILITATOR_TILLS` and without conditions: a `SettleGuard` (`contracts/src/SettleGuard.sol`) for the token, `auto` or an address. `auto`: it always stands at the same address, and the settlement wallet puts it there (about 0.000002 ETH, once) if nobody has. Payments of payers without an earlier one, and all of a caller whose payments failed lately, go through it: about 7,000 gas more when they pay, much less when they no longer can | off |
| `FACILITATOR_GAS_REFILL` | Facilitator, Base only, with the fee collector: `1` swaps collected USDC for ETH (Uniswap v3) when the settlement wallet falls below `FACILITATOR_GAS_REFILL_BELOW_ETH` (twice `FACILITATOR_MIN_GAS_ETH`), up to `FACILITATOR_GAS_REFILL_TO_ETH` (four times), at most `FACILITATOR_GAS_REFILL_MAX_USDC_A_DAY` (20) in 24 hours and never for more than 1% less than Chainlink's price | off |
| `FACILITATOR_SEND_RPC_URL` | Facilitator, with `FACILITATOR_TILLS` and without conditions: endpoint that transactions are sent to first, e.g. the sequencer's own; the ordinary endpoints follow if it doesn't take them | the ordinary endpoints |
| `FACILITATOR_CONDITIONAL_RPC_URL` | Facilitator, with `FACILITATOR_TILLS`: endpoint that offers `base_sendRawTransactionValidity` (setting it turns conditions on) | Base Sepolia's sequencer; none on Base |
| `FACILITATOR_DISCOVERY` | Facilitator and MCP: the public service catalog (`GET /discovery/*`) built from settled payments; needs the fee ledger. `off` disables it | on |
| `MCP_ALLOTR_DISCOVERY_URL` | MCP: the facilitator catalog searched first by `list_services` and the panel's Services page (`off` = none) | your own facilitator when it runs next to the MCP service, otherwise Allotr's |
| `MCP_BAZAAR_URL` | MCP: the second catalog, Coinbase's public x402 Bazaar by default (`off` = none) | Coinbase CDP |
| `MCP_SEARCH` | MCP, hosted only: `1` = `list_services` searches a copy of both catalogs made here (how it ranks: `apps/mcp/src/search/rank.ts`). It is read anew once a day (about 200 MB of traffic), runs in a process of its own, and takes about 80 MB of disk next to the database (150 MB while it is being replaced; nothing is written when less than 200 MB would stay free) and about 200 MB of memory, up to 370 MB while it is being read. Without it, and while there is no copy yet, the Bazaar's own search answers; how much a record takes is in `apps/mcp/src/search/limits.ts` (examples, not what allotr.xyz uses) | off |
| `MCP_SEARCH_LOG_CHUNK` | MCP, with `MCP_SEARCH`: blocks per log search, to see who really bought from the listed sellers in the last 30 days (about 1,000 requests at first, then about 30 a day). It needs an endpoint that allows several thousand blocks; without it nobody has a record and the fit alone decides | none |
| `FACILITATOR_ETH_USD` | Facilitator: fallback ETH/USD price for fees when the Chainlink feed can't be read, e.g. `1700` | none |

In production mode (`NODE_ENV=production`) MCP refuses to start without an https `MCP_PUBLIC_URL`, `RESEND_API_KEY` and
`MCP_TRUST_PROXY`, or with the development header (`MCP_DEV_ACCOUNT_HEADER`) on.

Send a little ETH to the facilitator and relay addresses for gas (and to the collectors if you turn them on).

## Long answers and files

An agent sees the first 20,000 characters of an answer. When the rest of a paid one is longer, or it is a file, MCP keeps it for up to 24
hours in `answers/` next to its database (`/data/answers`): the agent reads on with `read_answer` without paying again, and a link downloads
the whole of it. Kept answers are encrypted with a key that is only in the agent's result and in the link, so neither you nor a copy of the
volume can open them; the backups below don't hold them. They take at most 50 MB per account and 15% of the volume (at most 1 GB; the oldest
of the account that keeps the most go first), and nothing is kept when less than a quarter of the volume (at most 1 GB) would stay free. A
paid answer can be up to 10 MB.

The links are `https://files.<your sellers' domain>/…` when selling without code is on (its wildcard DNS record and certificate cover the
name), otherwise `https://<MCP_PUBLIC_URL>/files/…`. What is behind them comes from sellers, so a name apart from the panel's is better:
set `MCP_FILES_URL` (e.g. `https://files.example.com`) to use another one that points to this machine.

## Backups

Every 6 hours MCP takes a consistent copy with `VACUUM INTO` and gzips it into `/data/backups`
(`MCP_BACKUP_HOURS`, `MCP_BACKUP_KEEP`, `MCP_BACKUP_MAX_PCT`). These live on the same volume, so also use your host's
volume snapshots or the off-machine backup above (one a day; `MCP_OFFSITE_HOURS=6` sends every copy).

What changes about accounts between two copies is saved within seconds as one small file: `/data/backups/accounts-latest.json.gz`, and
`accounts-<time>.json.gz.enc` off the machine. It holds the agent keys of new accounts (encrypted like in the
database), which nothing else could bring back, and which accounts were deleted, wallets unlinked and seller keys revoked. Each file
replaces the ones before it. The settlement (`settlements.db`), relay (`budget.db`) and sell proxy (`sell.db`) databases are only in the
volume snapshots.

Restore:

1. Make the database from the copy and the **newest** accounts file:
   `npm run backup:restore -- <mcp-….db.gz.enc> restore.db --accounts <accounts-….json.gz.enc>` where the private backup key is, or on the
   server from `/data/backups` (the same command with the `.gz` files, no key needed). It checks the file and ends every sign-in, AI tool
   connection and open approval.
2. Put it on the server as `/data/restore.db`, owned by the user the services run as (`node` in the image).
3. Restart. Before any service starts, the file is swapped in; the old database is kept beside it as `mcp.db.replaced-<time>`. A damaged
   file is refused and the old database stays. Don't copy over `mcp.db` yourself: its old `-wal` file would be mixed into the new one.
4. Afterwards look for what happened since the copy and isn't in the accounts file: sellers you had stopped or flagged, sellers' price and
   API changes, webhooks. Users' budgets are on the blockchain and are read again.

## Changing the master key

Try it on a copy first: `npm run -s keys:renew -- <copy of mcp.db>` with both keys in the environment says how many keys it could encrypt
again. Then set the new value as `MCP_MASTER_KEY` and the one before as `MCP_MASTER_KEY_OLD`, both in one step, and restart: the agents' keys
are encrypted with the new one at the start and the log says so. Then remove `MCP_MASTER_KEY_OLD`. Keep the old value apart: backups
made before the change need it.

This doesn't help an account whose key was already read by somebody who had the database and the old master key: only revoking its grants does. `npm run -s grants:revoke-all` on the server counts the open grants of all agents; with
`-- --send` it revokes them (the contract lets a grant's agent do that), for good: every user has to give a new one afterwards.
Before they do, `npm run -s agents:renew -- --yes` gives every account a new agent: a new grant to the old one would be open to the same person.
It asks the chain first and changes nothing while one of the old agents still has an open grant of its user's or money in its wallet, because nothing looks after those
any more afterwards: run `grants:revoke-all` first and let the service finish sending the money home. Grants that strangers gave an agent, and specks they sent it (up to 0.1 USDC), are listed but don't keep it from going on. What has to be left behind all the same: `--leave-grants`, `--leave-money`, or
`--leave-money=<wallet>,<wallet>` for single ones.
`npm run -s access:end-all -- --yes` ends every sign-in, AI tool connection and open approval. Restart the service after these two; do it
before you let requests in again.

## The signer

By default the agents' keys are in the server's database, encrypted with `MCP_MASTER_KEY`. With the signer (`apps/signer`, a Cloudflare Worker)
the server can't open them at all: it keeps sealed keys, the signer has the only key that opens them, and each signature is asked for. The
signer knows eight messages (payment, refund, fee, top-up, revoke, deposit to and withdrawal from Circle Gateway, and one that makes a wallet an ordinary
one again after somebody has signed it over to a contract) and signs nothing else.

What it protects against: a copy of the database alone is no longer enough to use the agents' wallets. Somebody who has the server's secrets too, or the
running server, can still ask for signatures, but only up to the limits. The signer locks when it's asked for something the server never asks for, and when
the server sees a signature it didn't ask for (it compares the two lists once a minute). It also looks at the chain with its own eyes, see below.
What it doesn't: somebody with both accounts (the server's and Cloudflare's) has everything, and somebody who can change the Worker sees keys pass.
Use different passwords and a second factor for the two.

| Limit (µUSDC, all accounts together) | |
|---|---|
| `newHour`, `newDay` | to addresses that only few agents have paid (seen on the chain; agents that aren't new themselves), or only since a few days |
| `allHour`, `allDay` | everything |
| `agentShare` | one agent's part of each, in percent |
| `freshShare` | the part of the first for all agents seen for less than a day, in percent |

The numbers are in `apps/signer/src/limits.ts`. In the public code they are examples: choose your own before the deploy and keep them to yourself, because
whoever knows them knows how much can be taken. The end of each limit is kept for agents that pay little, so a few accounts paying themselves can't stop
everybody. Payments that are never cashed give their room back to the others, not to the agent that asked. Fees to your own addresses count apart. At a limit
payments are refused until time has passed; nothing locks. You get an email at half of one and another when it's reached, with the agents that asked for the
most. That is also what remains: many accounts that really pay each other can still fill a limit. Close them, or raise it. Refunds to the wallet a grant came from
don't count, up to what came out of its grants (read from the chain). More than that, such as USDC somebody sent to the agent directly, counts as a payment:
for a large one raise the limits for a moment.

**Locked** means no payments, top-ups and deposits; revokes, refunds and withdrawals from Circle go on. It locks when the server says so, when it's asked
for something odd, when it signed something the server didn't ask for, and when you say so. Only a wallet in `OWNERS` opens it or changes the limits, on the
page the Worker itself serves (`https://<your worker>/`), so not even the server's owner of the moment can.

**Its own eye.** Every minute or two (less often with thousands of agents) the signer reads what left the agents' wallets and compares it with its own list, without
the server: payments, the fees of top-ups, grants that were passed on, and whether a wallet was signed over to a contract. Something only a stolen key can
have done locks it for a theft. The server hears of that within a minute, stops everything too and, with `GUARD_RESCUE=1`, ends the grants and sends the money home.
It emails you, and rings a phone, when the chain can't be seen for a while, when the server hasn't asked it anything for some minutes (`WATCH` in `apps/signer/src/limits.ts`), and when the server runs
another version than before. None of that locks anything. In the first 70 minutes after the first start it only tells.

**Ending all grants without the server.** For every grant it signs a top-up of, the signer keeps a signature that ends it. If the server is gone or in other
hands, press "Bütün izinleri iptal et" on the signer's page and send the transactions from your wallet (a little ETH, about 0.000001 per grant).
The server hands in the grants from before once a day.

Opening it again after a theft: replace the agents' keys first (`agents:renew`, above), then choose that the keys were replaced. The signer then gives up
every agent it knows: what the thief still does with the old keys is told and locks nothing. If you took the keys back to the server on purpose (`signer:keys -- back`),
press the button for that, or the server's own signatures would look like a theft; during a theft it isn't accepted.

| Setting of the Worker | |
|---|---|
| `LOG_CHUNK` | How many blocks your `RPC_URL` takes in one `eth_getLogs`. `wrangler.jsonc` sets 9500; write less there if your node takes less (200 without the setting). Base makes five blocks a second, so the more the better |
| `PHONE_NTFY` | A topic of ntfy.sh, or `https://your.server/topic`: rings for what is urgent. Long and random: whoever knows it can read it |
| `PHONE_PUSHOVER` | `application token:user key`, the same over Pushover. Better both than one. Set the two on the server as well: its engine rings by itself |
| `OWN_FEE_ADDRESSES` | After a change leave the address before it in the list for an hour: its last fees may still be on their way |
| `RESTORED` | After the Durable Object was put back to an earlier time: when you did that (unix seconds). What was signed since isn't in its book and is only told for a while |

A cron trigger every ten minutes (in `wrangler.jsonc`) sees to it that the eye's alarm is still set.

Setting it up (Cloudflare Workers Paid; the free plan's daily request limit could stop your payments):

1. In `apps/signer/wrangler.jsonc` set `OWNERS` (your wallet, not one whose key is on the server), `OWN_FEE_ADDRESSES` (the same address as
   `BUDGET_FEE_RECIPIENT`) and, for emails, `ALERT_FROM` and `ALERT_TO`. Keep `OWNERS` in the file, or give it with `--var OWNERS:0x…` at **every** deploy: one without it
   leaves nobody who could open the lock or end the grants.
2. Two random values of 32 bytes hex: `SEAL_KEY` and `SERVER_KEY`. **Keep `SEAL_KEY` with your passwords: without it every agent's wallet is lost.**
   Never put it on the server.
3. In `apps/signer`: `npx wrangler@4.177.0 deploy --env mainnet`, then `npx wrangler@4.177.0 secret put <NAME> --env mainnet` for `SEAL_KEY`, `SERVER_KEY`, `RPC_URL` and
   `ALERT_KEY` (a Resend key that may only send), and a `PHONE_` one. Open the page and check that your wallet gets in.
   Give it an address of your own (`--domain signer.example.com` in the deploy command): some wallets, MetaMask among them, warn about `workers.dev` addresses.
4. On the server set `MCP_SIGNER_URL` and `MCP_SIGNER_KEY` (the `SERVER_KEY`) and leave `MCP_MASTER_KEY`. At the next start the keys move over and the log
   says how many. The agents and their addresses stay the same. If the signer can't be reached nothing moves and the next start tries again.
5. When payments and a refund have worked: `npm run -s signer:keys` on the server says whether the signer opens every key. Check the `SEAL_KEY` you saved as well:
   `signer:keys -- sample` prints one agent's address and sealed key to try it on. Then `npm run -s signer:keys -- finish` deletes the old copies. Then take `MCP_MASTER_KEY` off the
   server. **Until then the old way in is still there.** Keep the value for as long as you have backups from before.

Way back: before step 5 `npm run -s signer:keys -- back`, then take the two settings off and restart. Accounts opened since have no old copy; for those, and after step 5,
`SIGNER_SEAL_KEY` (the `SEAL_KEY`) has to be in that command's environment.

**Updating.** If you keep a `wrangler.jsonc` of your own, take over what is new in ours first: `LOG_CHUNK`, the cron trigger under `triggers`, `limits.cpu_ms`; check that `OWNERS` is still
set, and add a `PHONE_` secret. First the signer, then the server, a few minutes apart: in between, a signer that sees a theft locks, but a server from before doesn't start the rescue for it. The book is brought
up to date by itself, and older code can read it. After going back to an older signer and forward again it only tells for 70 minutes. Don't go back to one from before its eye once agents
were given up after a theft: it doesn't know that, and would sign payments for them again.

If the signer doesn't answer, payments, refunds and new accounts wait (the log and an email say so after three minutes). Your users can still end their grants from their own wallet.
If the Cloudflare account is lost, deploy the Worker to another one with the same `SEAL_KEY` and a new `SERVER_KEY`.
To change `SERVER_KEY`, set it on both sides, one right after the other. If the server leaked, that is all the agents' keys need.

## The spending history

The server does the buying and counts the limits, so it has to keep what was bought. With `MCP_HISTORY_KEY` the words in it are encrypted in the
database: the address that was called, the sub-agent's name, the payment address, the transaction, and everything else that repeats them
(approvals, open checks, task titles, blocklists, reports). Amounts, times and task numbers stay readable: limits and charts are added up from them.

What it protects: a copy of the database, of a local backup or of a snapshot of the volume, in the hands of somebody who doesn't have the key. What it doesn't:
somebody who has taken over the running server has the key too. And payments are on a public chain: with an agent's wallet address, which is in
the database, anybody can look up there which addresses it paid; amounts and times help to find the rest.

- The first start with the key encrypts everything that is there (about a minute per million payments on a fast machine, several on a small one) and then writes the file anew, so
  that nothing readable from before stays in it. For a moment that needs 2.5 times the database's size free on the disk; with less it is left for the next start, and the log
  and an email say so. Local backups from before go as soon as four newer ones are there; snapshots of the volume go when your host deletes them.
  Databases put aside by a restore (`mcp.db.replaced-…`) stay until you delete them.
- A payment takes about twice the room it did before (600 instead of 330 bytes).
- **Keep the key with your passwords.** Without it the server doesn't start on that database.
- Changing it: set the new one as `MCP_HISTORY_KEY` and the one before as `MCP_HISTORY_KEY_OLD`, and restart. The log says how many lines were encrypted again; then
  take `MCP_HISTORY_KEY_OLD` away. Keep the old key as long as you have backups from before.
- Going back to a version from before the encryption: start this one once with `MCP_HISTORY=open`. Everything is decrypted, the log says so, and the older version can read it.
  `npm run -s history -- state` on the server says how many lines are encrypted and how many readable; before the older version goes out, the first number has to be 0.

The Admin page shows nobody's history. It does show the payments buyers reported, who bought from a seller you are looking into, and whose payments are behind a warning about a
seller. With a signer the last two are written into its list, as well as it can be reached; the page doesn't wait for it. To look at one customer's payments, for support, security or because the law asks, there is one command, on the server:

`npm run -s history -- <account id, email or wallet> --who "<your name>" --why "<reason>"`

It needs the signer and its current version. Who looked, when, at whose history and why is written down there first, where nobody on the server can change or delete it; only then are
the payments shown. The signer's owner gets an email about each one, if its `ALERT_` settings are there. `npm run -s history -- record` prints the list; the last ones are on the signer's page too. The name is the one that
was typed: give every person who may look their own access to the server. Somebody with the server's key can still read the database without the command. The record shows honest
looks; it doesn't stop a dishonest one.

## Operations

- `/health` says from outside only that the service runs, whether the disk is filling up and when the last off-machine backup was. Asked on
  the machine itself (`node -e "fetch('http://127.0.0.1:4041/health').then(r => r.text()).then(console.log)"`; ports 4020 and 4030 for the
  facilitator and the relay) the services report gas balances, disk use, backups and sweeps. Low gas doesn't fail the health check.
- Low gas is emailed to the `MCP_ADMIN_ACCOUNTS` admins (facilitator settlement wallet, fee collector, relay, subscription
  collector; checked every 5 minutes, repeated daily while low, once more when topped up). Thresholds: `FACILITATOR_MIN_GAS_ETH` (0.0025),
  `BUDGET_MIN_GAS_ETH` (0.001), `FACILITATOR_COLLECTOR_MIN_GAS_ETH`, `MCP_SUBSCRIPTION_MIN_GAS_ETH` (0.0005).
- While the facilitator's settlement wallet can't pay for about five settlements at the current gas price, `/verify` refuses with
  `invalid_exact_evm_facilitator_insufficient_balance`, so sellers don't do work that couldn't be settled. After you send ETH it accepts
  again within about 15 seconds.
- Settlement transactions that revert are kept with their gas cost (`settlement_reverts` in the settlements database) and
  logged; 20 of them within an hour also send the admins an email, at most one an hour.
- With `FACILITATOR_TILLS`, `/health` of the facilitator shows how many sender wallets are in service (up to a minute old). `npm run facilitator:tills -- <count>` lists
  them; add `--empty` (with the facilitator stopped) to send their ETH back before you change the settlement key.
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
- Selling without code (off by default): sellers put a price on an API they
  already have, without changing it. `SELL_PROXY=1` starts a fifth service, `apps/sell-proxy`, which takes the buyer's payment, calls the
  seller's API with the seller's own key and settles only if the answer is good. It needs the fee collector, `SELL_PUBLIC_BASE` (an https address on a
  domain of its own, for example `https://sell.example`; every seller lives at `<name>.sell.example`, so it needs a wildcard DNS record and a
  wildcard certificate) and `SELL_PRIVATE_KEY` (`npm run -s sell:keygen`; opens the sellers' stored keys, only this service sees it; back
  it up). Each listing waits for an admin's approval in the panel. Allotr's share is added to the settlement fee and collected with
  it: `SELL_FEE_BPS` (200 = 2%), and for sellers approved with the introductory rate `SELL_FEE_INTRO_BPS` (100) during
  `SELL_FEE_INTRO_DAYS` (90) from their first sale. `SELL_GATEWAY=1` (with `FACILITATOR_GATEWAY=1`) lowers the smallest price from 0.01 to 0.002 USDC and
  offers Circle Gateway below 0.01; such a sale owes only the share, no settlement fee. `GATEWAY_FREE=1` (facilitator and MCP) takes nothing from payments through Circle Gateway. The service holds at most `SELL_HOLD_MB` of answers that wait for
  their payment (32, or 8 on a machine with less than 1 GB of memory) and says 429 before
  taking money above that. Sold answers are looked through for words that point to something that can't be sold; a hit stops nothing,
  the admins get an email (at most one a day per seller) and can try the endpoint on the Admin page. Only the endpoint, the word and the time are
  kept. Allotr's own list of words is deliberately not published, so that sellers with bad intentions can't read it and get around the check. Give
  yours with `SELL_WORDS_FILE` (a JSON file, `{ "urgent": [...], "other": [...] }`, see `apps/sell-proxy/src/scan.ts`); without it only the
  words of the listing rule (`packages/shared/src/listing.ts`) are looked for. Every seller's page names `SELL_REPORT_TO` (default `hello@allotr.xyz`; set your own) for reports. Emails about answers that mention something forbidden go to the admins, or to `MCP_ALERT_TO` when it is set. So do urgent ones (a service or the blockchain node doesn't answer, payments fail, a wallet is low, signs of an attack), which come from `MAIL_URGENT_FROM` when that is set, so that a phone can give them their own sound. The sellers' domain must not be, or contain, one of your own hosts. On a stop
  the service finishes the calls it has taken money for, for at most `SELL_STOP_SECONDS` (the launcher gives it 50), before the
  others stop: allow the container 75 s (`docker stop -t 75`; `kill_timeout` in `fly.toml`).
- While the gas price is above `MCP_DEFER_GAS_GWEI` (default 0.1 gwei, `0` = off) background buffer top-ups and idle refunds
  wait for a cheaper moment: the relay pays their gas. A top-up a payment needs always goes ahead. `/health` → `gasPrice`
  (`checkedAt`: when the price was last read).
- A refund pays at least `BUDGET_REFUND_MIN_FEE` in fees (default 0.005 USDC, the usage fees since the last refund count toward it), or the
  gas of the top-ups and the refund if that costs more right now (ETH's price comes from Chainlink, or `FACILITATOR_ETH_USD`). `0` turns
  both off. Past 0.01 USDC besides the usage fee an agent can't ask for it and the idle refund waits: the panel shows the figure and the
  user decides.
- A `shared-cpu-*` machine may use 1/16 of each core for good; what it leaves unused is saved up, at most 500 seconds per core, and busy
  moments are paid from that. With `MCP_MACHINE_SIZE` set to the machine's size, an urgent email goes out when what is saved up falls to half,
  and another when it is used up; both repeat daily until it is back above 60%. After a deploy the machine starts with a tenth and, idle, is
  back at half after about an hour: that alone sends no email. Fly shows its own figure in Grafana under "CPU Quota Balance and Throttling".
- A bigger machine: in the fly file set `size` and `memory` under `[[vm]]` (for example `performance-1x` and `2gb`: a whole core, nothing to save
  up) and `MCP_MACHINE_SIZE` to the same size, then deploy. The service is away while the machine is replaced. `fly scale vm` alone is undone by the next deploy.
- A crashed service is restarted with an increasing delay; SIGTERM is forwarded and databases close cleanly.
- The machine must stay on: idle refunds, reconciliation, collection and backups run on timers.

## The stop switch

The MCP service compares what left the agents' wallets on-chain with what it signed: at once where a node announces it
(`GUARD_WS_URL`), and by a search every two minutes that also finds what wasn't announced. Money that left without a signature of
ours proves that a key is in other hands, and so does a wallet that was signed over to a contract or whose key sent a transaction, or the signer saying so: then new money, purchases, payments, sales and new accounts stop for everybody, and with
`GUARD_RESCUE=1` the grants are revoked and the money goes back. Anything less certain only sends the admins an email, also where the stolen
money goes on to, and that an account spends far more in an hour than it ever did (its owner gets one too, once a day). Nothing opens by
itself. Revoking a grant, taking money back and the panel always work.

An admin stops and opens parts on the panel's Admin page. From a shell on the server, also while the panel is down:

```bash
npm run -s guard                     # what is stopped, since when and why
npm run -s guard -- stop all "why"   # or some of: funding purchases payments selling accounts
npm run -s guard -- open all
```

The state is in `guard.json` next to the databases. An older version of the services doesn't read it: going back to one opens everything.

## Trying the image locally

```bash
docker build -t allotr-app:local .
```

```bash
docker run --rm --env-file .env -e NODE_ENV=development -e MCP_PUBLIC_URL=http://localhost:8080 -p 8080:4041 -v "$PWD/data/docker-local:/data" allotr-app:local
```

`http://localhost:8080/health` is the health check, `http://localhost:8080/app/` your panel if you added one.
