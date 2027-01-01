// Allotr budget service (optional): top-up and refund relay.
//   npm run budget        (default port 4030)
// Uses a relayer wallet SEPARATE from the facilitator's (BUDGET_RELAYER_PRIVATE_KEY).

import { serve } from "@hono/node-server";
import { createPublicClient, createWalletClient, getAddress, parseEther, parseUnits, type Address, type Chain, type Hex } from "viem";
import { fileURLToPath } from "node:url";
import { USDC, builderCodeFromEnv, chain, createAlertLog, createGasMonitor, createSanctionsCheck, gatewayWalletAbi, network, tapConsoleAlerts, rpcTransport, serviceAccount } from "@allotrxyz/shared";
import { chainlinkReader, ethUsdSource, gasCostMicroUsdc, parseUsd } from "@allotrxyz/facilitator-app/billing";
import { baseMainnetClient } from "@allotrxyz/facilitator-app/billing/viem";
import { guardReader } from "@allotrxyz/shared/guard";
import { keptFetch } from "@allotrxyz/shared/kept-http";
import { createBudgetService } from "./service.ts";
import { viemRelayChain, viemSpendChain } from "./viem-chain.ts";
import { SPEND_CONTROLLER, SPEND_CONTROLLER_CONFIGURED, blockPace, spendControllerAbi, usageFeeLedger, viemUsageLogs } from "@allotrxyz/spend-controller";
import { openUsageStore, planRates, readOnlyUnknown } from "./usage-store.ts";
import { createLossBudget } from "./loss-budget.ts";
import { createRefundCost } from "./refund-cost.ts";
import { USAGE_SCAN_SECONDS, startUsageScan } from "./usage-scan.ts";

// "!!!" log lines (events that need a person) are kept and shown in the internal /health; MCP emails them to the admins.
const alerts = createAlertLog();
tapConsoleAlerts(alerts);
const guardFile = guardReader(process.env.GUARD_FILE, { log: (l) => console.error(l) }); // the stop switch (shared/guard.ts)

if (!SPEND_CONTROLLER_CONFIGURED) {
  console.error(`no SpendController on ${network.name}: set SPEND_CONTROLLER_ADDRESS (+ SPEND_CONTROLLER_DEPLOY_BLOCK) or add the deployment to packages/shared/src/networks.ts`);
  process.exit(1);
}
const pk = process.env.BUDGET_RELAYER_PRIVATE_KEY as Hex | undefined;
if (!pk) {
  console.error("BUDGET_RELAYER_PRIVATE_KEY is missing. Run `npm run wallets` first.");
  process.exit(1);
}
// Account with a nonce manager (see @allotrxyz/shared serviceAccount); broadcasts are serialized in viem-chain, so concurrent top-ups/refunds/grants
// must not go out with the same nonce. All chain writers (relay + SpendController) use the SAME account object.
const account = serviceAccount(pk);
const anyChain: Chain = chain;
const pub = createPublicClient({ chain: anyChain, transport: rpcTransport(undefined, keptFetch), batch: { multicall: true } }); // concurrent reads → one multicall
// BASE_BUILDER_CODE: Base Builder Code appended to every relay transaction (ERC-8021 attribution; @allotrxyz/shared attribution.ts).
const wallet = createWalletClient({ account, chain: anyChain, transport: rpcTransport(), dataSuffix: builderCodeFromEnv() });

// Gas monitoring: the relay pays gas for every top-up/refund/grant (~60–200k); warning below the threshold + /health.
const gas = createGasMonitor({
  address: account.address,
  read: () => pub.getBalance({ address: account.address }),
  min: parseEther(process.env.BUDGET_MIN_GAS_ETH ?? "0.001"),
  label: "relay",
});

// Fees: usage fee = 0.25% of what the agent SPENT (decision 2026-12-01). The debt is computed from the chain
// (`usageFeeLedger`: spent × bps − paid) and collected on top-ups and refunds; money waiting in the buffer or refunded
// isn't charged. Previously it was 0.25% of the topped-up amount (the first top-up and refunded money were charged too).
// BUDGET_FEE_BASIS=amount restores the old tariff (topped-up amount, BUDGET_FEE_MIN floor).
// Creating a grant/sub-grant = 0.01 USDC (2026-11-30; previously 0.02. Close to gas: a grant is ~262k gas ≈ 0.4–0.8 cents on mainnet, estimated)
// (BUDGET_GRANT_FEE; one-transaction permit + grant ~251k gas, and against spam). The fee comes out of the grant's limit and goes from the owner DIRECTLY
// to the fee recipient (default the relay wallet; BUDGET_FEE_RECIPIENT for a separate treasury address). BUDGET_FEE=off: free.
const fee =
  process.env.BUDGET_FEE === "off"
    ? undefined
    : {
        min: parseUnits(process.env.BUDGET_FEE_MIN ?? "0", 6),
        bps: Number(process.env.BUDGET_FEE_BPS ?? 25),
        grant: parseUnits(process.env.BUDGET_GRANT_FEE ?? "0.01", 6),
        recipient: getAddress((process.env.BUDGET_FEE_RECIPIENT as Address | undefined) ?? account.address),
      };
if (fee && (!Number.isInteger(fee.bps) || fee.bps < 0 || fee.bps > 1000)) throw new Error("BUDGET_FEE_BPS must be an integer between 0 and 1000");

// Agents exempt from the grant fee: the hosted facilitator's fee collector (BUDGET_FEE_FREE_AGENTS, comma-separated).
// Against spam the owner must hold at least BUDGET_FEE_FREE_MIN_BALANCE (default 0.10) USDC.
const freeAgents = (process.env.BUDGET_FEE_FREE_AGENTS ?? "").split(",").map((a) => a.trim()).filter(Boolean).map((a) => getAddress(a));
const feeFreeAgents = freeAgents.length ? { agents: freeAgents, minBalance: parseUnits(process.env.BUDGET_FEE_FREE_MIN_BALANCE ?? "0.10", 6) } : undefined;

// Usage fee store: fees paid per agent, refund addresses and outgoing transfers scanned from the chain
// (BUDGET_DB_PATH, default data/budget.db; under /data in production). Scans before every fee quote, top-up
// and refund (spend.ts), and in the background every BUDGET_USAGE_SCAN_SECONDS (300; usage-scan.ts). getLogs in ranges of
// BUDGET_LOG_CHUNK blocks (200: the public RPCs' limit; 9500 where the provider allows it).
// Reads don't create records for unknown agents (readOnlyUnknown): tracking starts at the first confirmed top-up/refund.
const usageStore = fee && process.env.BUDGET_FEE_BASIS !== "amount"
  ? openUsageStore(process.env.BUDGET_DB_PATH ?? fileURLToPath(new URL("../../../data/budget.db", import.meta.url)), { network })
  : undefined;
// Pro plan rate. Since 2026-12-11 Pro pays the same usage fee as everyone (BUDGET_FEE_BPS, 0.25%); the per-plan rate is
// kept so a different Pro rate can be set later with BUDGET_FEE_PRO_BPS. The MCP service pushes the list of Pro agents
// to PUT /internal/plan-rates with BUDGET_INTERNAL_KEY (start-stack generates it at every start and hands it to both);
// spending the scan sees while an agent is Pro is charged BUDGET_FEE_PRO_BPS. Without the key everyone pays the base rate.
const proBps = Number(process.env.BUDGET_FEE_PRO_BPS ?? fee?.bps ?? 0);
if (fee && (!Number.isInteger(proBps) || proBps < 0 || proBps > fee.bps)) throw new Error("BUDGET_FEE_PRO_BPS must be an integer between 0 and BUDGET_FEE_BPS");
const internalKey = process.env.BUDGET_INTERNAL_KEY || undefined;
if (internalKey && internalKey.length < 32) throw new Error("BUDGET_INTERNAL_KEY must be at least 32 characters");
const plans = usageStore && internalKey ? planRates({ store: usageStore, proBps }) : undefined;
const refundMinFee = process.env.BUDGET_REFUND_MIN_FEE ?? "0.005";
const usage = usageStore
  ? readOnlyUnknown(
      usageFeeLedger({
        store: usageStore,
        logs: viemUsageLogs(pub, USDC.address, SPEND_CONTROLLER),
        bps: fee!.bps, recipient: fee!.recipient,
        // An agent → fee recipient transfer is a fee only when this relay recorded it or this wallet sent its transaction; the
        // fee recipient can also be paid as a seller (the demo API's payTo is the treasury), and that is ordinary spending.
        relayers: [account.address],
        ...(plans && { rateOf: (agent: Address, secondsAgo: number) => plans.rateOf(agent, secondsAgo) }),
        // Refund minimum: each top-up → refund cycle pays at least BUDGET_REFUND_MIN_FEE (0.005 USDC) in fees, and at least what
        // its transactions cost at the current gas price (refundCost below), so topping up and refunding without spending is
        // never at the relay's expense. Refunds aren't limited in number because of this. 0 = both off.
        refundMin: parseUnits(refundMinFee, 6),
        chunk: BigInt(process.env.BUDGET_LOG_CHUNK ?? 200),
        blockSeconds: blockPace(pub, network.blockSeconds).seconds,
        // Money an agent moved to its Circle Gateway balance is charged as it's spent there, not as it's moved
        ...(network.gateway && { gateway: {
          wallet: network.gateway.wallet,
          heldFor: (agent: Address) => pub.readContract({ address: network.gateway!.wallet, abi: gatewayWalletAbi, functionName: "availableBalance", args: [USDC.address, agent] }),
        } }),
      }),
      usageStore,
    )
  : undefined;
// Gas in USDC, with ETH's price read as the facilitator reads it for its fees
const ethUsd = ethUsdSource({
  ...(process.env.FACILITATOR_CHAINLINK === "off" ? {} : { read: chainlinkReader(baseMainnetClient()) }),
  ...(process.env.FACILITATOR_ETH_USD ? { fixed: parseUsd(process.env.FACILITATOR_ETH_USD) } : {}),
});
const refundCost = createRefundCost({ gasPrice: () => pub.getGasPrice(), usdc: async (wei) => gasCostMicroUsdc(wei, (await ethUsd.get()).price), log: (m) => console.log(`  [budget] ${m}`) });
if (usage)
  startUsageScan({
    usage, seconds: Number(process.env.BUDGET_USAGE_SCAN_SECONDS ?? USAGE_SCAN_SECONDS),
    log: (m) => console.log(`  [budget] ${m}`), error: (m) => console.error(`  [budget] ${m}`),
  });

// The grants this relay made are kept in the same file: their owners can stop them whatever limit others filled (spend.ts). The
// list starts with every grant there is when it's first opened.
if (usageStore && !usageStore.ownGrants.started()) {
  const start = (): Promise<void> =>
    pub.readContract({ address: SPEND_CONTROLLER, abi: spendControllerAbi, functionName: "grantCount" })
      .then((n) => usageStore.ownGrants.madeBefore(n), () => void setTimeout(start, 60_000).unref()); // until then every grant counts as ours
  void start();
}
// Gas that failed transactions, and revokes of grants made elsewhere, may cost in 24 hours (loss-budget.ts). 0 = no limit.
const losses = createLossBudget({ maxWei: parseEther(process.env.BUDGET_MAX_DAILY_LOSS_ETH ?? "0.001"), now: () => Math.floor(Date.now() / 1000), log: (m) => console.error(`  [budget] ${m}`) });
// The wallet's last ETH is for revokes and refunds (0.0003 ETH = several hundred): below it no grant and no top-up is sent.
const reserve = parseEther(process.env.BUDGET_STOP_RESERVE_ETH ?? "0.0003");
let saidLow = false;
const gasLow = () => {
  const left = gas.wei(); // null: not known, then nothing is refused
  const low = left !== null && left < reserve;
  if (low && !saidLow) console.error(`  [budget] !!! URGENT the relay wallet ${account.address} is nearly empty: no grants and no top-ups until it gets ETH, only revokes and refunds`);
  saidLow = low;
  return low;
};

const app = createBudgetService({
  health: () => ({ gas: gas.status(), losses: losses.status(), alerts: alerts.status() }),
  relayer: account.address,
  chain: viemRelayChain(pub, wallet),
  maxTopUp: parseUnits(process.env.BUDGET_MAX_TOPUP ?? "10", 6), // same as the MCP's per-top-up cap (MCP_MAX_TOPUP); money safety is the on-chain daily limit
  maxPerHour: Number(process.env.BUDGET_MAX_PER_HOUR ?? 30),
  chainId: chain.id,
  usdc: USDC.address,
  spend: { chain: viemSpendChain(pub, wallet, SPEND_CONTROLLER), controller: SPEND_CONTROLLER, fee, feeFreeAgents, ...(usage ? { usage, refundCost } : {}),
    ...(network.sanctionsList ? { sanctioned: createSanctionsCheck({ client: pub, list: network.sanctionsList }) } : {}),
    // Circle Gateway deposits and withdrawals for agents (tiny payments without a transaction each); used by MCP with MCP_GATEWAY=1. Without BUDGET_GATEWAY=1 only withdrawals
    ...(network.gateway ? { gateway: network, gatewayDeposits: process.env.BUDGET_GATEWAY === "1" } : {}),
    ...(usageStore ? { ownGrants: usageStore.ownGrants } : {}), losses, gasLow, stopped: () => !!guardFile.stopped("funding"),
    maxGrantsPerHour: Number(process.env.BUDGET_MAX_GRANTS_PER_HOUR ?? 100),
    // Beta: caps a new grant's total budget (a sub-grant can't exceed its parent's, so root grants are enough)
    ...(process.env.BUDGET_MAX_GRANT_TOTAL ? { maxGrantTotal: parseUnits(process.env.BUDGET_MAX_GRANT_TOTAL, 6) } : {}),
    maxRevokesPerHour: Number(process.env.BUDGET_MAX_REVOKES_PER_HOUR ?? 200), // over all; not for owners stopping a grant this relay made
    maxFeeFreePerHour: Number(process.env.BUDGET_FEE_FREE_PER_HOUR ?? 10), // global cap on fee-free (fee collector) grants
    maxFeeFreePerOwnerPerHour: Number(process.env.BUDGET_FEE_FREE_PER_OWNER_PER_HOUR ?? 2), // and per owner, so one wallet can't take the whole quota
    // Signers with code (smart wallets, 7702 accounts) answer the signature check with their own code, so a passed simulation
    // doesn't bind the mined transaction: small limits of their own, and a pause after a transaction of theirs failed on-chain.
    maxContractGrantsPerHour: Number(process.env.BUDGET_CONTRACT_GRANTS_PER_HOUR ?? 50),
    maxContractRevokesPerHour: Number(process.env.BUDGET_CONTRACT_REVOKES_PER_HOUR ?? 20),
    maxContractPerSignerPerHour: Number(process.env.BUDGET_CONTRACT_SIGNER_PER_HOUR ?? 3),
    contractRevertBlockHours: Number(process.env.BUDGET_CONTRACT_REVERT_BLOCK_HOURS ?? 6),
  },
  // The old MetaMask delegation / Coinbase endpoints (/topup, /refund, /upgrade, /coinbase/redeem): only for the demo paths
  // (scripts/topup-demo.ts, scripts/coinbase-topup-demo.ts, MCP_BUDGET_SOURCE=delegation). Off by default.
  legacy: process.env.BUDGET_LEGACY === "1" ? await import("./legacy.ts") : undefined,
  ...(plans && internalKey ? { plans: { rates: plans, key: internalKey } } : {}),
  ...(internalKey ? { internalKey } : {}),
  corsOrigins: (process.env.BUDGET_CORS_ORIGINS ?? "http://localhost:5173").split(","),
  log: (m) => console.log(`  [budget] ${m}`),
});

const port = Number(process.env.BUDGET_PORT ?? 4030);
const first = await gas.start();
const server = serve({ fetch: app.fetch, port, hostname: process.env.BUDGET_HOST ?? "127.0.0.1" }, () => {
  console.log(`\nAllotr budget service (optional) → http://localhost:${port}`);
  console.log(`  relayer: ${account.address}  (gas balance: ${first.balance ?? "?"} ETH, warning threshold ${first.min})`);
  console.log(`  SpendController: ${SPEND_CONTROLLER}  (/spend/*)`);
  console.log(`  fee: ${fee ? `${usage ? `${fee.bps / 100}% of spent (on top-up/refund)${plans ? `, Pro ${proBps / 100}%` : ""}, refund minimum ${refundMinFee}` : `top-up ${fee.bps / 100}% (at least ${Number(fee.min) / 1e6})`}, grant ${Number(fee.grant) / 1e6} USDC → ${fee.recipient}` : "none"}\n`);
});

// On shutdown (start-stack forwards SIGTERM): stop taking requests, let the ones in flight finish (a relay call waits for its
// receipt, so its fee/refund is recorded), then the usage store writes the cursor it holds after empty scan rounds.
// start-stack gives every service 15 s in all; past 10 s we stop waiting.
let closing = false;
const finish = () => {
  try {
    usageStore?.close();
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
