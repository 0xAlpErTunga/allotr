// Tenant runtime: an account's tools, spending wallet, ledgers and funding.
//
// Local mode (single user, the "local" account) and hosted mode (multi-user) use the SAME factory; the only difference
// is where the signing orchestrator key and the root budget come from:
//   local  : the orchestrator key in .env + a single grant file (or the old delegation file)
//   hosted : the account's encrypted orchestrator key + all grants the linked wallets gave this orchestrator
// Tenants are isolated from each other: each uses its own stores (`account` column), its own spending wallet
// (orchestrator address) and its own tool instance; only the read-only chain client and the grant index are shared.

import { formatUnits, type Address, type LocalAccount } from "viem";
import { createSpendingWallet, type AuthorizationChecker, type Policy, type SettlementVerifier } from "@allotrxyz/client";
import { gatewayRelay, relayFeeSource, spendRelayRefunder, spendRelayTopUpper } from "@allotrxyz/spend-controller";
import { AllocationBook } from "./book.ts";
import { ApprovalQueue } from "./approvals.ts";
import { GatewayPurse, type PurseDeps } from "./gateway.ts";
import { AnomalyMonitor } from "./anomaly.ts";
import { LotCredit, type CreditStore } from "./credit.ts";
import { GrantFunding, type BufferCapRule, type ExtraWithdrawal, type FundingGrant, type GrantIndexer, type GrantOps, type RefundQuote, type ResolvedOp, type TransferCheck } from "./funding.ts";
import { SettingsStore, type McpSettings } from "./settings.ts";
import type { McpDatabase, McpStores } from "./sqlite.ts";
import type { HistoryStore, KvStore } from "./store.ts";
import type { AccountService } from "./accounts.ts";
import { createTools, type PayGate, type Tools } from "./tools.ts";
import type { DirectorySource } from "./directory.ts";
import type { KeptAnswers } from "./kept-answers.ts";
import type { BazaarSource } from "./bazaar.ts";
import type { SellerSearch } from "./search/service.ts";
import type { AccountRegion } from "./regions.ts";
import type { GatewayApi, SanctionsCheck } from "@allotrxyz/shared";

/** USDC in an agent wallet that is worth nobody's attention (0.01): sending it costs the sender next to nothing. */
export const DUST = 10_000n;

/** Settings and chain access shared by all tenants. */
export type TenantEnv = {
  apiBase: string;
  budgetUrl: string; // top-up/refund relay
  policy: Policy;
  bufferCap: BufferCapRule; // buffer cap = a share of the grants' daily limit, [min, max]
  minTopUp?: bigint; // minimum per top-up (default 1 USDC)
  maxTopUp: bigint; // maximum per top-up (also covers a single payment larger than the buffer; same as the relay's limit)
  bufferDefaults: McpSettings;
  maxTaskBudget: bigint;
  maxActiveTasks: number;
  maxAgentsPerTask?: number; // sub-agent names per task (default 50)
  idleRefundSeconds: number;
  extraCooldownSeconds?: number;
  approvalThresholdPct: number;
  panelUrl: string;
  balanceOf: (a: Address) => Promise<bigint>;
  availableToTopUp: (grantId: bigint) => Promise<bigint>;
  grantDailyLimit?: (grantId: bigint) => Promise<bigint>; // the grant's daily limit (from the chain; for the buffer cap)
  /** What a grant owner's wallet can pay: min(USDC balance, allowance to the SpendController). Top-ups are clipped to it. */
  ownerFunds?: (owner: Address) => Promise<bigint>;
  /** Did an expected USDC transfer happen? (funding.ts: settles relay calls whose outcome wasn't known) */
  confirmTransfer?: (t: TransferCheck) => Promise<boolean | null>;
  isAuthorizationUsed?: AuthorizationChecker;
  verifySettlement?: SettlementVerifier;
  answers?: KeptAnswers; // paid answers too long to show, and files, kept for a day
  directory?: DirectorySource; // verified seller directory (list_services search, paid_fetch info line)
  bazaar?: BazaarSource; // x402 Bazaar discovery (list_services with a query)
  search?: SellerSearch; // our own search over the whole catalogs
  /** Pro gate per account (subscriptions.ts `allows`); without it everything is allowed. */
  proAllowed?: (account: string) => boolean;
  /** Extra headers for a request of this account to a seller (selling without code: which of our accounts is asking, sell-proxy/caller.ts). */
  sellerHeaders?: (account: string, url: URL) => Record<string, string>;
  region?: (account: string) => AccountRegion; // country rule per account (regions.ts)
  sanctioned?: SanctionsCheck; // addresses on the sanctions list are never paid
  signer?: (s: LocalAccount) => LocalAccount; // every agent's signer goes through here: what it signs is written down (guard-store.ts)
  gate?: (account: string) => PayGate; // the security engine and the closed sellers (guard.ts)
  /** Tiny payments through Circle Gateway (gateway.ts): Circle's API and the chain read behind it. `offered`: may users turn it on? */
  gateway?: { offered: boolean } & Pick<PurseDeps, "network" | "circle" | "withdrawalLanded" | "wait"> & Pick<GatewayApi, "transferByNonce">;
  /** Gas price gate: while it says defer, background top-ups and the idle refund wait (the relay pays their gas). */
  gasGate?: { defer(): Promise<boolean> };
  fetch?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
};

/** Root budget source. `creditsItself`: the top-up writes the credit itself (funding split across grants, lots). */
export type Funding = {
  key: string; // "which source" in history records
  name: string;
  available?: () => Promise<bigint>;
  dailyLimit?: () => Promise<bigint>; // total daily limit of usable grants (for the buffer cap)
  topUp: (amount: bigint) => Promise<{ txHash: string; via?: string; amount?: bigint; fee?: bigint }>;
  refund: (amount: bigint, agreedFee?: bigint) => Promise<{ txHash: string; amount?: bigint; fee?: bigint }>;
  /** What a refund would pay in fees right now (funding.ts). */
  refundQuote?: () => Promise<RefundQuote | null>;
  credit: CreditStore;
  creditsItself: boolean;
  /** The newest grant money came from; the relay looks the agent up by it (Circle Gateway deposits and withdrawals). */
  lastGrant?: () => bigint | undefined;
  /** Top-ups/refunds whose outcome isn't known yet (funding.ts "Open operations"); the tenant stays loaded while there are any. */
  openOps?: () => number;
  /** Settles them from the chain; returns log lines. */
  resolveOpen?: () => Promise<string[]>;
  /**
   * Money in the agent wallet no lot covers: `grantOf` names one of a wallet's grants to this agent (where the relay may send
   * it), `withdrawExtra` sends it there without touching the credit (funding.ts).
   */
  grantOf?: (wallet: Address) => Promise<FundingGrant | undefined>;
  withdrawExtra?: (grant: FundingGrant, amount: bigint) => Promise<ExtraWithdrawal>;
};

/**
 * The parts of a GrantFunding that are the same for the local grant and the hosted account: owner-wallet clipping, the one-time
 * usage fee, open-operation tracking in the account's own store, and history rows for operations settled later.
 */
export function fundingExtras(
  env: Pick<TenantEnv, "ownerFunds" | "confirmTransfer" | "now" | "log">,
  o: { agent: Address; kv: KvStore; history: HistoryStore; source: string; fees: { get(): Promise<{ basis: string } | null>; owed(): Promise<bigint> } },
) {
  const now = env.now ?? (() => Math.floor(Date.now() / 1000));
  const ops: Pick<GrantOps, "ownerFunds" | "confirm" | "flatFee"> = {
    ...(env.ownerFunds ? { ownerFunds: env.ownerFunds } : {}),
    ...(env.confirmTransfer ? { confirm: env.confirmTransfer } : {}),
    // Usage tariff: the fee of a top-up is the accumulated debt, whatever the amount (paid once, by the first top-up)
    flatFee: async () => {
      const f = await o.fees.get();
      return !f ? 0n : f.basis === "spent" ? o.fees.owed() : null;
    },
  };
  const onResolved = (r: ResolvedOp) => {
    const tx = r.txHash ?? "unknown";
    // A withdrawal of money no lot covered, confirmed later: the same row, cooldown and cleared mark as one confirmed at once
    // (tools.ts withdrawExtra)
    if (r.extra) {
      o.history.add({ kind: "refund", at: now(), amount: r.amount, tx, ...(r.fee ? { fee: r.fee } : {}), source: "extra" });
      o.kv.set("refund", "extra-last", String(now()));
      o.kv.delete("surplus", "reported");
    } else if (r.kind === "topup") o.history.add({ kind: "topup", at: now(), amount: r.amount, tx, ...(r.fee ? { fee: r.fee } : {}), source: o.source });
    else o.history.add({ kind: "refund", at: now(), amount: r.amount, tx, ...(r.fee ? { fee: r.fee } : {}), source: o.source });
  };
  // Transfers this account already counted (its history rows from a while before the operation on) are never taken for the
  // transfer of an operation whose signed nonce isn't known
  const knownTxs = (since: number) => o.history.list({ from: since - 3600, limit: 1000 }).flatMap((r) => (r.tx ? [r.tx] : []));
  return { ops, agent: o.agent, kv: o.kv, onResolved, knownTxs, ...(env.now ? { now: env.now } : {}) };
}

export type Tenant = {
  account: string;
  orchestrator: Address;
  tools: Tools;
  funding: Funding;
  /** Addresses that can sign approvals/settings (locally the grant owner; hosted, all wallets linked to the account). */
  signers: () => Address[];
  /** Money on its way or work that decides where money is: the account can't be deleted now. */
  moving: () => boolean;
  /** The agent's money that a refund would still bring back: from the wallet's credit and from Circle Gateway. */
  held: () => { credit: bigint; gateway: bigint };
  /**
   * The money that has to be taken out before the account can be deleted, for a wallet balance read just now; 0 = nothing keeps it.
   * Anyone can send money to the agent's address, so what no grant covers counts only while the user can take it out: once that has
   * been done, more of it arriving doesn't keep an account from being deleted.
   */
  toTakeOut: (inWallet: bigint) => bigint;
  /** Can it be evicted from memory: no open task, unreconciled check, in-flight payment or credit awaiting a refund. */
  quiescent: () => boolean;
  /** Work that must stay in memory: an open task, an unreconciled check, a payment/top-up/refund in progress (credit alone isn't). */
  busy: () => boolean;
};

export function createTenant(env: TenantEnv, o: {
  account: string;
  stores: Omit<McpStores, "close">;
  signer: LocalAccount;
  funding: Funding;
  signers: () => Address[];
  settingsKey: string;
}): Tenant {
  const now = env.now ?? (() => Math.floor(Date.now() / 1000));
  const log = env.log ?? (() => {});
  const { stores, funding } = o;
  const settings = new SettingsStore({ approvalPct: env.approvalThresholdPct, ...env.bufferDefaults }, { kv: stores.kv, key: o.settingsKey });

  const spendingWallet = createSpendingWallet({
    balanceOf: () => env.balanceOf(o.signer.address),
    topUp: funding.topUp,
    threshold: env.bufferDefaults.refillBelow, // createTools applies the saved setting at startup
    target: env.bufferDefaults.target,
    maxTopUp: env.maxTopUp,
    ...(funding.available ? { maxAvailable: funding.available } : {}),
    onBackgroundError: (e) => log(`[${o.account}] background top-up failed: ${e.message}`),
    ...(env.gasGate ? { deferBackground: () => env.gasGate!.defer() } : {}),
    onTopUp: ({ amount, txHash, fee }) => {
      if (!funding.creditsItself) funding.credit.add(amount);
      stores.history.add({ kind: "topup", at: now(), amount, tx: txHash, source: funding.key, ...(fee ? { fee } : {}) });
      log(`[${o.account}] top-up +${formatUnits(amount, 6)} USDC${fee ? ` (fee ${formatUnits(fee, 6)})` : ""} (${txHash})`);
    },
    refund: funding.refund, // only to the grant owner(s)
  });

  const gw = env.gateway && funding.lastGrant && env.confirmTransfer ? env.gateway : undefined;
  const purse = gw && new GatewayPurse({
    network: gw.network, circle: gw.circle, withdrawalLanded: gw.withdrawalLanded, ...(gw.wait ? { wait: gw.wait } : {}), signer: o.signer, kv: stores.kv,
    relay: gatewayRelay({ url: env.budgetUrl, ...(env.fetch ? { fetch: env.fetch } : {}) }),
    grantId: funding.lastGrant!,
    depositLanded: ({ to, amount, nonce, since, until }) =>
      env.confirmTransfer!({ from: o.signer.address, to, amount, since, until, auth: { via: "usdc", signer: o.signer.address, nonce, validUntil: until } }),
    ...(env.now ? { now: env.now } : {}), log: (l) => log(l.startsWith("!!!") ? `!!! [${o.account}]${l.slice(3)}` : `[${o.account}] ${l}`),
  });

  // Runs with every reconciliation round (the minute job, check_budget, before a refund): settles top-ups/refunds left open, and
  // once per load compares the wallet with the credit. Money in the wallet that no lot covers is never refunded automatically
  // (it may be someone else's), so it's only reported, once per amount.
  let surplusChecked = false;
  const periodic = async () => {
    for (const line of (await funding.resolveOpen?.()) ?? []) log(`[${o.account}] ${line}`);
    if (purse) {
      if (purse.unsettled()) await purse.settle();
      // Turned off: what is at Circle comes back to the wallet
      if (!(gw!.offered && settings.get().gateway) && purse.recallDue() && !tools.refunding()) await purse.recall();
    }
    if (surplusChecked || !funding.creditsItself || spendingWallet.active() || funding.openOps?.() || purse?.unsettled() || purse?.busy()) return;
    surplusChecked = true;
    const credit = tools.walletCredit();
    const balance = await env.balanceOf(o.signer.address).catch(() => null);
    if (spendingWallet.active() || purse?.busy() || balance === null) return void (surplusChecked = false);
    const surplus = balance > credit ? balance - credit : 0n;
    if (surplus > DUST && stores.kv.get("surplus", "reported") !== surplus.toString())
      log(`!!! [${o.account}] agent wallet ${o.signer.address} holds ${formatUnits(balance, 6)} USDC but the credit from grants is ${formatUnits(credit, 6)}: ${formatUnits(surplus, 6)} USDC isn't covered by any lot (not refunded automatically; review it)`);
    if (surplus > DUST) stores.kv.set("surplus", "reported", surplus.toString());
    else if (stores.kv.get("surplus", "reported") !== undefined) stores.kv.delete("surplus", "reported");
  };

  const book = new AllocationBook({ maxTaskBudget: env.maxTaskBudget, maxActiveTasks: env.maxActiveTasks, maxAgentsPerTask: env.maxAgentsPerTask, store: stores.book });
  const tools = createTools({
    book,
    approvals: new ApprovalQueue({ store: stores.approvals }),
    anomalies: new AnomalyMonitor({ store: stores.anomalies }),
    stores: { pending: stores.pending, history: stores.history, kv: stores.kv, ledger: stores.ledger, blocklist: stores.blocklist, together: stores.together },
    source: funding.key,
    periodic,
    ...(funding.grantOf && funding.withdrawExtra && funding.creditsItself
      ? { extra: { grantOf: funding.grantOf, withdraw: funding.withdrawExtra, openOps: () => funding.openOps?.() ?? 0 } }
      : {}),
    ...(purse ? { gateway: { purse, offered: gw!.offered, network: gw!.network, transferByNonce: gw!.transferByNonce } } : {}),
    apiBase: env.apiBase,
    signer: o.signer,
    policy: env.policy,
    spendingWallet,
    settings,
    bufferCap: { ...env.bufferCap, ...(funding.dailyLimit ? { dailyLimit: funding.dailyLimit } : {}) },
    ...(env.minTopUp !== undefined ? { minTopUp: env.minTopUp } : {}),
    maxTopUp: env.maxTopUp,
    ...(env.isAuthorizationUsed ? { isAuthorizationUsed: env.isAuthorizationUsed } : {}),
    ...(env.verifySettlement ? { verifySettlement: env.verifySettlement } : {}),
    credit: funding.credit,
    approvalThresholdPct: env.approvalThresholdPct,
    panelUrl: env.panelUrl,
    idleRefundSeconds: env.idleRefundSeconds,
    ...(env.gasGate ? { deferIdleRefund: () => env.gasGate!.defer() } : {}),
    ...(env.extraCooldownSeconds !== undefined ? { extraCooldownSeconds: env.extraCooldownSeconds } : {}),
    ...(funding.refundQuote ? { refundQuote: funding.refundQuote } : {}),
    ...(env.answers ? { answers: env.answers.for(o.account) } : {}),
    ...(env.directory ? { directory: env.directory } : {}),
    ...(env.bazaar ? { bazaar: env.bazaar } : {}),
    ...(env.search ? { search: {
      find: (q: string) => env.search!.find(q, o.account),
      ...(env.search.about ? { about: (url: string, payTo: string) => env.search!.about!(url, payTo) } : {}),
      ...(env.search.again ? { again: (l: { url: string; method: string }) => env.search!.again!(l, o.account) } : {}),
    } } : {}),
    ...(env.proAllowed ? { pro: () => env.proAllowed!(o.account) } : {}),
    sellerHeaders: (url) => env.sellerHeaders?.(o.account, url) ?? {}, // read at call time: set up after the first accounts may be loaded
    ...(env.region ? { region: () => env.region!(o.account) } : {}),
    ...(env.sanctioned ? { sanctioned: env.sanctioned } : {}),
    ...(env.gate ? { gate: env.gate(o.account) } : {}),
    ...(env.fetch ? { fetch: env.fetch } : {}),
    ...(env.now ? { now: env.now } : {}),
  });

  const moving = () =>
    book.tasks().length > 0 || tools.walletChecks() > 0 || spendingWallet.active() || tools.refunding() || !!funding.openOps?.() || !!purse?.busy() || !!purse?.unsettled();
  const busy = () => moving() || stores.pending.load().size > 0;
  const held = () => ({ credit: tools.walletCredit(), gateway: purse?.recallable() ?? 0n });
  const toTakeOut = (inWallet: bigint) => {
    const { credit, gateway } = held();
    const granted = inWallet < credit ? inWallet : credit;
    const blocks = gateway > 0n || granted > DUST || (inWallet - granted > DUST && !tools.extraTaken());
    return blocks ? inWallet + gateway : 0n;
  };
  return {
    account: o.account,
    orchestrator: o.signer.address,
    tools,
    funding,
    signers: o.signers,
    moving,
    held,
    toTakeOut,
    quiescent: () => !busy() && held().credit === 0n && held().gateway === 0n,
    busy,
  };
}

export const lastGrantOf = (credit: LotCredit): bigint | undefined => {
  const g = credit.lots().at(-1)?.grant;
  return g?.startsWith("spend:") ? BigInt(g.slice("spend:".length)) : undefined;
};

/** An account's funding in hosted mode: all grants the linked wallets gave the account's orchestrator. */
export function accountFunding(env: TenantEnv, o: {
  stores: Omit<McpStores, "close">;
  orchestrator: LocalAccount;
  wallets: () => Address[];
  indexer: GrantIndexer;
}): Funding {
  const now = env.now ?? (() => Math.floor(Date.now() / 1000));
  const credit = new LotCredit(o.stores.kv);
  const relay = (id: bigint) => ({ url: env.budgetUrl, grantId: id, agent: o.orchestrator, ...(env.fetch ? { fetch: env.fetch } : {}) });
  // The relay fee tariff from a single source (so /info isn't read on every top-up); the fee comes out of the grant with the amount.
  const fees = relayFeeSource({ url: env.budgetUrl, agent: o.orchestrator.address, ...(env.fetch ? { fetch: env.fetch } : {}) });
  const extras = fundingExtras(env, { agent: o.orchestrator.address, kv: o.stores.kv, history: o.stores.history, source: "grants", fees });
  const funding = new GrantFunding({
    credit,
    grants: async () => {
      await o.indexer.sync();
      await o.indexer.refresh(o.orchestrator.address, now()).catch(() => 0); // don't try to top up from a revoked grant
      return o.indexer.grantsFor(o.orchestrator.address, o.wallets(), now());
    },
    ops: {
      available: env.availableToTopUp,
      ...(env.grantDailyLimit ? { dailyLimit: env.grantDailyLimit } : {}),
      net: (gross) => fees.net(gross),
      topUp: (g, amount) => spendRelayTopUpper({ ...relay(g.id), fees })(amount),
      refund: (g, amount, fee) => spendRelayRefunder({ ...relay(g.id), owner: g.owner })(amount, fee),
      refundFee: (max) => fees.refundFee(undefined, max),
      feePaid: (f) => fees.recordPaid(f),
      ...extras.ops,
    },
    agent: extras.agent, kv: extras.kv, onResolved: extras.onResolved, knownTxs: extras.knownTxs, ...(extras.now ? { now: extras.now } : {}),
    ...(env.log ? { log: env.log } : {}),
  });
  return {
    key: "grants",
    name: "linked wallets' grants",
    available: () => funding.available(),
    dailyLimit: () => funding.dailyLimit(),
    topUp: (a) => funding.topUp(a),
    refund: (a, agreedFee) => funding.refund(a, agreedFee),
    refundQuote: () => funding.refundQuote(),
    credit,
    creditsItself: true,
    lastGrant: () => lastGrantOf(credit),
    openOps: () => funding.openOps().length,
    resolveOpen: () => funding.resolveOpen(),
    // Only a wallet linked to the account, and only a grant it gave this account's orchestrator
    grantOf: async (wallet) => {
      if (!o.wallets().some((w) => w.toLowerCase() === wallet.toLowerCase())) return undefined;
      await o.indexer.sync().catch(() => 0); // a grant made a moment ago is included; unreachable chain = the index as it is
      return o.indexer.grantsOf(o.orchestrator.address, wallet, now())[0];
    },
    withdrawExtra: (g, amount) => funding.withdrawExtra(g, amount),
  };
}

/**
 * Hosted mode: one tenant per account, set up on first use. Unused tenants with no work left are evicted
 * from memory (their state is in the database anyway). At startup accounts with work left (an unreconciled check or credit
 * awaiting a refund, a top-up/refund whose outcome isn't known) are loaded so idle refunds and reconciliation keep working after a server restart.
 */
/** Past the loaded-tenant cap, only tenants untouched for this long can be dropped (relay calls time out after 60 s). */
const CAP_EVICT_IDLE_SECONDS = 300;
const DUE_BATCH = 500;
const DAY_SECONDS = 86_400;

export class TenantRegistry {
  readonly #env: TenantEnv;
  readonly #db: McpDatabase;
  readonly #accounts: AccountService;
  readonly #indexer: GrantIndexer;
  readonly #evictAfter: number;
  readonly #tenants = new Map<string, { tenant: Tenant; usedAt: number }>();
  readonly #maxLoaded: number;
  #lastDueScan: number;
  #dueCursor = ""; // the last account id the idle-refund scan looked at
  readonly #dueTried = new Map<string, number>(); // account → when the scan last loaded it for an idle refund

  constructor(o: { env: TenantEnv; db: McpDatabase; accounts: AccountService; indexer: GrantIndexer; evictAfterSeconds?: number; maxLoaded?: number }) {
    this.#env = o.env;
    this.#db = o.db;
    this.#accounts = o.accounts;
    this.#indexer = o.indexer;
    this.#evictAfter = o.evictAfterSeconds ?? 15 * 60;
    this.#maxLoaded = o.maxLoaded ?? 5000;
    this.#lastDueScan = this.#now(); // warm() at startup already loads every account with credit
  }

  #now() {
    return (this.#env.now ?? (() => Math.floor(Date.now() / 1000)))();
  }

  /** The account's tenant (set up if missing). Error if the account doesn't exist. */
  get(accountId: string): Tenant {
    const hit = this.#tenants.get(accountId);
    if (hit) {
      hit.usedAt = this.#now();
      return hit.tenant;
    }
    if (!this.#accounts.get(accountId)) throw new Error(`no such account: ${accountId}`);
    const stores = this.#db.storesFor(accountId);
    const signer = this.#accounts.orchestratorSigner(accountId);
    const orchestrator = this.#env.signer?.(signer) ?? signer;
    const wallets = () => this.#accounts.wallets(accountId);
    const tenant = createTenant(this.#env, {
      account: accountId,
      stores,
      signer: orchestrator,
      funding: accountFunding(this.#env, { stores, orchestrator, wallets, indexer: this.#indexer }),
      signers: wallets,
      settingsKey: "account",
    });
    this.#tenants.set(accountId, { tenant, usedAt: this.#now() });
    return tenant;
  }

  /** Forgets a loaded tenant (a deleted account). */
  drop(accountId: string): void {
    this.#tenants.delete(accountId);
  }

  loaded(): string[] {
    return [...this.#tenants.keys()];
  }

  /** At startup: loads accounts with work left. */
  warm(): string[] {
    const out: string[] = [];
    for (const a of this.#accounts.all()) {
      const s = this.#db.storesFor(a.id);
      const hasCredit = new LotCredit(s.kv).get() > 0n;
      // An open top-up/refund (funding.ts) has to be settled from the chain even if nothing else is left
      if (!hasCredit && !s.pending.load().size && !s.book.load().tasks.length && !s.kv.keys("open-ops").length) continue;
      try {
        this.get(a.id);
        out.push(a.id);
      } catch (e) {
        console.error(`  [Allotr] !!! account ${a.id} can't be loaded: ${(e as Error).message}`); // the others still can
      }
    }
    return out;
  }

  /** Periodic job: reconciliation + idle jobs in every loaded tenant; then evicts those with no work left from memory. */
  async tick(): Promise<{ account: string; line: string }[]> {
    const out: { account: string; line: string }[] = [];
    for (const [account, { tenant }] of this.#tenants) {
      try {
        const r = await tenant.tools.reconcile();
        if (r.released || r.settled) out.push({ account, line: `reconciliation: +${formatUnits(r.released, 6)} returned to shares, ${formatUnits(r.settled, 6)} spent` });
        const idle = await tenant.tools.idleTick();
        if (idle) out.push({ account, line: `idle: ${idle}` });
      } catch (e) {
        out.push({ account, line: `periodic job error: ${(e as Error).message}` });
      }
    }
    const now = this.#now();
    for (const [account, e] of this.#tenants) if (now - e.usedAt >= this.#evictAfter && e.tenant.quiescent()) this.#tenants.delete(account);
    // Accounts that keep a buffer stay loaded (their idle refund runs here). Past the cap, the least recently used ones without
    // work in flight are dropped; the hourly scan below loads them back when their idle refund comes due.
    if (this.#tenants.size > this.#maxLoaded) {
      // Also untouched for a while: a request that just took the tenant may still be awaiting something busy() can't see
      // (a signature check, a settings write), and a second copy of the same account must never run beside it.
      const idle = [...this.#tenants].filter(([, e]) => now - e.usedAt >= CAP_EVICT_IDLE_SECONDS && !e.tenant.busy()).sort((a, b) => a[1].usedAt - b[1].usedAt);
      for (const [account] of idle.slice(0, this.#tenants.size - this.#maxLoaded)) this.#tenants.delete(account);
    }
    if (now - this.#lastDueScan >= 3600) {
      this.#lastDueScan = now;
      for (const id of this.dueIdleRefunds(now)) (this.#dueTried.set(id, now), this.get(id));
    }
    return out;
  }

  /**
   * Accounts not in memory whose buffer has waited past the idle-refund time (their refund runs in the next round). At most
   * `DUE_BATCH` per hour, round robin by account id, and an account tried in the last day is skipped: an account whose refund
   * can't finish (dust, an empty wallet) must not keep the ones after it waiting forever.
   */
  dueIdleRefunds(now: number): string[] {
    const idle = this.#env.idleRefundSeconds;
    if (!idle) return [];
    for (const [a, t] of this.#dueTried) if (now - t >= DAY_SECONDS) this.#dueTried.delete(a);
    const out: string[] = [];
    const seen = new Set<string>();
    scan: for (let wrapped = false; out.length < DUE_BATCH; ) {
      const ids = this.#db.idleCreditAccounts(now - idle, this.#dueCursor, DUE_BATCH);
      for (const id of ids) {
        if (seen.has(id)) break scan; // went all the way round
        seen.add(id);
        this.#dueCursor = id;
        if (this.#tenants.has(id) || this.#dueTried.has(id)) continue;
        if (new LotCredit(this.#db.storesFor(id).kv).get() <= 0n) continue;
        out.push(id);
        if (out.length >= DUE_BATCH) break;
      }
      if (ids.length < DUE_BATCH) {
        if (wrapped) break;
        wrapped = true;
        this.#dueCursor = ""; // end of the list: start over from the first account once
      }
    }
    // Loaded past the cap on purpose: a refund empties the credit, so the next rounds evict them again.
    return out;
  }
}
