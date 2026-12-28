// Allotr MCP server (local). To connect from Claude Code:
//   claude mcp add --transport http allotr http://127.0.0.1:4040/mcp
// First: npm run facilitator, npm run server, npm run budget (top-up relay)
//
// Two modes (MCP_MODE):
//   local  (default) single user: the orchestrator key in .env + a single grant file. No authentication,
//          listens on 127.0.0.1 only.
//   hosted multi-user: accounts, an encrypted orchestrator key per account (MCP_MASTER_KEY), all grants of the
//          linked wallets. MCP clients connect with OAuth 2.1 (the authorization server is in the same service; sign-in:
//          email code / Google / wallet; connection consent with a wallet signature). Optionally in development
//          MCP_DEV_ACCOUNT_HEADER=1 → the "X-Allotr-Account: <account id>" header is accepted too.
//
// Root budget (a grant from the user's wallet to the orchestrator), one of two sources:
//   1. SpendController (default, our own contract): data/spend-grant.json  ← npm run grant:spend
//   2. MetaMask delegation (old path, optional adapter): data/delegations.json  ← npm run grant:orchestrator
// The orchestrator holds no ETH: top-ups and refunds go through the budget service (relay). Money always comes directly
// from the user to the orchestrator's spending wallet; refunds go only to the user.

import { Invites } from "./invites.ts";
import { IpCountryFile } from "./ip-country.ts";
import { RegionGate } from "./regions.ts";
import { existsSync, readFileSync, readdirSync, renameSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createPublicClient, createWalletClient, erc20Abi, formatEther, formatUnits, getAddress, isAddress, parseEther, parseGwei, parseUnits, type Address, type Chain, type Hex, type PublicClient, type Transport } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ApiError, NETWORK, USDC, apiErrorBody, apiErrorJson, capMap, createSanctionsCheck, bindDatabaseNetwork, gatewayAccountApi, gatewayApi, gatewayMinterAbi, chain, limitKey, createGasPriceGate, createSweeper, network, rpcTransport, serviceAccount, sweepPolicyFromEnv, treasuryFromEnv, viemSweepChain, type Sweeper } from "@allotrxyz/shared";
import { BillingStore, createCredit, creditPolicyFromEnv, DEFAULT_FEE_POLICY, sellFeeFromEnv, webhookCipher } from "@allotrxyz/facilitator-app/billing";
import { spendFeeReader } from "@allotrxyz/facilitator-app/billing/viem";
import type { FacilitatorPanelOptions } from "./facilitator-panel.ts";
import { demoProxy, facilitatorProxy, sellProxy } from "./facilitator-proxy.ts";
import { createGasAlerts, healthGasSource, type GasSource } from "./gas-alerts.ts";
import { createLogAlerts, createStaleAlert, healthAlertSource } from "./log-alerts.ts";
import { createStatus, healthCheck } from "./status.ts";
import type { Chain7710 } from "@allotrxyz/delegation";
import { SPEND_CONTROLLER, SPEND_CONTROLLER_CONFIGURED, availableToTopUp, readGrant, relayFeeSource, spendControllerAbi, spendRelayRefunder, spendRelayTopUpper } from "@allotrxyz/spend-controller";
import { viemAuthorizationChecker, viemSettlementVerifier, USDC_ASSET } from "@allotrxyz/client";
import { KvCredit, LotCredit } from "./credit.ts";
import { openMcpDatabase } from "./sqlite.ts";
import type { KvStore } from "./store.ts";
import { createMcpApp, minuteLimiter, type TenantResolver } from "./server.ts";
import { decisionDomain, decisionTypes } from "./approvals.ts";
import { settingsTypes, validateSettings } from "./settings.ts";
import { GrantFunding, GrantIndexer, bindSpendController, dailyLimitOf, grantKey, type GrantReader } from "./funding.ts";
import { createTenant, fundingExtras, lastGrantOf, TenantRegistry, type Funding, type Tenant, type TenantEnv } from "./tenant.ts";
import { ownerFundsReader, transferConfirmer } from "./funding-viem.ts";
import { AesGcmVault } from "./keys.ts";
import { AccountService } from "./accounts.ts";
import { getConnInfo } from "@hono/node-server/conninfo";
import { OAuthServer, validRedirectUri } from "./oauth.ts";
import { createCimdFetcher } from "./cimd.ts";
import { ConsoleMailer, EmailLogin, ResendMailer, Sessions } from "./login.ts";
import { emailChangedEmail, newSignInEmail, noticeEmail, welcomeEmail } from "./emails.ts";
import { GoogleLogin } from "./google.ts";
import { SiweService } from "./siwe.ts";
import { SESSION_COOKIE, bearerResolver, connectTypes, mountAuth, type AuthHttpOptions } from "./oauth-http.ts";
import { mountPanel, safeSignShape, sessionOrBearer, walletTypes, type PanelOptions } from "./panel-http.ts";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { dirname, relative } from "node:path";
import { scheduleBackups, vacuumIntoInWorker } from "./backup.ts";
import { createDiskMonitor, diskUsage } from "./disk.ts";
import { createOffsiteUploader, isHybridOffsiteKey, offsiteConfigFromEnv } from "./offsite.ts";
import { DiscoveryStore } from "@allotrxyz/facilitator-app/discovery";
import { createBazaar, mergeBazaars, type BazaarSource } from "./bazaar.ts";
import { createMarket } from "./market.ts";
import { SubscriptionService, type SubscriptionEvent } from "./subscriptions.ts";
import { subscriptionChain } from "./subscriptions-viem.ts";
import { planRatePusher } from "./plan-rates.ts";
import { SellerGateway, sellerMint } from "./seller-gateway.ts";
import { SellService } from "./sell.ts";
import { mountSellInternal } from "./sell-panel.ts";
import { CALLER_HEADER, callerNote } from "@allotrxyz/sell-proxy/caller";
import { readSealPublicKey } from "@allotrxyz/sell-proxy/seal";
import { localUpstream, upstreamFetch, withLocalUpstream } from "@allotrxyz/sell-proxy/upstream";
import { resolveTxt } from "node:dns/promises";
import { SellerDirectory, localDirectorySource, remoteDirectorySource, sellerTypes, type SellerEntry } from "./directory.ts";
import type { ReportFlag } from "./reputation.ts";
import { mountPublicDirectory } from "./directory-panel.ts";
import { createSafeFetch } from "@allotrxyz/shared/net";
import { builderCodeFromEnv, createAlertLog, sellDomainClash, tapConsoleAlerts } from "@allotrxyz/shared";

// "!!!" log lines (events that need a person) are kept here; in hosted mode they're emailed to the admins (log-alerts.ts).
const startedAt = Date.now();
const processAlerts = createAlertLog();
tapConsoleAlerts(processAlerts);
let adminNotify: ((subject: string, text: string) => void) | undefined; // set once the admin emails are wired (hosted mode with admins)

const MODE = process.env.MCP_MODE ?? "local";
if (MODE !== "local" && MODE !== "hosted") {
  console.error(`MCP_MODE must be "local" or "hosted" (given: ${MODE})`);
  process.exit(1);
}
const API = process.env.SERVER_URL ?? "http://localhost:4021";
const BUDGET = process.env.BUDGET_URL ?? "http://localhost:4030";
const u = (s: string) => parseUnits(s, 6);
const now = () => Math.floor(Date.now() / 1000);

const pub = createPublicClient({ chain: chain as Chain, transport: rpcTransport(), batch: { multicall: true } }); // concurrent reads → one multicall

// Buffer: if the balance would drop below "refillBelow" it's topped up to "target" (in the background below half the target).
// Defaults come from the environment; the user changes them from the panel with a signature (in the database). The buffer cap depends on the grants:
// MCP_BUFFER_CAP_PCT (25) of the grants' total daily limit, at least MCP_BUFFER_CAP_MIN (2), at most MCP_MAX_BUFFER (10).
// Single top-up cap MCP_MAX_TOPUP (default MCP_MAX_BUFFER): also covers a single payment larger than the buffer; must not
// exceed the relay's cap (BUDGET_MAX_TOPUP).
const bufferRule = {
  ratioPct: Number(process.env.MCP_BUFFER_CAP_PCT ?? 25),
  min: u(process.env.MCP_BUFFER_CAP_MIN ?? "2"), // the default buffer (2) always fits
  max: u(process.env.MCP_MAX_BUFFER ?? "10"),
};
const maxTopUp = u(process.env.MCP_MAX_TOPUP ?? process.env.MCP_MAX_BUFFER ?? "10");
const bufferDefaults = {
  target: u(process.env.MCP_BUFFER_TARGET ?? "2"), // 2026-12-12: 1 → 2, so the background top-up (below half the target, at least 1 USDC) can run
  refillBelow: u(process.env.MCP_REFILL_BELOW ?? "0.05"), // 2026-11-30: 0.02 → 0.05
  shareApprovalPct: Number(process.env.MCP_SHARE_APPROVAL_PCT ?? 0), // 0 = off (the user enables it in the panel)
};
validateSettings(bufferDefaults, bufferRule.min);

// While gas costs more than this, background top-ups and idle refunds wait (the relay pays their gas, its fee doesn't follow the
// gas price). Base usually sits at 0.005–0.05 gwei; 0.1 gwei ≈ 3–4 cents of L2 gas per top-up at ETH $3000. 0 = off.
const gasGate = createGasPriceGate({
  read: () => pub.getGasPrice(),
  max: parseGwei(process.env.MCP_DEFER_GAS_GWEI ?? "0.1"),
  label: "MCP",
  log: (l) => console.warn(`  [Allotr] ${l}`),
});
void gasGate.start(); // so that /health shows a price from the start; the server doesn't wait for it

// Beta (MCP_MAX_GRANT_TOTAL): the agent wallet isn't topped up from a grant without a total limit or above the cap,
// even one made straight on-chain (the relay refuses to create those). A grant of another token is never used either: the
// spending wallet pays in USDC only, so it must not count toward what can be topped up or toward the buffer cap.
// A grant's token and total limit never change, so the answer is cached.
const maxGrantTotal = process.env.MCP_MAX_GRANT_TOTAL ? parseUnits(process.env.MCP_MAX_GRANT_TOTAL, 6) : undefined;
const grantCapCache = new Map<bigint, boolean>();
async function overGrantCap(id: bigint): Promise<boolean> {
  const hit = grantCapCache.get(id);
  if (hit !== undefined) return hit;
  const g = await readGrant(pub, id);
  const otherToken = getAddress(g.token) !== getAddress(USDC.address);
  const over = maxGrantTotal !== undefined && (g.totalLimit === 0n || g.totalLimit > maxGrantTotal);
  grantCapCache.set(id, otherToken || over);
  capMap(grantCapCache, 50_000);
  if (otherToken) console.log(`  [Allotr] grant #${id} isn't a USDC grant: not used for top-ups`);
  else if (over) console.log(`  [Allotr] grant #${id} is above the closed-beta cap (${formatUnits(maxGrantTotal!, 6)} USDC): not used for top-ups`);
  return otherToken || over;
}

const env: TenantEnv = {
  apiBase: API,
  gasGate,
  budgetUrl: BUDGET,
  policy: {
    assets: [USDC_ASSET],
    // Open mode (2026-11-29): any https x402 seller can be paid; limits + blocklist + approval threshold apply. Verified mode
    // (directory sellers only) is a user setting.
    ...(process.env.MCP_MAX_PER_REQUEST ? { maxPerRequest: u(process.env.MCP_MAX_PER_REQUEST) } : {}), // optional
  },
  bufferCap: bufferRule,
  maxTopUp,
  ...(process.env.MCP_MIN_TOPUP ? { minTopUp: u(process.env.MCP_MIN_TOPUP) } : {}), // default 1 USDC
  bufferDefaults,
  maxTaskBudget: u(process.env.MCP_MAX_TASK_BUDGET ?? "5"),
  maxActiveTasks: Number(process.env.MCP_MAX_ACTIVE_TASKS ?? 10),
  maxAgentsPerTask: Number(process.env.MCP_MAX_AGENTS_PER_TASK ?? 50),
  idleRefundSeconds: Number(process.env.MCP_IDLE_REFUND_HOURS ?? 24) * 3600, // refund when idle
  refundCooldownSeconds: Number(process.env.MCP_REFUND_COOLDOWN_HOURS ?? 24) * 3600, // a requested refund at most once per this long
  approvalThresholdPct: Number(process.env.MCP_APPROVAL_THRESHOLD_PCT ?? 25),
  // Panel URL in approval messages: in hosted mode the panel is served from the same origin under /app.
  panelUrl:
    process.env.MCP_PANEL_URL ??
    (MODE === "hosted" && process.env.MCP_PUBLIC_URL ? `${process.env.MCP_PUBLIC_URL.replace(/\/+$/, "")}/app/agents/approvals` : "http://localhost:5173"),
  balanceOf: (a) => pub.readContract({ address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: [a] }),
  // daily/total remaining on-chain (0 if revoked/expired); with a grant cap, 0 for a grant above it too
  availableToTopUp: async (id) => ((await overGrantCap(id)) ? 0n : availableToTopUp(pub, id)),
  grantDailyLimit: async (id) => {
    if (await overGrantCap(id)) return 0n; // not used for top-ups, so it doesn't raise the buffer cap either
    const g = await readGrant(pub, id);
    return g.revoked || g.expiry <= now() ? 0n : dailyLimitOf(g);
  },
  ownerFunds: ownerFundsReader(pub, USDC.address, SPEND_CONTROLLER),
  confirmTransfer: transferConfirmer(pub, USDC.address, SPEND_CONTROLLER),
  isAuthorizationUsed: viemAuthorizationChecker(pub),
  verifySettlement: viemSettlementVerifier(pub),
  ...(network.sanctionsList ? { sanctioned: createSanctionsCheck({ client: pub, list: network.sanctionsList }) } : {}),
  // Tiny payments through Circle Gateway (gateway.ts), offered with MCP_GATEWAY=1 (the relay needs BUDGET_GATEWAY=1); each user turns
  // it on in the panel. Without it nothing new goes there, but money from before is still brought back.
  ...(network.gateway ? { gateway: {
    offered: process.env.MCP_GATEWAY === "1",
    network,
    circle: gatewayAccountApi(network),
    transferByNonce: gatewayApi(network.gateway.api).transferByNonce,
    withdrawalLanded: (hash: Hex) => pub.readContract({ address: network.gateway!.minter, abi: gatewayMinterAbi, functionName: "isTransferSpecHashUsed", args: [hash] }),
  } } : {}),
  log: (line) => console.log(`  [Allotr] ${line}`),
};

// Persistent state: a single SQLite file (tasks, shares, approvals, unreconciled checks, credit, settings, client ledger,
// blocklist, spending history; in hosted mode accounts, wallets, encrypted keys, grant index).
const dataDir = new URL("../../../data/", import.meta.url);
const dbPath = process.env.MCP_DB_PATH ?? fileURLToPath(new URL(MODE === "hosted" ? "mcp-hosted.db" : "mcp.db", dataDir));
const db = openMcpDatabase(dbPath);

// Verified seller directory. In hosted mode it's in this database; in local mode it's read
// from the hosted service's public /directory (MCP_DIRECTORY_URL; "off" = disabled).
const sellerDirectory =
  MODE === "hosted"
    ? new SellerDirectory({
        store: db.directory,
        fetch: createSafeFetch({ timeoutMs: 10_000, maxResponseBytes: 16_000 }),
        verify: (address, message, signature) =>
          pub.verifyTypedData({ address, domain: decisionDomain(chain.id), types: sellerTypes, primaryType: "VerifySeller", message, signature }),
        notify: (e, event) => sellerNotify?.(e, event),
      })
    : undefined;
let sellerNotify: ((e: SellerEntry, event: "suspended" | "restored") => void) | undefined; // email: assigned in the hosted setup
// Shared reputation (T4): from the accounts' blocklists; 10 different accounts in 30 days → flag (doesn't clear by itself).
let flagNotify: ((f: ReportFlag) => void) | undefined;
const verifiedPair = (host: string, payTo: string) => !!sellerDirectory?.store.get(host)?.payTo.some((a) => a.toLowerCase() === payTo.toLowerCase());
const reputation = MODE === "hosted" ? db.reputation({ notify: (f) => flagNotify?.(f), verifiedPair }) : undefined;
// The hosted directory of the same network: mainnet at app.allotr.xyz, testnets at testnet.allotr.xyz.
const directoryUrl = process.env.MCP_DIRECTORY_URL ?? (network.testnet ? "https://testnet.allotr.xyz/directory" : "https://app.allotr.xyz/directory");
env.directory = sellerDirectory ? localDirectorySource(sellerDirectory.store, reputation) : directoryUrl === "off" ? undefined : remoteDirectorySource({ url: directoryUrl });
// x402 Bazaar discovery for list_services (src/bazaar.ts). Default: Coinbase CDP's public Bazaar; "off" = disabled.
const bazaarUrl = process.env.MCP_BAZAAR_URL ?? "https://api.cdp.coinbase.com/platform/v2/x402/discovery";
// The Allotr facilitator's own index comes first (sellers who settle through it). Next to the facilitator (hosted) it's read
// internally, otherwise from the public facilitator of this network; MCP_ALLOTR_DISCOVERY_URL overrides, "off" = disabled.
const allotrIndexUrl = process.env.MCP_ALLOTR_DISCOVERY_URL
  ?? (process.env.FACILITATOR_FEE_COLLECTOR_ADDRESS
    ? `${(process.env.FACILITATOR_INTERNAL_URL ?? "http://127.0.0.1:4020").replace(/\/+$/, "")}/discovery`
    : network.testnet ? "https://facilitator-testnet.allotr.xyz/discovery" : "https://facilitator.allotr.xyz/discovery");
const catalogs: BazaarSource[] = [allotrIndexUrl, bazaarUrl].filter((u) => u !== "off").map((url) => createBazaar({ url, network: NETWORK, asset: USDC.address }));
if (catalogs.length) env.bazaar = mergeBazaars(catalogs, (m) => console.warn(`[mcp] ${m}`));

// Panel section of the hosted facilitator: the ledger is in the same database file (fac_ tables; the facilitator process
// opens the same file too). Enabled when FACILITATOR_FEE_COLLECTOR_ADDRESS is given (MCP doesn't know the collector's key,
// only its address). FACILITATOR_PUBLIC_URL: the facilitator URL shown to sellers.
function facilitatorPanel(): FacilitatorPanelOptions | undefined {
  const collector = process.env.FACILITATOR_FEE_COLLECTOR_ADDRESS;
  if (!collector) return undefined;
  if (!isAddress(collector)) throw new Error("FACILITATOR_FEE_COLLECTOR_ADDRESS is invalid");
  const store = new BillingStore(dbPath, { network });
  const reader = spendFeeReader({ publicClient: pub as PublicClient<Transport, Chain>, collector, usdc: USDC.address });
  return {
    store, reader,
    ...(process.env.FACILITATOR_DISCOVERY !== "off" && { discovery: new DiscoveryStore(dbPath) }),
    // Same policy (and env overrides) as the facilitator process, so the panel's threshold/cap match what /settle enforces.
    credit: createCredit({ store, chain: reader, fee: DEFAULT_FEE_POLICY, policy: creditPolicyFromEnv() }),
    url: process.env.FACILITATOR_PUBLIC_URL ?? "http://localhost:4020",
    // Webhook secrets are encrypted with the same key as the facilitator process (the panel writes, the facilitator signs).
    ...(process.env.FACILITATOR_WEBHOOK_KEY && { webhookCipher: webhookCipher(process.env.FACILITATOR_WEBHOOK_KEY) }),
  };
}
if (!SPEND_CONTROLLER_CONFIGURED) {
  console.error(`  [Allotr] no SpendController on ${network.name}: set SPEND_CONTROLLER_ADDRESS (+ SPEND_CONTROLLER_DEPLOY_BLOCK) or add the deployment to packages/shared/src/networks.ts`);
  process.exit(1);
}
try {
  // The database belongs to one network (ALLOTR_NETWORK); checked before the contract binding, which is per network too.
  const kv = db.storesFor("_global").kv;
  bindDatabaseNetwork({
    stored: kv.get("meta", "network"), hasData: !!kv.get("meta", "spend-controller"), current: network,
    what: `The MCP database (${dbPath})`, save: (k) => kv.set("meta", "network", k),
  });
} catch (e) {
  console.error(`  [Allotr] ${(e as Error).message}`);
  process.exit(1);
}
try {
  bindSpendController(db.storesFor("_global").kv, SPEND_CONTROLLER);
} catch (e) {
  // If the contract was redeployed, a safe migration when explicitly requested (MCP_REBIND_SPEND_CONTROLLER=1): if there's no credit/check
  // the grant index is cleared. Users grant again on the new contract from the panel. Remove the variable after the migration.
  if (process.env.MCP_REBIND_SPEND_CONTROLLER !== "1") {
    console.error(`  [Allotr] ${(e as Error).message} (to migrate to the new contract: MCP_REBIND_SPEND_CONTROLLER=1)`);
    process.exit(1);
  }
  try {
    const { from } = db.rebindSpendController(SPEND_CONTROLLER);
    console.log(`  [Allotr] database migrated to the new SpendController: ${from} → ${SPEND_CONTROLLER.toLowerCase()} (grant index reset)`);
  } catch (e2) {
    console.error(`  [Allotr] ${(e2 as Error).message}`);
    process.exit(1);
  }
}

// Approval / resume / settings signatures: ECDSA or smart wallet (ERC-1271), one of the tenant's signing addresses.
const approvalOpts = {
  used: db.storesFor("_global").kv, // single-use decision signatures survive restarts
  log: (line: string) => console.error(`  [Allotr] ${line}`),
  chainId: chain.id,
  verify: (owner: Address, message: Parameters<typeof pub.verifyTypedData>[0]["message"] & object, signature: Hex) =>
    pub.verifyTypedData({ address: owner, domain: decisionDomain(chain.id), types: decisionTypes, primaryType: "Decision", message: message as never, signature }),
  verifySettings: (owner: Address, message: object, signature: Hex) =>
    pub.verifyTypedData({ address: owner, domain: decisionDomain(chain.id), types: settingsTypes, primaryType: "McpSettings", message: message as never, signature }),
};
const corsOrigins = (process.env.MCP_CORS_ORIGINS ?? "http://localhost:5173").split(",");
const port = Number(process.env.MCP_PORT ?? 4040);
const HOST = process.env.MCP_HOST ?? "127.0.0.1"; // 0.0.0.0 in a container (the proxy connects from outside)
const PRODUCTION = process.env.NODE_ENV === "production";
// "fly" | "xff" | (empty: direct connection). With "xff" the LAST address counts: the one our proxy appended. The ones before it
// come from the client and can say anything.
const TRUST_PROXY = process.env.MCP_TRUST_PROXY;
/** The client's address. Behind a proxy (Fly) the connection is the proxy's; the header it adds is trusted ONLY with MCP_TRUST_PROXY. */
const requestIp = (c: Context): string => {
  if (TRUST_PROXY === "fly") return c.req.header("fly-client-ip") ?? "unknown";
  if (TRUST_PROXY === "xff") return c.req.header("x-forwarded-for")?.split(",").at(-1)?.trim() || "unknown";
  try {
    return getConnInfo(c).remote.address ?? "unknown";
  } catch {
    return "unknown";
  }
};

let regionGate: RegionGate | undefined; // countries Allotr isn't available in (MCP_REGION_BLOCK=1)
let ipCountryFile: IpCountryFile | undefined;
let resolver: TenantResolver;
let mcpResolver: TenantResolver | undefined; // hosted: /mcp takes only OAuth Bearer, never the panel session
let tick: () => Promise<void>;
let subscriptionSweep: Sweeper | undefined; // hosted mode with a subscription collector + treasury
let banner: string[];
let authSetup: AuthHttpOptions | undefined; // hosted mode only
let panelSetup: PanelOptions | undefined;
// Selling without code (sell.ts): on when the sell proxy's address and its public sealing key are given. SELL_INTERNAL_URL: the
// proxy runs on this machine and this service forwards its domain to it; without it the proxy has its own machine and domain.
const SELL_BASE = MODE === "hosted" ? process.env.SELL_PUBLIC_BASE || undefined : undefined;
const SELL_INTERNAL_URL = SELL_BASE && process.env.SELL_INTERNAL_URL ? process.env.SELL_INTERNAL_URL : undefined;
let sell: SellService | undefined;

if (MODE === "local") {
  const orchestratorKey = process.env.ORCHESTRATOR_PRIVATE_KEY as Hex | undefined;
  if (!orchestratorKey) {
    console.error("ORCHESTRATOR_PRIVATE_KEY is missing. Run `npm run wallets` first.");
    process.exit(1);
  }
  const orchestrator = privateKeyToAccount(orchestratorKey);
  const stores = db.storesFor("local");
  migrateJsonFiles(stores.kv);

  // Root budget (single source): the SpendController grant file or the old delegation file.
  async function localFunding(): Promise<{ funding: Funding; owner: Address }> {
    const spendFile = new URL("spend-grant.json", dataDir);
    if (process.env.MCP_BUDGET_SOURCE !== "delegation" && existsSync(spendFile)) {
      const { grantId } = JSON.parse(readFileSync(spendFile, "utf8")) as { grantId: string };
      const id = BigInt(grantId);
      const g = await readGrant(pub, id); // owner and agent read from the chain (the file isn't trusted)
      if (g.agent.toLowerCase() !== orchestrator.address.toLowerCase()) throw new Error(`grant #${grantId} wasn't given to this orchestrator`);
      if (g.revoked) throw new Error(`grant #${grantId} is revoked: npm run grant:spend`);
      // A single grant also uses the same funding module (lots): if the grant changes later, money left from the old grant goes back to its owner.
      const credit = new LotCredit(stores.kv, "lots", { key: grantKey(id), owner: g.owner });
      const relay = { url: BUDGET, grantId: id, agent: orchestrator };
      const fees = relayFeeSource({ url: BUDGET, agent: orchestrator.address });
      const extras = fundingExtras(env, { agent: orchestrator.address, kv: stores.kv, history: stores.history, source: grantKey(id), fees });
      const gf = new GrantFunding({
        credit,
        grants: async () => [{ id, owner: g.owner }],
        ops: {
          available: env.availableToTopUp,
          dailyLimit: env.grantDailyLimit!,
          net: (gross) => fees.net(gross),
          topUp: (_g, amount) => spendRelayTopUpper({ ...relay, fees })(amount),
          refund: (lot, amount, fee) => spendRelayRefunder({ ...relay, grantId: lot.id, owner: lot.owner })(amount, fee),
          refundFee: () => fees.refundFee(),
          feePaid: (f) => fees.recordPaid(f),
          ...extras.ops,
        },
        agent: extras.agent, kv: extras.kv, onResolved: extras.onResolved, knownTxs: extras.knownTxs,
        log: env.log!,
      });
      return {
        owner: g.owner,
        funding: {
          key: grantKey(id), name: `SpendController grant #${grantId} (owner ${g.owner})`,
          available: () => gf.available(), dailyLimit: () => gf.dailyLimit(), topUp: (a) => gf.topUp(a), refund: (a) => gf.refund(a), credit, creditsItself: true,
          lastGrant: () => lastGrantOf(credit) ?? id,
          openOps: () => gf.openOps().length, resolveOpen: () => gf.resolveOpen(),
        },
      };
    }
    const delegFile = new URL("delegations.json", dataDir);
    if (!existsSync(delegFile)) throw new Error("no root budget: npm run grant:spend (or the old path: npm run grant:orchestrator)");
    const { userGrant } = JSON.parse(readFileSync(delegFile, "utf8")) as { userGrant: Chain7710 };
    if (userGrant[0].delegate.toLowerCase() !== orchestrator.address.toLowerCase()) throw new Error("the grant in data/delegations.json wasn't given to this orchestrator");
    const owner = userGrant[userGrant.length - 1].delegator as Address;
    const key = `delegation:${owner.toLowerCase()}`;
    // Loaded only on this old path: the MetaMask kit behind it costs ~15 MB of heap / ~45 MB RSS (measured) and the hosted mode never uses it.
    const { relayRefunder, relayTopUpper } = await import("@allotrxyz/delegation");
    return {
      owner,
      funding: {
        key, name: "MetaMask delegation (data/delegations.json)",
        topUp: relayTopUpper({ url: BUDGET, chain: userGrant, agentPrivateKey: orchestratorKey!, agentAddress: orchestrator.address }),
        refund: relayRefunder({ url: BUDGET, chain: userGrant, agent: orchestrator }),
        credit: new KvCredit(stores.kv, key), creditsItself: false,
      },
    };
  }

  let local: { funding: Funding; owner: Address };
  try {
    local = await localFunding();
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
  const tenant: Tenant = createTenant(env, {
    account: "local", stores, signer: orchestrator, funding: local.funding,
    signers: () => [local.owner], settingsKey: local.funding.key, // settings keyed by the grant, as in the old version
  });
  resolver = () => tenant;
  tick = async () => {
    const r = await tenant.tools.reconcile();
    if (r.released || r.settled) env.log!(`reconciliation: +${formatUnits(r.released, 6)} returned to shares, ${formatUnits(r.settled, 6)} spent`);
    const idle = await tenant.tools.idleTick();
    if (idle) env.log!(`idle: ${idle}`);
  };
  const b = tenant.tools.settings.get() ?? bufferDefaults;
  banner = [
    `  orchestrator: ${orchestrator.address} (holds no ETH; top-ups: ${BUDGET})`,
    `  root budget: ${local.funding.name}`,
    `  buffer: topped up to ${formatUnits(b.target, 6)} USDC when it drops below ${formatUnits(b.refillBelow, 6)} (in the background; buffer cap: ${bufferRule.ratioPct}% of the grants' daily limit, ${formatUnits(bufferRule.min, 6)}–${formatUnits(bufferRule.max, 6)})` +
      (b.shareApprovalPct ? ` · approval above ${b.shareApprovalPct}% of a share` : ""),
    `  approvals: http://127.0.0.1:${port}/approvals (signer: ${local.owner})`,
  ];
} else {
  const master = process.env.MCP_MASTER_KEY;
  if (!master) {
    console.error("MCP_MASTER_KEY is missing (32 bytes hex). Hosted mode encrypts orchestrator keys with it.");
    process.exit(1);
  }
  const accounts = new AccountService(db.accounts, new AesGcmVault(master));
  const reader: GrantReader = {
    count: () => pub.readContract({ address: SPEND_CONTROLLER, abi: spendControllerAbi, functionName: "grantCount" }),
    grants: async (ids) => {
      const res = await pub.multicall({
        allowFailure: false,
        contracts: ids.map((id) => ({ address: SPEND_CONTROLLER, abi: spendControllerAbi, functionName: "getGrant" as const, args: [id] as const })),
      });
      return res.map((g) => ({ owner: g.owner, agent: g.agent, parent: g.parent, expiry: g.expiry, revoked: g.revoked }));
    },
  };
  const indexer = new GrantIndexer({ reader, store: db.grants });
  // Accounts kept loaded in memory (~15 KB each, measured); past it the least recently used idle ones are dropped and
  // reloaded on their next request (~0.4 ms). Not a limit on accounts or requests.
  const maxLoaded = Number(process.env.MCP_MAX_LOADED_TENANTS ?? 5000);
  if (!Number.isSafeInteger(maxLoaded) || maxLoaded < 1) throw new Error("MCP_MAX_LOADED_TENANTS must be a positive integer");
  const registry = new TenantRegistry({ env, db, accounts, indexer, maxLoaded });
  const facPanel = facilitatorPanel();
  // Admins (reputation review): account ids, comma-separated. Only these see the Admin section in the panel.
  // An entry with "@" is an account's email (so a fresh deployment can name its admins before their accounts exist).
  const adminEntries = (process.env.MCP_ADMIN_ACCOUNTS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  const admins = () => [...new Set(adminEntries.flatMap((e) => (e.includes("@") ? (accounts.findByEmail(e)?.id ?? []) : [e])))];
  // Countries Allotr isn't available in (regions.ts): on in the mainnet deployment (preflight requires it), off on test networks.
  if (process.env.MCP_REGION_BLOCK === "1") {
    const file = new IpCountryFile({ path: `${dirname(dbPath)}/ip-country.mmdb`, log: env.log! });
    regionGate = new RegionGate({
      ip: file, kv: (account) => db.storesFor(account).kv,
      sellerBlock: (account, from) => facPanel?.store.setRegionBlock(account, from),
      // Whoever runs this deployment has to be able to work on it from anywhere: its admins and the account of its own demo seller
      exempt: (account) => account === process.env.DEMO_ALLOTR_ACCOUNT || admins().includes(account),
    });
    env.region = (account) => regionGate!.account(account);
    ipCountryFile = file;
    void file.refresh(); // a new server downloads its first file here; afterwards the check below finds the new month's
    setInterval(() => void file.refresh(), 10 * 60_000).unref();
  }
  // OAuth 2.1 authorization server (in the same service) + sign-in routes. Public URL MCP_PUBLIC_URL (https in production).
  const publicUrl = (process.env.MCP_PUBLIC_URL ?? `http://127.0.0.1:${port}`).replace(/\/+$/, "");
  if (PRODUCTION) {
    // Better not to start at all than to start in production with a wrong setting: OAuth needs https, emails must really go out.
    const problems = [
      !publicUrl.startsWith("https://") && "MCP_PUBLIC_URL must be https",
      !process.env.RESEND_API_KEY && "RESEND_API_KEY is missing (sign-in codes can't be sent)",
      process.env.MCP_DEV_ACCOUNT_HEADER === "1" && "MCP_DEV_ACCOUNT_HEADER can't be on in production",
      !TRUST_PROXY && "MCP_TRUST_PROXY isn't set (rate limits would use the proxy's IP)",
      !process.env.ALLOTR_NETWORK && "ALLOTR_NETWORK isn't set (production names its network explicitly: base-sepolia or base)",
    ].filter(Boolean);
    if (problems.length) {
      console.error(`invalid production setup:\n  - ${problems.join("\n  - ")}`);
      process.exit(1);
    }
  }
  // CIMD (downloading the client document from its URL) can be disabled: some clients' documents are blocked to data center IPs
  // by bot protection (e.g. claude.ai, Cloudflare challenge → 403). When disabled the metadata says
  // `client_id_metadata_document_supported: false` and clients switch to DCR (/register).
  const cimdEnabled = (process.env.MCP_CIMD ?? "on") !== "off";
  const cimdFetch = createCimdFetcher({ validRedirect: validRedirectUri });
  // Base Account on the connect page: a module of the built panel, served under /app/assets (its name carries a hash).
  const panelAssets = fileURLToPath(new URL("../../web/dist-panel/assets/", import.meta.url));
  const baseWalletFile = existsSync(panelAssets) ? readdirSync(panelAssets).find((f) => /^base-wallet-[\w-]+\.js$/.test(f)) : undefined;
  const oauth = new OAuthServer({
    store: db.auth, issuer: publicUrl, resource: `${publicUrl}/mcp`,
    ...(cimdEnabled
      ? {
          fetchClientMetadata: (id: string) =>
            cimdFetch(id).catch((e: Error) => {
              console.error(`  [Allotr] couldn't fetch the CIMD document: ${id.slice(0, 200)} → ${e.message}`);
              throw e;
            }),
        }
      : {}),
  });
  const mailer = process.env.RESEND_API_KEY
    ? new ResendMailer({
        apiKey: process.env.RESEND_API_KEY,
        from: process.env.MAIL_FROM ?? "Allotr <no-reply@allotr.xyz>",
        // Replies to a no-reply sender go to a mailbox someone reads (MAIL_REPLY_TO="" turns it off).
        replyTo: process.env.MAIL_REPLY_TO ?? "Allotr <hello@allotr.xyz>",
        log: (line) => console.error(`  [Allotr] ${line}`),
      })
    : new ConsoleMailer((line) => console.log(`  [Allotr] (development, email not sent) ${line}`));
  const google = process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
    ? new GoogleLogin({ clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET, redirectUri: `${publicUrl}/login/google/callback` })
    : undefined;
  authSetup = {
    oauth, store: db.auth, accounts, google,
    sessions: new Sessions({ store: db.auth }),
    email: new EmailLogin({ store: db.auth, mailer }),
    welcome: (to, lang) =>
      void mailer.send({ to, ...welcomeEmail(lang, `${publicUrl}/app/`, `${publicUrl}/mcp`) }).catch((err) => console.error(`  [Allotr] couldn't send the welcome email: ${(err as Error).message}`)),
    newDevice: (to, method, lang) => {
      const when = `${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC`;
      void mailer.send({ to, ...newSignInEmail(lang, { method, when, accountUrl: `${publicUrl}/app/account` }) })
        .catch((err) => console.error(`  [Allotr] couldn't send the new sign-in email: ${(err as Error).message}`));
    },
    siwe: new SiweService({ kv: db.storesFor("_global").kv, verify: (address, message, signature) => pub.verifyMessage({ address, message, signature }), publicUrl, chainId: chain.id }),
    verifyConnect: (address, message, signature) =>
      pub.verifyTypedData({ address, domain: decisionDomain(chain.id), types: connectTypes, primaryType: "Connect", message, signature }),
    chainId: chain.id,
    ...(baseWalletFile ? { baseWallet: `${publicUrl}/app/assets/${baseWalletFile}` } : {}),
    secureCookies: publicUrl.startsWith("https://"),
    clientIp: requestIp,
    ...(regionGate ? { region: regionGate } : {}),
    ...(env.sanctioned ? { sanctioned: env.sanctioned } : {}),
    log: env.log!,
  };
  const devHeader = process.env.MCP_DEV_ACCOUNT_HEADER === "1";
  const bearer = bearerResolver({ oauth, tenant: (id) => registry.get(id), accountExists: (id) => !!accounts.get(id), devAccountHeader: devHeader });
  // The panel is served from the same origin; in development Vite (MCP_EXTRA_ORIGINS, e.g. http://localhost:5173) counts as the same origin too.
  const origins = [new URL(publicUrl).origin, ...(process.env.MCP_EXTRA_ORIGINS ?? "").split(",").filter(Boolean)];
  authSetup.extraOrigins = origins.slice(1);
  resolver = sessionOrBearer({ bearer, sessions: authSetup.sessions, tenant: (id) => registry.get(id), origins });
  mcpResolver = bearer;
  // Closed beta (MCP_INVITE_ONLY=1): opening an account needs an invite link from an admin; admin emails open theirs without one.
  const invites = new Invites({ kv: db.storesFor("_global").kv, required: process.env.MCP_INVITE_ONLY === "1", adminEmails: () => adminEntries.filter((e) => e.includes("@")) });
  authSetup.invites = invites;
  if (invites.required) console.log("  [Allotr] closed beta: new accounts need an invite (MCP_INVITE_ONLY=1)");
  // Pro subscription (subscriptions.ts). Enabled only with the collector key (a key only this service holds); without it the
  // panel's Plan page shows the plans without a subscribe button. MCP_PLANS_ENFORCED=1 turns the Pro gates on (mainnet);
  // until then Pro features stay open and the subscription can be tried with test USDC.
  const subscriptionKey = process.env.MCP_SUBSCRIPTION_COLLECTOR_PRIVATE_KEY as Hex | undefined;
  // ONE wallet object for the collector: charges and the treasury sweep share its nonce manager.
  const subscriptionWallet = subscriptionKey
    ? createWalletClient({ account: serviceAccount(subscriptionKey), chain: chain as Chain, transport: rpcTransport(), dataSuffix: builderCodeFromEnv() })
    : undefined;
  const plans = subscriptionWallet
    ? new SubscriptionService({
        store: db.subscriptions,
        chain: subscriptionChain({
          publicClient: pub as PublicClient<Transport, Chain>,
          wallet: subscriptionWallet,
          usdc: USDC.address,
        }),
        linked: (account) => accounts.wallets(account),
        price: u(process.env.MCP_PRO_PRICE ?? "9"),
        periodSeconds: Number(process.env.MCP_PRO_PERIOD_DAYS ?? 30) * 86400,
        graceSeconds: Number(process.env.MCP_PRO_GRACE_DAYS ?? 3) * 86400,
        enforced: process.env.MCP_PLANS_ENFORCED === "1",
        log: env.log!,
        notify: (account, event, sub, detail) => planNotify(account, event, sub.periodEnd, sub.graceUntil, detail),
        onChange: () => void planPush?.push(),
        ...(regionGate ? { renewable: (account: string) => regionGate!.account(account) !== "blocked" } : {}),
      })
    : undefined;
  // Sellers' balances at Circle (tiny payments): the relay sends the withdrawal, asked with the same shared key as the plan rates.
  if (facPanel && network.gateway && process.env.BUDGET_INTERNAL_KEY) {
    const minter = network.gateway.minter;
    facPanel.gateway = new SellerGateway({
      network, circle: gatewayAccountApi(network), mint: sellerMint({ url: BUDGET, key: process.env.BUDGET_INTERNAL_KEY }),
      landed: (hash) => pub.readContract({ address: minter, abi: gatewayMinterAbi, functionName: "isTransferSpecHashUsed", args: [hash] }),
      // Code that starts with 0xef0100 is an ordinary account with an EIP-7702 delegation: it still signs with its own key
      isSmartWallet: async (a) => {
        const code = await pub.getCode({ address: a });
        return !!code && code !== "0x" && !code.startsWith("0xef0100");
      },
      log: env.log!,
    });
  }
  if (SELL_BASE && facPanel) {
    // A wrong setting here turns this one feature off; it must not take the panel and the payments down with it
    try {
      const local = localUpstream(process.env.SELL_LOCAL_UPSTREAM);
      if (PRODUCTION && (local || !SELL_BASE.startsWith("https://"))) throw new Error("in production SELL_PUBLIC_BASE is an https address and SELL_LOCAL_UPSTREAM isn't used");
      const clash = sellDomainClash(SELL_BASE, { ...process.env, MCP_PUBLIC_URL: publicUrl });
      if (clash) throw new Error(`SELL_PUBLIC_BASE would take over ${clash}`);
      const hostOf = (v: string | undefined) => (v ? new URL(v.includes("://") ? v : `https://${v}`).hostname : "");
      if ((process.env.SELL_INTERNAL_KEY ?? "").length < 32) throw new Error("SELL_INTERNAL_KEY must be at least 32 characters");
      sell = new SellService({
        store: db.sell, billing: facPanel.store, feePolicy: sellFeeFromEnv(process.env), base: SELL_BASE,
        sealKey: readSealPublicKey(process.env.SELL_PUBLIC_KEY ?? ""),
        upstream: withLocalUpstream(upstreamFetch(), local), ...(local ? { localHost: local.host } : {}),
        fetchFile: createSafeFetch({ timeoutMs: 10_000, maxResponseBytes: 16_000 }), resolveTxt,
        largestSaleShare: (account) => facPanel.credit.largestSaleShare(account),
        ...(facPanel.discovery ? { catalog: facPanel.discovery } : {}),
        ownHosts: ["allotr.xyz", "allotr-app.fly.dev", "allotr-mainnet.fly.dev", hostOf(publicUrl), hostOf(process.env.FACILITATOR_PUBLIC_HOST), hostOf(process.env.DEMO_PUBLIC_HOST),
          ...(process.env.FLY_APP_NAME ? [`${process.env.FLY_APP_NAME}.fly.dev`] : [])],
        log: env.log!,
        notifyAdmins: (subject, text) => notifyAdmins(subject, text),
        notifySeller: (account, subject, paragraphs) => {
          const to = accounts.get(account)?.email;
          if (to) mailer.send({ to, ...noticeEmail("en", { subject, paragraphs, url: `${publicUrl}/app/sellers/sell` }) }).catch((err) => env.log!(`couldn't send the selling email: ${(err as Error).message}`));
        },
      });
      const sellHost = new URL(SELL_BASE).hostname;
      env.sellerHeaders = (account, url): Record<string, string> =>
        url.origin.startsWith(new URL(SELL_BASE).protocol) && url.hostname.endsWith(`.${sellHost}`)
          ? { [CALLER_HEADER]: callerNote(process.env.SELL_INTERNAL_KEY!, { account, host: url.hostname, now: Math.floor(Date.now() / 1000) }) }
          : {};
    } catch (e) {
      console.error(`!!! selling without code is off (setup error): ${(e as Error).message.slice(0, 200)}`);
    }
  } else if (SELL_BASE) console.warn("  [Allotr] SELL_PUBLIC_BASE is set but the facilitator's fee layer is off: selling without code stays off");
  // Pro usage fee rate (plan-rates.ts): the relay learns the Pro agents (each account's orchestrator) from us, at once on every
  // subscription change and every minute. BUDGET_INTERNAL_KEY is shared with the relay (start-stack generates it per start).
  const relayKey = process.env.BUDGET_INTERNAL_KEY || undefined;
  const planPush = plans && relayKey
    ? planRatePusher({
        url: BUDGET, key: relayKey, log: env.log!,
        list: () => plans.proAccounts().map((p) => ({ agent: accounts.ensureOrchestrator(p.account), until: p.until })),
      })
    : undefined;
  if (plans && !relayKey) console.warn("  [Allotr] no BUDGET_INTERNAL_KEY: the relay isn't told who is Pro (everyone pays the base usage fee rate)");
  void planPush?.push();
  if (plans) env.proAllowed = (account) => plans.allows(account);
  // Subscription payments go to the treasury once a day when ≥ 10 USDC (shared/sweep.ts), in the same job right after charges.
  const treasury = treasuryFromEnv(process.env);
  if (subscriptionWallet && treasury) {
    const kv = db.storesFor("_global").kv;
    subscriptionSweep = createSweeper({
      chain: viemSweepChain({ publicClient: pub as PublicClient<Transport, Chain>, wallet: subscriptionWallet, token: USDC.address }),
      to: treasury, ...sweepPolicyFromEnv(process.env), label: "subscription collector", log: env.log!,
      lastCheck: { get: () => (kv.get("meta", "sweep-last-check") ? Number(kv.get("meta", "sweep-last-check")) : undefined), set: (t) => kv.set("meta", "sweep-last-check", String(t)) },
    });
  } else if (subscriptionWallet) {
    console.warn("  [Allotr] no TREASURY_ADDRESS / BUDGET_FEE_RECIPIENT: subscription payments stay in the collector wallet (not swept)");
  }
  const planNotify = (account: string, event: SubscriptionEvent, periodEnd: number, graceUntil: number | null, detail?: string) => {
    const to = accounts.get(account)?.email;
    if (!to) return;
    const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
    const price = plans ? formatUnits(plans.price, 6) : "";
    const m = {
      subscribed: { subject: "Allotr Pro is active", paragraphs: [`Thanks for subscribing. ${price} USDC was paid from your grant; Pro is active until ${day(periodEnd)} and renews automatically.`, "You can cancel any time in the panel, or revoke the grant to stop all future payments."] },
      renewed: { subject: "Allotr Pro renewed", paragraphs: [`${price} USDC was paid from your grant; Pro is active until ${day(periodEnd)}.`] },
      payment_failed: { subject: "Allotr Pro: the payment didn't go through", paragraphs: [`We couldn't take this month's ${price} USDC: ${detail ?? "unknown reason"}.`, `Pro stays on until ${graceUntil ? day(graceUntil) : "the end of the grace period"} and we'll try again daily. Make sure the wallet holds enough USDC and the grant is active, or give a new grant in the panel.`] },
      expired: { subject: "Allotr Pro ended", paragraphs: ["The payment couldn't be taken during the grace period, so your account is back on Pay as you go. Nothing was deleted; subscribing again brings Pro back."] },
    }[event];
    mailer.send({ to, ...noticeEmail("en", { ...m, url: `${publicUrl}/app/plan` }) }).catch((err) => env.log!(`couldn't send the plan email: ${(err as Error).message}`));
  };
  let lastReputation = 0;
  panelSetup = {
    sessions: authSetup.sessions, accounts, oauth, siwe: authSetup.siwe, chainId: chain.id, origins, googleEnabled: !!google,
    globalKv: db.storesFor("_global").kv,
    emailLogin: authSetup.email,
    emailChanged: (previous, next, lang) =>
      void mailer.send({ to: previous, ...emailChangedEmail(lang, next) }).catch((err) => env.log!(`couldn't send the email-changed notice: ${(err as Error).message}`)),
    verifyWallet: (address, action, message, signature) =>
      pub.verifyTypedData({ address, domain: decisionDomain(chain.id), types: walletTypes, primaryType: action, message: message as never, signature }),
    // The account's grants: those given from linked wallets to this account's orchestrator (including revoked/expired), with the on-chain remaining.
    grants: async (id) => {
      await indexer.sync().catch(() => 0);
      const orch = accounts.ensureOrchestrator(id);
      await indexer.refresh(orch, now()).catch(() => 0); // so grants revoked later don't show as "active"
      const mine = new Set(accounts.wallets(id).map((w) => w.toLowerCase()));
      const rows = db.grants.byAgent(orch).filter((g) => mine.has(g.owner));
      const live = (g: { revoked: boolean; expiry: number }) => !g.revoked && g.expiry >= now();
      // Read in one batch (viem's multicall): what's left now, the daily limit, the total budget, and what each owner's wallet
      // can really pay (balance and allowance), so the panel doesn't promise more than a top-up could pull.
      const owners = [...new Set(rows.filter(live).map((g) => getAddress(g.owner)))];
      const [avail, daily, info, funds] = await Promise.all([
        Promise.all(rows.map((g) => (live(g) ? env.availableToTopUp(BigInt(g.id)).catch(() => 0n) : Promise.resolve(0n)))),
        Promise.all(rows.map((g) => (live(g) ? env.grantDailyLimit!(BigInt(g.id)).catch(() => 0n) : Promise.resolve(0n)))),
        Promise.all(rows.map((g) => (live(g) ? readGrant(pub, BigInt(g.id)).catch(() => null) : Promise.resolve(null)))),
        Promise.all(owners.map((o) => env.ownerFunds!(o).catch(() => null))),
      ]);
      const fundsOf = new Map(owners.map((o, i) => [o, funds[i]]));
      return rows.map((g, i) => {
        const owner = getAddress(g.owner), d = info[i], f = fundsOf.get(owner);
        return {
          id: String(g.id), owner, expiry: g.expiry, revoked: g.revoked, available: avail[i].toString(), dailyLimit: daily[i].toString(),
          ...(d ? { totalLimit: d.totalLimit.toString(), spent: d.spent.toString() } : {}),
          ...(f !== undefined && f !== null ? { funds: f.toString() } : {}),
        };
      });
    },
    ownedGrantIds: async (owner) => {
      await indexer.sync().catch(() => 0); // a grant made a moment ago is included
      return db.grants.byOwner(owner);
    },
    buffer: (id) => env.balanceOf(accounts.ensureOrchestrator(id)),
    refundBuffer: (id) => registry.get(id).tools.refundBuffer(),
    atCircle: (id) => registry.get(id).held().gateway,
    extra: (id, balance) => registry.get(id).tools.extraOf(balance),
    withdrawExtra: (id, wallet) => registry.get(id).tools.withdrawExtra(wallet),
    // Deleting an account: only when no money would be lost and nothing is in flight. The orchestrator key goes with the account,
    // so the agent wallet must be empty (on-chain, not just the credit record); open tasks, unreconciled checks, a running top-up or
    // refund, a Pro charge being sent and unpaid facilitator fees all wait.
    invites,
    stats: (since, exclude) => db.signupStats(since, exclude),
    ...(maxGrantTotal !== undefined ? { grantCap: maxGrantTotal } : {}),
    deleteAccount: async (id) => {
      const tenant = registry.get(id);
      const busy = () => tenant.moving() || !!plans?.charging(id);
      if (busy()) throw new ApiError("delete_busy", {}, 409);
      const balance = (await env.balanceOf(accounts.ensureOrchestrator(id))) + tenant.held().gateway;
      if (balance > 0n) throw new ApiError("delete_has_buffer", { amount: formatUnits(balance, 6) }, 409);
      const debt = facPanel?.store.debt(id);
      if (debt && (debt.computed > 0n || debt.uncomputed > 0)) throw new ApiError("delete_fee_debt", { amount: formatUnits(debt.computed, 6) }, 409);
      // Checked again after the chain read above, with no await before the drop: a task opened or a top-up started in the
      // meantime would send money to an agent wallet whose key is about to be deleted.
      if (busy() || tenant.held().credit > 0n || tenant.held().gateway > 0n) throw new ApiError("delete_busy", {}, 409);
      registry.drop(id);
      const tomb = db.deleteAccount(id);
      env.log!(`account ${id} deleted; its payment records now belong to ${tomb}`);
    },
    ...(regionGate ? { region: { gate: regionGate, clientIp: requestIp } } : {}),
    ...(env.sanctioned ? { sanctioned: env.sanctioned } : {}),
    log: env.log!,
    facilitator: facPanel,
    ...(sell ? { sell } : {}),
    ...(plans ? { plans } : {}),
    ...(sellerDirectory ? { directory: sellerDirectory } : {}),
    ...(sellerDirectory || env.bazaar ? { market: createMarket({ ...(sellerDirectory ? { directory: sellerDirectory.store } : {}), ...(env.bazaar ? { bazaar: env.bazaar } : {}), log: env.log! }) } : {}),
    ...(reputation ? { reputation } : {}),
    admins,
    notifyAdmins: (subject: string, text: string) => notifyAdmins(subject, text),
  };
  // Admin notification: to the admin accounts' email (otherwise just the log).
  const notifyAdmins = (subject: string, text: string) => {
    env.log!(`admin notification: ${subject}`);
    for (const id of admins()) {
      const to = accounts.get(id)?.email;
      if (to) mailer.send({ to, ...noticeEmail("en", { subject, paragraphs: text.split("\n\n"), url: `${publicUrl}/app/admin` }) }).catch((err) => env.log!(`couldn't send the admin email: ${(err as Error).message}`));
    }
  };
  // Low gas alerts to the admins (gas-alerts.ts): the facilitator's and the relay's wallets from their /health, the subscription
  // collector measured here. Every 5 minutes; nothing to do without admins.
  if (adminEntries.length) {
    const sources: GasSource[] = [
      healthGasSource(`${(process.env.FACILITATOR_INTERNAL_URL ?? "http://127.0.0.1:4020").replace(/\/+$/, "")}/health`, { gas: "facilitator settlement wallet", collectorGas: "facilitator fee collector" }),
      healthGasSource(`${BUDGET.replace(/\/+$/, "")}/health`, { gas: "relay wallet" }),
    ];
    if (subscriptionWallet) {
      const address = subscriptionWallet.account.address;
      const min = parseEther(process.env.MCP_SUBSCRIPTION_MIN_GAS_ETH ?? "0.0005");
      sources.push(async () => {
        const balance = await pub.getBalance({ address });
        return { "subscription collector": { address, balance: formatEther(balance), min: formatEther(min), low: balance < min } };
      });
    }
    const gasAlerts = createGasAlerts({ sources, notify: notifyAdmins, log: env.log! });
    setTimeout(() => void gasAlerts.tick(), 30_000).unref(); // after the other services are up
    setInterval(() => void gasAlerts.tick(), 5 * 60_000).unref();
    // Events marked "!!!" in the three services' logs (log-alerts.ts), every minute.
    const facHealth = `${(process.env.FACILITATOR_INTERNAL_URL ?? "http://127.0.0.1:4020").replace(/\/+$/, "")}/health`;
    const logAlerts = createLogAlerts({
      sources: { "MCP service": () => processAlerts.status(), facilitator: healthAlertSource(facHealth), relay: healthAlertSource(`${BUDGET.replace(/\/+$/, "")}/health`) },
      notify: notifyAdmins, log: env.log!, since: startedAt,
    });
    setTimeout(() => void logAlerts.tick(), 45_000).unref();
    setInterval(() => void logAlerts.tick(), 60_000).unref();
    adminNotify = notifyAdmins;
  }
  flagNotify = (f) => {
    env.log!(`reputation: ${f.kind} ${f.value} flagged (proven settlements without a receipt from ${f.accounts} different accounts, 30 days)`);
    notifyAdmins(`Allotr: ${f.value} flagged`, `${f.kind} ${f.value}: proven settlements without a receipt from ${f.accounts} different accounts in the last 30 days. Review it in the panel's Admin section.`);
    // If it's a seller in the directory, notify its owner too (appeal from the panel).
    // A payTo flag only counts strikes from directory domains verified for that payTo: their owners are told.
    const owners = new Set<string>();
    if (f.kind === "host") {
      const o = sellerDirectory?.store.get(f.value)?.account;
      if (o) owners.add(o);
    } else
      for (const e of reputation?.evidence("payTo", f.value) ?? []) {
        try {
          const host = e.url ? new URL(e.url).hostname.toLowerCase() : "";
          const o = verifiedPair(host, f.value) ? sellerDirectory?.store.get(host)?.account : undefined;
          if (o) owners.add(o);
        } catch {
          // an unparsable URL names no seller
        }
      }
    for (const owner of owners) {
      const to = accounts.get(owner)?.email;
      if (!to) continue;
      mailer.send({
        to,
        ...noticeEmail("en", {
          subject: `Allotr: complaint flag about ${f.value}`,
          paragraphs: [
            `In the last 30 days ${f.accounts} different Allotr accounts have proven records of "payment taken but no response/receipt given" for ${f.value}. Agents see a warning when paying you, or ask for approval / don't pay depending on the user's setting.`,
            "You can see the evidence and appeal in the panel's Seller directory section.",
          ],
          url: `${publicUrl}/app/sellers/directory`,
        }),
      }).catch((err) => env.log!(`couldn't send the seller notification: ${(err as Error).message}`));
    }
  };
  sellerNotify = (e, event) => {
    const to = accounts.get(e.account)?.email;
    env.log!(`seller directory: ${e.domain} ${event === "suspended" ? `suspended (${e.suspendedReason})` : "verified again"}${to ? "" : " (no email on the account, no notification sent)"}`);
    if (!to) return;
    const paragraphs = event === "suspended"
      ? [
          `${e.domain} was suspended in the Allotr seller directory.`,
          `Reason: ${e.suspendedReason}`,
          `Once you fix https://${e.domain}/.well-known/allotr.json the suspension is lifted at the next daily check (or with "recheck" in the panel).`,
        ]
      : [`${e.domain} was verified again in the Allotr seller directory; the suspension is lifted.`];
    const subject = event === "suspended" ? `Allotr: ${e.domain} suspended` : `Allotr: ${e.domain} verified again`;
    mailer.send({ to, ...noticeEmail("en", { subject, paragraphs, url: `${publicUrl}/app/sellers/directory` }) }).catch((err) => env.log!(`couldn't send the seller directory email: ${(err as Error).message}`));
  };
  // Everything that needs the grant index syncs it first (top-ups, the panel), so this round only keeps it from falling far behind.
  let lastSync = now();
  tick = async () => {
    if (now() - lastSync >= 600) {
      lastSync = now();
      await indexer.sync().catch((e) => env.log!(`grant index error: ${(e as Error).message}`));
    }
    for (const r of await registry.tick()) env.log!(`[${r.account}] ${r.line}`);
    db.auth.purge(now()); // expired authorization requests, codes, sessions, tokens
    await plans?.tick().catch((e) => env.log!(`subscription job error: ${(e as Error).message}`));
    await planPush?.push();
    await subscriptionSweep?.run();
    // Not awaited: slow seller sites must not hold up the money jobs of this round (the directory runs one round at a time itself).
    void sellerDirectory?.recheckDue().catch((e) => env.log!(`seller directory check error: ${(e as Error).message}`));
    void sell?.recheckDue().catch((e) => env.log!(`selling check error: ${(e as Error).message}`));
    if (reputation && now() - lastReputation >= 600) {
      lastReputation = now();
      try {
        reputation.recompute();
      } catch (e) {
        env.log!(`reputation computation error: ${(e as Error).message}`);
      }
    }
  };
  const synced = await indexer.sync();
  const warmed = registry.warm();
  banner = [
    `  mode: hosted (multi-user) · ${accounts.all().length} accounts · ${warmed.length} accounts loaded because they have pending work`,
    `  grant index: ${db.grants.cursor()} grants (${synced} new)`,
    `  OAuth: ${publicUrl}/.well-known/oauth-authorization-server · sign-in: email (${process.env.RESEND_API_KEY ? "Resend" : "written to the console"}), wallet` + (google ? ", Google" : "") + ` · client registration: DCR${cimdEnabled ? " + CIMD" : " (CIMD off)"}`,
    ...(devHeader ? ["  ⚠️ development: the X-Allotr-Account header is accepted too"] : []),
  ];
}

// At startup and every minute: unreconciled checks are reconciled from the chain (expired ones go back to the share or count as
// spent), idle tasks are closed, a buffer unused for a long time is refunded to the user.
// One round at a time: a slow round (directory rechecks, a receipt wait) must not overlap the next one, or jobs that move
// money (sweeps, refunds, charges) could run twice side by side. A round still running when the next is due is skipped.
let ticking = false;
const runTick = async (label: string) => {
  if (ticking) return;
  ticking = true;
  try {
    await tick();
  } catch (e) {
    console.error(`  [Allotr] ${label} job error: ${(e as Error).message}`);
  } finally {
    ticking = false;
  }
};
void runTick("startup");
setInterval(() => void runTick("periodic"), 60_000).unref();

const app = createMcpApp(resolver, approvalOpts, corsOrigins, MODE === "hosted" ? ["authorization", "x-allotr-account"] : [], {
  ratePerMinute: Number(process.env.MCP_RATE_PER_MIN ?? 600), // MCP calls per account per minute
  ...(mcpResolver ? { mcpResolver } : {}),
});
if (authSetup) mountAuth(app, authSetup);
if (panelSetup) {
  mountPanel(app, panelSetup);
  // On one machine the proxy asks over 127.0.0.1; Fly marks everything that came from outside with the client's address
  if (sell) mountSellInternal(app, sell, process.env.SELL_INTERNAL_KEY ?? "", env.log!, (c) => !!SELL_INTERNAL_URL && !!c.req.header("fly-client-ip"));
  if (sellerDirectory && authSetup) mountPublicDirectory(app, sellerDirectory, { clientIp: authSetup.clientIp ?? (() => "unknown"), ...(reputation ? { reputation } : {}) });
  // If the built panel exists (npm run panel:build → apps/web/dist-panel) it's served under /app (the same origin in production).
  const dist = fileURLToPath(new URL("../../web/dist-panel/", import.meta.url));
  if (existsSync(dist)) {
    // The panel asks for wallet signatures: it must never load inside another site's frame (clickjacking). A full CSP isn't
    // set here because wallet connectors load their own scripts and endpoints; framing, sniffing and referrers are locked.
    const https = (process.env.MCP_PUBLIC_URL ?? "").startsWith("https://");
    // One exception: the Safe signing page (/app/safe-sign/) is opened by Safe{Wallet} as a Safe App, i.e. inside
    // app.safe.global's frame, and Safe reads its manifest cross-origin. It holds no session (the cookie isn't sent in a
    // third-party frame anyway) and only asks the Safe to sign the message in its URL, shown on the page.
    const SAFE_SIGN = "/app/safe-sign/";
    const panelHeaders = async (c: Context, next: () => Promise<void>) => {
      await next();
      const safeFile = safeSignShape(c.req.path); // the exact served shapes only: anything else under the prefix is the panel
      if (safeFile) {
        c.header("Content-Security-Policy", "frame-ancestors https://app.safe.global");
        if (safeFile === "manifest") c.header("Access-Control-Allow-Origin", "*");
      } else {
        c.header("Content-Security-Policy", "frame-ancestors 'none'");
        c.header("X-Frame-Options", "DENY");
      }
      c.header("X-Content-Type-Options", "nosniff");
      c.header("Referrer-Policy", "same-origin");
      if (https) c.header("Strict-Transport-Security", "max-age=31536000");
    };
    app.use("/app", panelHeaders);
    app.use("/app/*", panelHeaders);
    app.use("/app/*", serveStatic({ root: relative(process.cwd(), dist), rewriteRequestPath: (p) => p.replace(/^\/app/, "") }));
    // /app/safe-sign/<token>[/] → the page; /app/safe-sign/<token>/manifest.json and /icon.svg → the shared files (the token is
    // the signing request, read by the page itself; see apps/web/src/safe-proof.ts)
    const safeSignFile = (file: string) => serveStatic({ path: relative(process.cwd(), `${dist}safe-sign/${file}`) });
    app.get(`${SAFE_SIGN}:token/manifest.json`, safeSignFile("manifest.json"));
    app.get(`${SAFE_SIGN}:token/icon.svg`, safeSignFile("icon.svg"));
    app.get(`${SAFE_SIGN}:token`, safeSignFile("index.html"));
    app.get(`${SAFE_SIGN}:token/`, safeSignFile("index.html"));
    app.get("/app/*", serveStatic({ path: relative(process.cwd(), `${dist}index.html`) })); // single-page app: unknown paths get index.html
    app.get("/app", (c) => c.redirect("/app/", 302));
  }
}
if (MODE === "hosted") {
  // The panel reaches the budget service (relay) from the same origin: /relay/* → BUDGET_URL. The relay isn't exposed separately.
  // Only the endpoints the panel uses; body and content type are forwarded as is (the relay verifies the signatures).
  // Path → the one method it takes. Per client address a few dozen a minute: each grant/revoke makes the relay read the chain.
  const RELAY_PATHS = new Map([["/spend/grant", "POST"], ["/spend/revoke", "POST"], ["/info", "GET"]]);
  const relayTries = minuteLimiter(30, () => Math.floor(Date.now() / 1000));
  app.all("/relay/*", async (c) => {
    const path = c.req.path.slice("/relay".length);
    const method = RELAY_PATHS.get(path);
    if (!method) return c.json({ error: "unknown relay path" }, 404);
    if (c.req.method !== method) return c.json({ error: `${path} takes ${method}` }, 405);
    if (method === "POST" && relayTries(limitKey(requestIp(c)))) return c.json(apiErrorJson("rate_limited"), 429);
    // A new grant can't be given from a country Allotr isn't available in; revoking one always works.
    if (path === "/spend/grant" && regionGate)
      try {
        regionGate.assert(requestIp(c), authSetup!.sessions.get(getCookie(c, SESSION_COOKIE))?.account);
      } catch (e) {
        if (e instanceof ApiError) return c.json(apiErrorBody(e), e.status as 403);
        throw e;
      }
    const r = await fetch(`${BUDGET}${path}`, {
      method: c.req.method,
      headers: { "content-type": c.req.header("content-type") ?? "application/json" },
      ...(c.req.method === "GET" ? {} : { body: await c.req.text() }),
      signal: AbortSignal.timeout(60_000),
    }).catch(() => null);
    if (!r) return c.json({ error: "couldn't reach the budget service" }, 502);
    return new Response(r.body, { status: r.status, headers: { "content-type": r.headers.get("content-type") ?? "application/json" } });
  });
}

// Disk monitoring: the volume holding the database (/data in production). Threshold MCP_DISK_WARN_PCT (default 70).
const dbDir = dirname(dbPath);
const disk = dbPath === ":memory:" ? undefined : createDiskMonitor({ path: dbDir, warnPct: Number(process.env.MCP_DISK_WARN_PCT ?? 70), log: env.log! });
disk?.start();

// Off-site backup: when R2_* + MCP_OFFSITE_PUBLIC_KEY are given (offsite.ts). A local backup (MCP_BACKUP_DIR) is required.
// A setup error (missing/wrong value) does NOT stop the service: the off-site backup is disabled, a warning is logged and the reason
// shows in /health. Otherwise a single wrong secret would crash MCP at startup and restart it forever (payments and
// the panel would go down too); losing the backup costs a few hours, local backups continue.
let offsiteDisabled: string | undefined;
const offsite = (() => {
  try {
    const cfg = offsiteConfigFromEnv(process.env);
    if (!cfg) return undefined;
    if (!process.env.MCP_BACKUP_DIR) throw new Error("MCP_BACKUP_DIR required");
    if (!isHybridOffsiteKey(cfg.publicKey)) env.log!("⚠ MCP_OFFSITE_PUBLIC_KEY is the old X25519-only key: off-site backups are not post-quantum. Make a new key pair (npm run -s backup:keygen) and replace it.");
    const last = Number(db.storesFor("_global").kv.get("offsite", "last-at") ?? 0);
    return createOffsiteUploader(cfg, last ? { lastAt: new Date(last) } : {});
  } catch (e) {
    offsiteDisabled = (e as Error).message.slice(0, 200);
    env.log!(`⚠ off-site backup OFF (setup error): ${offsiteDisabled}`);
    return undefined;
  }
})();

// An overdue off-machine backup is emailed to the admins: the usual gap is MCP_OFFSITE_HOURS plus one local backup round, so two
// missed rounds on top of that means uploads are failing. A setup error (backup off) is reported once.
if (adminNotify) {
  const notify = adminNotify;
  if (offsite) {
    const maxAgeMs = (Number(process.env.MCP_OFFSITE_HOURS ?? 24) + 2 * Number(process.env.MCP_BACKUP_HOURS ?? 6) + 1) * 3600_000;
    const stale = createStaleAlert({
      label: "off-machine backup", maxAgeMs, startedAt, notify,
      lastAt: () => {
        const at = offsite.status().lastAt;
        return at ? Date.parse(at) : null;
      },
      detail: () => offsite.status().error,
    });
    setInterval(() => stale.tick(), 10 * 60_000).unref();
  } else if (offsiteDisabled) {
    const reason = offsiteDisabled;
    setTimeout(() => notify("Allotr: off-machine backup is off", `The off-machine backup couldn't be set up, so only the backups on the same volume exist. Reason: ${reason}`), 60_000).unref();
  }
}

// Backup: if MCP_BACKUP_DIR is given, every MCP_BACKUP_HOURS hours (default 6), gzipped; the newest MCP_BACKUP_KEEP copies
// (default 28) and at most MCP_BACKUP_MAX_PCT (default 40) of the disk in total; the newest 4 copies always stay.
if (process.env.MCP_BACKUP_DIR) {
  const backupDir = process.env.MCP_BACKUP_DIR;
  const maxPct = Number(process.env.MCP_BACKUP_MAX_PCT ?? 40);
  scheduleBackups({
    backup: (out) => vacuumIntoInWorker(dbPath, out), dir: backupDir, keep: Number(process.env.MCP_BACKUP_KEEP ?? 28),
    maxBytes: () => {
      try {
        return Math.floor((diskUsage(dbDir).total * maxPct) / 100);
      } catch {
        return undefined; // if it can't be measured, only the count limit
      }
    },
    everySeconds: Number(process.env.MCP_BACKUP_HOURS ?? 6) * 3600, log: env.log!,
    // Off-site copy (R2): after the local backup, if MCP_OFFSITE_HOURS (default 24) have passed since the last upload.
    // On failure it's retried at the next local backup (6 h). The last upload time is persistent (so a restart doesn't
    // upload again and again).
    ...(offsite && {
      after: async (path: string) => {
        const kv = db.storesFor("_global").kv;
        const last = Number(kv.get("offsite", "last-at") ?? 0);
        if (Date.now() - last < Number(process.env.MCP_OFFSITE_HOURS ?? 24) * 3600_000) return;
        try {
          const object = await offsite.upload(path);
          kv.set("offsite", "last-at", String(Date.now()));
          env.log!(`off-site backup uploaded: ${object}`);
        } catch (e) {
          env.log!(`⚠ couldn't upload the off-site backup (will retry at the next backup): ${(e as Error).message}`);
        }
      },
    }),
  });
}

// Access log for diagnosis (off by default): with MCP_ACCESS_LOG=1 every request (except health and panel files) is logged with its path,
// status and client name. The query string isn't logged (may contain code/state). We found the claude.ai connection issue with this.
const accessLog = process.env.MCP_ACCESS_LOG === "1";
// facilitator.allotr.xyz (FACILITATOR_PUBLIC_HOST) → the internal facilitator (FACILITATOR_INTERNAL_URL): see facilitator-proxy.ts
const proxiedIp = (req: Request) => {
  if (TRUST_PROXY === "fly") return req.headers.get("fly-client-ip") ?? "unknown";
  if (TRUST_PROXY === "xff") return req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() || "unknown";
  return "direct"; // no proxy (local): all clients count as one IP
};
const facProxy = process.env.FACILITATOR_PUBLIC_HOST
  ? facilitatorProxy({ host: process.env.FACILITATOR_PUBLIC_HOST, target: process.env.FACILITATOR_INTERNAL_URL ?? "http://127.0.0.1:4020", clientIp: proxiedIp })
  : null;
// *.<sell domain> → the sell proxy on this machine (selling without code)
const selling = sell && SELL_INTERNAL_URL ? sellProxy({ domain: new URL(sell.base).hostname, target: SELL_INTERNAL_URL, ours: process.env, clientIp: proxiedIp }) : null;
// demo.allotr.xyz (DEMO_PUBLIC_HOST) → the sample paid API (DEMO_INTERNAL_URL), a verified seller in the directory
const demo = process.env.DEMO_PUBLIC_HOST
  ? demoProxy({ host: process.env.DEMO_PUBLIC_HOST, target: process.env.DEMO_INTERNAL_URL ?? "http://127.0.0.1:4021" })
  : null;
// GET /status (hosted): up/down of the services, for the website's footer (status.ts). Answered on the app's own host only.
const status = MODE === "hosted"
  ? createStatus({
      checks: {
        app: async () => true,
        facilitator: healthCheck(`${(process.env.FACILITATOR_INTERNAL_URL ?? "http://127.0.0.1:4020").replace(/\/+$/, "")}/health`),
        relay: healthCheck(`${BUDGET.replace(/\/+$/, "")}/health`),
      },
    })
  : null;
const fetchWithLog: typeof app.fetch = async (req, ...rest) => {
  const proxied = facProxy?.(req) ?? demo?.(req) ?? selling?.(req);
  if (proxied) return proxied;
  if (status && req.method === "GET" && new URL(req.url).pathname === "/status") return status.response();
  // Disk status is added to /health; `ok` doesn't change (a full disk isn't fixed by a restart, Fly shouldn't cycle the machine).
  if (disk && req.method === "GET" && new URL(req.url).pathname === "/health")
    return Response.json({ ok: true, disk: disk.status(), gasPrice: gasGate.status(), ...(subscriptionSweep && { subscriptionSweep: subscriptionSweep.status() }), ...(offsite ? { offsiteBackup: offsite.status() } : offsiteDisabled ? { offsiteBackup: { disabled: offsiteDisabled } } : {}) });
  const res = await app.fetch(req, ...rest);
  if (accessLog) {
    const u = new URL(req.url);
    if (u.pathname !== "/health" && !u.pathname.startsWith("/app/assets"))
      console.log(`  [access] ${req.method} ${u.pathname} → ${res.status} · ua=${(req.headers.get("user-agent") ?? "-").slice(0, 80)} · bearer=${req.headers.get("authorization") ? "yes" : "no"}`);
  }
  return res;
};
const server = serve({ fetch: fetchWithLog, port, hostname: HOST }, () => {
  console.log(`\nAllotr MCP server → http://${HOST}:${port}/mcp`);
  for (const line of banner) console.log(line);
  console.log(`  database: ${dbPath}`);
  console.log(`  paid API: ${API}`);
  // In hosted mode the address clients connect to is the public one (MCP_PUBLIC_URL), not the internal one.
  const connectUrl = MODE === "hosted" && process.env.MCP_PUBLIC_URL ? process.env.MCP_PUBLIC_URL.replace(/\/+$/, "") : `http://127.0.0.1:${port}`;
  console.log(`  Claude Code: claude mcp add --transport http allotr ${connectUrl}/mcp\n`);
});

// Graceful shutdown (Fly sends SIGTERM on redeploy): stop accepting connections, finish ongoing requests, close the database.
// Unreconciled checks are persistent anyway; they're reconciled from the chain at startup.
let stopping = false;
for (const sig of ["SIGTERM", "SIGINT"] as const)
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    console.log(`  [Allotr] ${sig}: shutting down…`);
    const force = setTimeout(() => process.exit(0), 10_000);
    force.unref();
    server.close(() => {
      db.close();
      process.exit(0);
    });
  });

// Moves the previous version's JSON files (settings, grant credit) into the database once; the file becomes ".migrated".
function migrateJsonFiles(kv: KvStore) {
  const move = (name: string, ns: string, toValue: (v: unknown) => string) => {
    const file = new URL(name, dataDir);
    if (!existsSync(file)) return;
    const all = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    for (const [key, v] of Object.entries(all)) if (kv.get(ns, key) === undefined) kv.set(ns, key, toValue(v));
    renameSync(file, new URL(`${name}.migrated`, dataDir));
    console.log(`  [Allotr] ${name} migrated to the database`);
  };
  move("mcp-credit.json", "credit", (v) => String(v));
  move("mcp-settings.json", "settings", (v) => JSON.stringify(v));
}
