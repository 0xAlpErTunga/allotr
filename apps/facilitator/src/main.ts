// Starts the facilitator service: real chain connection + SQLite + HTTP.
//   npm run facilitator        (default port 4020)
//
// Hosted mode (keyed /settle + fee ledger): enabled when FACILITATOR_BILLING_DB_PATH is set.
//   FACILITATOR_BILLING_DB_PATH  ledger file (in production the same file as the hosted account database)
//   FACILITATOR_ETH_USD          fallback ETH/USD price (if Chainlink can't be read), e.g. 1700
//   FACILITATOR_CHAINLINK=off    disable Chainlink (fallback price only)
//   BASE_MAINNET_RPC_URL         mainnet RPC(s) for the Chainlink read, comma-separated (the public RPC is always the last fallback)
//   FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY  fee collector: when set, the credit check (fee grant + debt cap) and
//                                          batch collection are enabled; otherwise fees are only written to the ledger
//   FACILITATOR_MIN_GAS_ETH                settlement wallet gas warning threshold (default 0.0025; also without the fee layer)
//   FACILITATOR_COLLECTOR_MIN_GAS_ETH      collector gas warning threshold (default 0.0005)
//   FACILITATOR_MIN_COLLECT                floor of the collection threshold, USDC (default 0.10; lowered for live tests —
//                                          the debt cap shrinks with it)
//   FACILITATOR_COLLECT_GAS_MULTIPLE       threshold = max(floor, this × collection gas cost) (default 50; for live tests)
//   FACILITATOR_COLLECT_MAX_AGE            collect without waiting for the threshold if the oldest unpaid fee is this many seconds old (default 86400)
//   FACILITATOR_INTERNAL_KEY               internal key for our own service (sample API) (the launcher generates one at every start; no fee)
//   FACILITATOR_INTERNAL_PAY_TO            addresses the internal key may settle to (comma-separated; the sample API's seller address)
//   FACILITATOR_WEBHOOK_KEY                key that encrypts webhook secrets (32-byte hex; same as the MCP panel's). When set,
//                                          webhook events are sent to sellers (F5); otherwise disabled
//   FACILITATOR_GATEWAY=1                  also accept Circle Gateway payments (gas-free tiny payments; fee: 1% of the amount, at
//                                          most 0.001 USDC). Off by default; also works without the fee layer
//   SELL_FEE_BPS / SELL_FEE_INTRO_BPS / SELL_FEE_INTRO_DAYS  our share of sales made without code (sell proxy), on top of the
//                                          settlement fee: 200 (2%), 100 for the first 90 days of a seller approved with it
//   FACILITATOR_TRUST_CLIENT_IP=1          client IP from the x-allotr-client-ip header added by the proxy (MCP service);
//                                          enable ONLY while the facilitator listens on 127.0.0.1 (otherwise the header can be forged)
// In production (NODE_ENV=production) with the fee layer enabled the collector key is required: without a credit check, every
// account opened for free could get a key and burn our gas with settlements.
// Creating a key (development): npm run facilitator:key -- <account> <payTo…>

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { parseEther, type Hex } from "viem";
import { createWalletClient, getAddress, type Chain, type PublicClient, type Transport } from "viem";
import { builderCodeFromEnv, chain, createAlertLog, createGasMonitor, createSanctionsCheck, tapConsoleAlerts, createSweeper, network, NETWORK, sweepPolicyFromEnv, treasuryFromEnv, viemSweepChain, type Sweeper, rpcTransport, serviceAccount, USDC } from "@allotrxyz/shared";
import { SPEND_CONTROLLER_CONFIGURED } from "@allotrxyz/spend-controller";
import { createNodeFacilitator } from "@allotrxyz/facilitator/node";
import { createApp } from "./app.ts";
import { createSettlementGas } from "./gas-gate.ts";
import {
  BillingStore, chainlinkReader, checkFeeGrantsLow, createBilling, createCollector, createCredit, createWebhooks, creditPolicyFromEnv,
  DEFAULT_FEE_POLICY, DEFAULT_GATEWAY_FEE, ethUsdSource, parseUsd, sellFeeFromEnv, webhookCipher, type Billing, type Collector, type Credit, type Webhooks,
} from "./billing/index.ts";
import { baseMainnetClient, gasReceiptReader, spendFeeChain } from "./billing/viem.ts";
import { createDiscovery, DiscoveryStore, type Discovery } from "./discovery/index.ts";

// "!!!" log lines (events that need a person) are kept and shown in the internal /health; MCP emails them to the admins.
const alerts = createAlertLog();
tapConsoleAlerts(alerts);

const pk = process.env.FACILITATOR_PRIVATE_KEY as Hex | undefined;
if (!pk) {
  console.error("FACILITATOR_PRIVATE_KEY is missing. Run `npm run wallets` first.");
  process.exit(1);
}

const dbPath = process.env.FACILITATOR_DB_PATH ?? fileURLToPath(new URL("../data/settlements.db", import.meta.url));
const gateway = process.env.FACILITATOR_GATEWAY === "1";
const { facilitator, account, publicClient, store: settlements, reverts } = createNodeFacilitator({
  privateKey: pk, dbPath, dataSuffix: builderCodeFromEnv(), gateway,
  gas: { canPay: () => settlementGas.gate.canPay(), recheck: () => settlementGas.gate.recheck() },
});

const port = Number(process.env.FACILITATOR_PORT ?? 4020);
// The client-IP header is trusted only from our own proxy on the same machine: on a public interface anyone could set it and
// pick a fresh rate-limit bucket for every request.
const facilitatorHost = process.env.FACILITATOR_HOST ?? "127.0.0.1";
if (process.env.FACILITATOR_TRUST_CLIENT_IP === "1" && !["127.0.0.1", "::1", "localhost"].includes(facilitatorHost))
  throw new Error("FACILITATOR_TRUST_CLIENT_IP=1 needs FACILITATOR_HOST on loopback (127.0.0.1): the header would be spoofable");
// Gas monitoring: a settlement is ~86k gas. The warning must come while there's still time to send ETH: 0.0025 ETH is several
// thousand settlements at Base's usual price, a few hundred on an expensive day.
const settlementGas = createSettlementGas({
  address: account.address,
  read: () => publicClient.getBalance({ address: account.address }),
  price: () => publicClient.getGasPrice(),
  min: parseEther(process.env.FACILITATOR_MIN_GAS_ETH ?? "0.0025"),
  label: "facilitator",
});
const gas = settlementGas.monitor;
const first = await gas.start();
const eth = first.balance ?? "?";

// ── Fee layer (optional) ──────────────────────────────────────────────────
const billingPath = process.env.FACILITATOR_BILLING_DB_PATH;
let billing: Billing | undefined;
let collectorAddress: string | undefined;
let collectorGas: (() => object) | undefined;
let sweeper: Sweeper | undefined;
let billingStore: BillingStore | undefined;
let discovery: Discovery | undefined;
let discoveryStore: DiscoveryStore | undefined;
if (billingPath) {
  if (billingPath !== ":memory:") mkdirSync(dirname(billingPath), { recursive: true });
  const fixed = process.env.FACILITATOR_ETH_USD ? parseUsd(process.env.FACILITATOR_ETH_USD) : undefined;
  let warned = false;
  const store = new BillingStore(billingPath, { network });
  billingStore = store;

  // Webhooks (optional): the outbox is in the same ledger, delivery runs in this process.
  const webhookKey = process.env.FACILITATOR_WEBHOOK_KEY;
  const webhooks: Webhooks | undefined = webhookKey ? createWebhooks({ store, cipher: webhookCipher(webhookKey), network: NETWORK }) : undefined;
  if (webhooks) {
    setInterval(() => void webhooks.deliver().catch((e) => console.error("[facilitator/webhook]", e)), 5_000).unref();
  }

  // Fee collector (optional): credit check + batch collection. A separate service wallet with a nonce manager.
  let credit: Credit | undefined;
  let collector: Collector | undefined;
  const collectorKey = process.env.FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY as Hex | undefined;
  if (process.env.NODE_ENV === "production" && !collectorKey) {
    console.error("In production the fee layer can't be enabled without FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY (open to gas spam without a credit check).");
    process.exit(1);
  }
  if (collectorKey && !SPEND_CONTROLLER_CONFIGURED) {
    // Fee grants are SpendController grants: without the contract nothing can be collected and the credit check can't pass.
    console.error(`No SpendController on ${network.name}: set SPEND_CONTROLLER_ADDRESS or add the deployment to the network registry.`);
    process.exit(1);
  }
  if (collectorKey) {
    const anyChain: Chain = chain;
    const wallet = createWalletClient({ account: serviceAccount(collectorKey), chain: anyChain, transport: rpcTransport(), dataSuffix: builderCodeFromEnv() });
    const feeChain = spendFeeChain({ publicClient, wallet, usdc: USDC.address });
    credit = createCredit({ store, chain: feeChain, fee: DEFAULT_FEE_POLICY, policy: creditPolicyFromEnv() });
    collector = createCollector({
      store, credit, chain: feeChain,
      ...(webhooks && { onCollected: (c) => webhooks.feesCollected(c, store.countCollectionCharges(c.id)) }),
    });
    collectorAddress = wallet.account.address;
    const cgas = createGasMonitor({
      address: wallet.account.address,
      read: () => publicClient.getBalance({ address: wallet.account.address }),
      min: parseEther(process.env.FACILITATOR_COLLECTOR_MIN_GAS_ETH ?? "0.0005"),
      label: "fee collector",
    });
    await cgas.start();
    collectorGas = () => cgas.status();
    // Collected fees go to the treasury once a day when ≥ 10 USDC (sweep.ts). Same wallet object as the collector (one nonce
    // manager), run in the same job right after collecting.
    const treasury = treasuryFromEnv(process.env);
    if (treasury) {
      const policy = sweepPolicyFromEnv(process.env);
      const st = store;
      sweeper = createSweeper({
        chain: viemSweepChain({ publicClient: publicClient as PublicClient<Transport, Chain>, wallet, token: USDC.address }),
        to: treasury, ...policy, label: "fee collector",
        lastCheck: { get: () => (st.getMeta("sweep_last_check") ? Number(st.getMeta("sweep_last_check")) : undefined), set: (t) => st.setMeta("sweep_last_check", String(t)) },
      });
    } else {
      console.warn("[facilitator] no TREASURY_ADDRESS / BUDGET_FEE_RECIPIENT: collected fees stay in the collector wallet (not swept)");
    }
  }

  const internalKey = process.env.FACILITATOR_INTERNAL_KEY;
  const internalPayTo = (process.env.FACILITATOR_INTERNAL_PAY_TO ?? "").split(",").map((a) => a.trim()).filter(Boolean).map((a) => getAddress(a));
  billing = createBilling({
    store,
    credit,
    webhooks,
    ...(gateway && { gatewayFee: DEFAULT_GATEWAY_FEE }),
    sellFee: sellFeeFromEnv(),
    ...(internalKey && { internal: { key: internalKey, payTo: internalPayTo } }),
    receipt: gasReceiptReader(publicClient),
    onReverted: reverts.record,
    ethUsd: ethUsdSource({
      read: process.env.FACILITATOR_CHAINLINK === "off" ? undefined : chainlinkReader(baseMainnetClient()),
      fixed,
      onFallback: (reason) => {
        if (!warned) console.warn(`[facilitator/fee] using the fallback ETH/USD price: ${reason}`);
        warned = true;
      },
    }),
  });
  // Retry rows whose fee couldn't be computed once a minute (receipt delay, price unavailable).
  // Then the collections that are due (in the same round: fees get computed first).
  const b = billing;
  // Webhook retention: at the first round after start and then at most hourly (a daily timer never fires on a service that
  // is redeployed more often than that, and the tables are copied into every backup).
  let prunedAt = 0;
  let grantsCheckedAt = 0;
  const tick = async () => {
    if (webhooks && Date.now() - prunedAt >= 3_600_000) {
      prunedAt = Date.now();
      try {
        webhooks.prune();
      } catch (e) {
        console.error("[facilitator/webhook] prune:", e);
      }
    }
    await b.processPending().catch((e) => console.error("[facilitator/fee] retry:", e));
    await collector?.run().catch((e) => console.error("[facilitator/collect]", e));
    await sweeper?.run();
    // fee_grant.low: after collection (so capacity is fresh); the chain is read only for subscribed accounts, every 5 minutes
    // (an early warning at twice the debt cap: a few minutes don't matter, reading every minute costs RPC calls all day).
    if (webhooks && credit && Date.now() - grantsCheckedAt >= 300_000) {
      grantsCheckedAt = Date.now();
      const cr = credit;
      await checkFeeGrantsLow({
        store, webhooks, debtCap: (a) => cr.debtCap(a),
        capacity: async (a) => {
          const caps = await cr.capacities(a);
          return { total: caps.reduce((s, c) => s + c.cap, 0n), grants: caps.map((c) => ({ grantId: c.grant.grantId, cap: c.cap })) };
        },
      }).catch((e) => console.error("[facilitator/webhook] grant check:", e));
    }
  };
  // One round at a time (a slow collection or sweep must not overlap the next round).
  let ticking = false;
  const runTick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      await tick();
    } catch (e) {
      console.error("[facilitator] periodic job:", e);
    } finally {
      ticking = false;
    }
  };
  setInterval(() => void runTick(), 60_000).unref();
  void runTick();

  // Discovery index (src/discovery): routes paid through a seller's key become findable once the route itself confirms it
  // (a 402 asking for payment to one of the account's payTo addresses). Its tables live in the ledger's file; probes run on
  // their own timer so a slow seller server never delays fees or collections. FACILITATOR_DISCOVERY=off disables it.
  if (process.env.FACILITATOR_DISCOVERY !== "off") {
    discoveryStore = new DiscoveryStore(billingPath);
    const d = (discovery = createDiscovery({ store: discoveryStore, network, payTos: (account) => store.listPayTo(account) }));
    setInterval(() => void d.tick().catch((e) => console.error("[facilitator/discovery]", e)), 30_000).unref();
  }
}

const server = serve({ fetch: createApp(facilitator, {
  health: () => ({ gas: gas.status(), alerts: alerts.status(), ...(collectorGas && { collectorGas: collectorGas() }), ...(sweeper && { sweep: sweeper.status() }) }),
  billing,
  discovery,
  ...(network.sanctionsList && { sanctioned: createSanctionsCheck({ client: publicClient, list: network.sanctionsList }) }),
  // With the fee layer enabled, rate limits are on too. The client IP only from the trusted proxy.
  ...(billing && {
    limits: { clientIp: (req: Request) => (process.env.FACILITATOR_TRUST_CLIENT_IP === "1" ? req.headers.get("x-allotr-client-ip") ?? "unknown" : "local") },
  }),
}).fetch, port, hostname: facilitatorHost }, () => {
  console.log(`\nAllotr facilitator → http://localhost:${port}`);
  console.log(`  network: ${NETWORK} (${chain.name})`);
  console.log(`  relayer: ${account.address}  (gas balance: ${eth} ETH, warning threshold ${first.min})`);
  console.log(`  records: ${dbPath}`);
  console.log(gateway ? "  Circle Gateway payments: on" : "  Circle Gateway payments: off (FACILITATOR_GATEWAY=1 turns them on)");
  console.log(billing ? `  fees:    on (/settle requires an API key; ledger ${billingPath})` : `  fees:    off (/settle without a key, local mode)`);
  if (billing) console.log(process.env.FACILITATOR_WEBHOOK_KEY ? "  webhooks: on" : "  webhooks: off (no FACILITATOR_WEBHOOK_KEY)");
  if (billing) console.log(discovery ? "  discovery: on (GET /discovery/resources, /discovery/search)" : "  discovery: off (FACILITATOR_DISCOVERY=off)");
  if (billing) console.log(collectorAddress ? `  collect: on (collector ${collectorAddress}; credit check on)\n` : `  collect: off (no FACILITATOR_FEE_COLLECTOR_PRIVATE_KEY; no credit check)\n`);
  else console.log("");
});

// On shutdown (start-stack forwards SIGTERM on every deploy): stop taking requests and let the ones in flight finish, so a
// settlement that was just sent gets its hash and result saved and its caller gets the answer. start-stack gives every
// service 15 s in all; past 10 s we stop waiting (a record left without a result is looked up on-chain when asked again).
let closing = false;
const finish = () => {
  try {
    settlements.close();
    discoveryStore?.close();
    billingStore?.close();
  } catch {
    // already closed, or busy: exiting anyway
  } finally {
    process.exit(0);
  }
};
for (const sig of ["SIGTERM", "SIGINT"] as const)
  process.once(sig, () => {
    if (closing) return;
    closing = true;
    setTimeout(finish, 10_000).unref();
    server.close(() => finish());
  });
