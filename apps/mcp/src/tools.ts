// Logic of the MCP tools (MCP-independent; tests call this directly).
//
//   start_task      task and total budget (can't exceed the server's cap); returns the task number
//                   Several tasks can be open at once (different sessions): the other tools take task_id;
//                   if omitted and only one task is open that one is used, otherwise an error (so sessions don't mix).
//   check_budget    task budget, allocated/spent, sub-agent shares, spending wallet
//   allocate_budget give a sub-agent a share (can't exceed the unallocated part)
//   release_budget  take a sub-agent's unspent share back to the pool
//   list_services   paid service catalog (with prices)
//   paid_fetch      call a paid service on behalf of a sub-agent; the share is checked BEFORE the payment is signed
//   read_answer     the rest of a long answer that was paid for (free)
//   end_task        close the task (optionally: refund the remaining money to the user)
//
// Before every payment, in order: (1) the unusual behavior monitor, (2) the sub-agent's share, (3) for a large payment or
// a paused agent, the user's signed approval (approvals.ts). Without approval the payment isn't signed.
//
// The money decision isn't in the LLM: the LLM says "allocate this much / call this"; the limits are enforced by the share book, the client policy
// and the user's on-chain grant.

import { answerNote, oddAnswer, readAnswer, sizeOf } from "./answer.ts";
import { headOf, type AnswerShelf } from "./kept-answers.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { formatUnits, getAddress, parseUnits, type Address } from "viem";
import type { AccountRegion } from "./regions.ts";
import { HEADERS, decodeHeader, isGatewayTransferId, normalizeHost, parseReason, redactRpc, withoutInputs, type SanctionsCheck, type SettleResponse } from "@allotrxyz/shared";
import { createSafeFetch, safeUrlProblem, type CutReason, type LargerAnswer } from "@allotrxyz/shared/net";
import {
  createPaidFetch, Blocklist, BudgetExceededError, PolicyRejectedError, TopUpError,
  type AuthorizationChecker, type BlocklistStore, type LedgerStore, type PaidFetchOptions, type GatewayPayer, type Policy, type SettlementVerifier, type SpendingWallet,
} from "@allotrxyz/client";
import { MemoryHistoryStore, MemoryKv, MemoryPendingStore, type HistoryFilter, type HistoryStore, type KvStore, type PendingStore } from "./store.ts";
import { AllocationBook, BookError } from "./book.ts";
import type { CreditStore } from "./credit.ts";
import { ApprovalQueue, type Approval } from "./approvals.ts";
import { isCompany } from "./known-companies.ts";
import { compare, NewSellers, PER_DAY, ROTATING, type Compared, type Faces, type Past } from "./new-sellers.ts";
import { AnomalyMonitor, type Alert } from "./anomaly.ts";
import { MIN_BUFFER_TARGET, minRefillBelow, minTarget, validateSettings, type McpSettings, type SettingsStore } from "./settings.ts";
import { bufferCap, withinAgreed, type BufferCapRule, type ExtraWithdrawal, type FundingGrant, type RefundQuote } from "./funding.ts";
import { NOT_CHARGED_HEADER } from "@allotrxyz/sell-proxy/caller";
import type { DirectorySource, PublicSeller } from "./directory.ts";
import { GATEWAY_MAX, type GatewayPurse } from "./gateway.ts";
import { listableUrl, type BazaarSource } from "./bazaar.ts";
import type { Found, Seen, SellerSearch } from "./search/service.ts";
import { excerpt } from "./search/text.ts";

const LEFT_AT_CIRCLE = "the money is at Circle Gateway (kept there for tiny payments) and can't be brought back right now; it's tried again automatically, or ask again in about 20 minutes";
const fmt = (v: bigint) => `${formatUnits(v, 6)} USDC`;
// How much of an answer the agent sees at once; the rest of a paid one with read_answer. AI tools cut or refuse a result above their own
// limit (Claude Code 25,000 tokens, claude.ai about 150,000 characters; checked 2026-12-31), and every character costs the user tokens.
export const SHOWN_CHARS = 20_000;
/** Largest paid answer; above 1 MB one of LARGE_IN_ALL places is needed, because the answer is in memory until the call ends. */
const LARGEST_ANSWER = 10_000_000;
const LARGE_IN_ALL = 2;
const LARGE_PER_ACCOUNT = 1;
const LARGE_PER_HOUR = 60; // an account's; each costs as much processor time as several payments
const LARGE_SECONDS_PER_HOUR = 150; // an account's places together, so a few accounts can't keep both taken
const SLOWEST_LARGE = 100_000; // bytes per second
const CUT: Record<CutReason, string> = {
  size: "it is larger than what Allotr takes in one call. Ask the seller for less at a time, if it can",
  room: "Allotr was busy with other large answers, or this account had many in the last hour. Next time ask the seller for less at a time, if it can",
  time: "the seller sent it too slowly. Next time ask for less at a time, if the seller can",
  broken: "the connection to the seller broke off",
};
// Seller-supplied headers: a malformed one must not throw out of the tool.
const safeDecode = <T>(v: string): T | undefined => {
  try {
    return decodeHeader<T>(v);
  } catch {
    return undefined;
  }
};

export type ToolResult = { text: string; isError?: boolean };

const MAX_REQUEST_BODY = 16_000;
// paid_fetch calls running at once. A seller's answer (up to 1 MB, a few larger ones) is in this process's memory until the call ends, and every
// account shares that memory. While many calls run, an account with few of its own still gets through.
const CALLS_PER_ACCOUNT = 20;
const CALLS_BUSY = 60; // from here on an account gets a new call only while it has fewer than CALLS_WHILE_BUSY
const CALLS_WHILE_BUSY = 4;
const CALLS_IN_ALL = 120;
const LEDGER_KEPT = 1000; // entries of an account's client ledger, more only while they are open or a few minutes old
let callsRunning = 0;
const large = { taken: 0, waiting: [] as { used: () => number; tryNow: () => void }[] };
// A paid_fetch URL is kept in approval requests, alerts and history: bounded, like every other text the model supplies.
export const MAX_URL_LENGTH = 2048;

// Text written by the seller (service name/description in the directory) goes to the model as a tool result: against prompt injection
// everything except letters, digits, spaces and plain punctuation (newlines, quotes, brackets/braces, symbols) is dropped,
// truncated and quoted: the model sees it as data. (The clip in @allotrxyz/client also strips Turkish letters.)
export function plain(value: unknown, max = 80): string {
  const s = String(value ?? "").replace(/[^\p{L}\p{N} .,:;()\-/+%&]/gu, " ").replace(/\s+/g, " ").trim();
  return JSON.stringify(s.length > max ? `${s.slice(0, max)}…` : s);
}

// The sample API's price list, the same for every account: asked for once a minute at most, not on every list_services.
type Catalog = { endpoint: string; price: string; description?: string }[];
const CATALOG_KEPT_SECONDS = 60;
const catalogs = new WeakMap<typeof fetch, { url: string; at: number; endpoints: Catalog }>();
async function sampleCatalog(http: typeof fetch, url: string, at: number): Promise<Catalog> {
  const kept = catalogs.get(http);
  if (kept?.url === url && at - kept.at >= 0 && at - kept.at < CATALOG_KEPT_SECONDS) return kept.endpoints;
  const res = await http(url);
  const endpoints = ((await res.json()) as { endpoints?: Catalog }).endpoints ?? [];
  if (res.ok && endpoints.length) catalogs.set(http, { url, at, endpoints });
  return endpoints;
}

/** The body; one that comes in a single piece (net.ts) without a copy. */
async function bytesOf(res: Response): Promise<Uint8Array> {
  const pieces: Uint8Array[] = [];
  for await (const p of res.body ?? []) pieces.push(p);
  return pieces.length === 1 ? pieces[0]! : new Uint8Array(Buffer.concat(pieces));
}

const notBlank = (b: Uint8Array) => {
  for (let i = 0; i < b.length; i++) if (b[i]! > 0x20) return true;
  return false;
};

/** What a seller wrote stands between two lines with a random code, so it's always clear which lines are ours. */
function between(host: string, body: string): string {
  const mark = randomBytes(4).toString("hex");
  return `--- answer from ${host} (${mark}) ---\n${body}\n--- end of the answer (${mark}) ---`;
}

export type PaidFetchArgs = { task_id?: number; agent: string; url?: string; path?: string; method?: string; body?: string };

/** What the security engine and the closed sellers say about a payment (guard.ts, seller-watch.ts). No approval of the user can lift it. */
export type PayGate = {
  /** Why this account's agents can't pay right now; undefined = they can. */
  stopped(): string | undefined;
  /** Is Allotr closed to this seller? */
  closed(host: string, payTo?: string): boolean;
  /** A paid answer: what kind of thing it was, never what was in it. */
  bought(b: { host: string; payTo: string; type: string; bytes: number }): void;
  /** A seller asks this account for something else than it shows (new-sellers.ts). */
  faces?(f: Faces): void;
};

export type ToolDeps = {
  book: AllocationBook;
  apiBase: string; // the (allowed) API hosting the paid services
  signer: PaidFetchOptions["signer"]; // the orchestrator's signing key (on the server)
  policy: Policy; // client policy (allowed token/network, optional per-request cap, ...)
  spendingWallet?: Pick<SpendingWallet, "ensure" | "balance"> & Partial<Pick<SpendingWallet, "refundAll" | "setLimits" | "active" | "hold" | "inFlight" | "limits">>; // the orchestrator's spending wallet
  settings?: SettingsStore; // buffer and share approval percentage (the user changes them from the panel with a signature)
  maxBufferTarget?: bigint; // fixed buffer cap (if bufferCap isn't given; default 0.50 USDC)
  // Dynamic buffer cap: a share of the grants' daily limit, [min, max]. Without dailyLimit the cap = min.
  bufferCap?: BufferCapRule & { dailyLimit?: () => Promise<bigint> };
  maxTopUp?: bigint; // maximum per top-up (for a single payment larger than the buffer; defaults to the buffer cap)
  minTopUp?: bigint; // minimum per top-up (default 1 USDC, settings.ts MIN_BUFFER_TARGET); clipped to what the grant can give
  idleRefundSeconds?: number; // after this long without tool calls, the money in the spending wallet is refunded to the user
  deferIdleRefund?: () => Promise<boolean>; // true = the idle refund waits for a later round (gas is expensive right now)
  extraCooldownSeconds?: number; // the extra balance can be taken out once per this long (default 24 h; 0 = no limit)
  refundQuote?: () => Promise<RefundQuote | null>; // what a refund pays in fees right now (funding.ts); without it only the relay client's cap holds
  credit?: CreditStore; // the unspent amount that came from this root grant: refunds are limited to it (the whole balance if omitted)
  isAuthorizationUsed?: AuthorizationChecker; // reconciliation: was an expired check used on-chain?
  verifySettlement?: SettlementVerifier;
  approvals?: ApprovalQueue; // created in memory if omitted (approval is always on)
  anomalies?: AnomalyMonitor; // created with default rules if omitted (always on)
  approvalThresholdPct?: number; // without a setting: a single payment above this percentage (of the task budget) needs user approval; default 25 (the user changes it in the panel: settings.approvalPct)
  panelUrl?: string; // web panel URL shown to the user for approval
  fetch?: typeof fetch;
  // Requests to external sellers (outside apiBase): SSRF-protected (https only, public IP, no redirects). Fake in tests.
  sellerHeaders?: (url: URL) => Record<string, string>; // added to a request to this (outside) address
  externalFetch?: (input: string | URL, init?: RequestInit, larger?: LargerAnswer) => Promise<Response>;
  answers?: AnswerShelf; // where paid answers that are too long to show, and files, are kept for a while (kept-answers.ts)
  directory?: DirectorySource; // verified seller directory (no directory lines without it)
  bazaar?: BazaarSource; // x402 Bazaar discovery (list_services with a query; no Bazaar lines without it)
  search?: SellerSearch; // our own search over the whole catalogs (search/); the Bazaar's search is used while it has nothing
  /** May this account use Pro features? (subscriptions.ts; always true when plans aren't enforced, e.g. on testnet) */
  pro?: () => boolean;
  /** Where the account was last seen (regions.ts): from a country Allotr isn't available in its agents can't pay. */
  region?: () => AccountRegion;
  sanctioned?: SanctionsCheck; // no payment to an address on the sanctions list
  gate?: PayGate; // the security engine's word on this account's payments (guard.ts)
  now?: () => number; // unix s; for pinning the clock in tests
  // Persistence (in memory if omitted): unreconciled checks, spending history, small state, client ledger, blocklist.
  stores?: { pending?: PendingStore; history?: HistoryStore; kv?: KvStore; ledger?: LedgerStore; blocklist?: BlocklistStore; together?: <T>(fn: () => T) => T };
  source?: string; // "which grant" in history records (e.g. "spend:4")
  /**
   * Money in the spending wallet that no credit lot covers ("extra balance": it arrived from outside the grants) can be sent to
   * a wallet that gave this agent a grant. `grantOf`: one of that wallet's grants (the relay refunds only to a grant's owner);
   * `withdraw`: sends it without touching the credit; `openOps`: top-ups/refunds whose outcome isn't known yet.
   */
  extra?: { grantOf: (wallet: Address) => Promise<FundingGrant | undefined>; withdraw: (grant: FundingGrant, amount: bigint) => Promise<ExtraWithdrawal>; openOps: () => number };
  /**
   * The account's Circle Gateway balance for tiny payments (gateway.ts). Used only while the user has it on (settings.gateway);
   * present without that too, so payments and money from before it was turned off are still settled and brought back.
   */
  gateway?: Pick<GatewayPayer, "network" | "transferByNonce"> & { purse: GatewayPurse; offered: boolean };
  /** Extra work of the account's periodic round, run with every reconciliation (e.g. settling top-ups left open). */
  periodic?: () => Promise<void>;
};

// Context of a paid_fetch call. A single PaidFetch serves all tasks and sub-agents; the approval hook and
// events run in the same async flow, so "which task's, which agent's payment is this?" is read from here.
// (Concurrent calls don't overwrite each other's state.)
//   sent, body: hash and beginning of what a POST sends (its inputs aren't in the URL)
//   key: "#task/agent" used in anomaly/approval records (so the same agent name in two tasks doesn't get mixed up)
type CallCtx = {
  taskId: number; agent: string; key: string; method: string; sent?: string; body?: string; charged: bigint; reason: string | null; approval?: Approval; otherAddress?: Approval; alerts: Alert[];
  held?: number; // the user's approval this payment runs on: held while the payment is prepared, used up only once it's signed
  unlockOnSign?: boolean; // share approval: the rest of the share becomes free once this approved payment is signed
  unpaidNoted?: boolean; // already counted as unsettled for the anomaly rule (once per payment)
  payTo?: string; // the address of that payment
  notCharged?: boolean; // our own sell proxy refused the call without sending the payment (an empty answer, an error message)
  looked?: boolean; // the seller's wallet and price could be compared with its listing
  plain: boolean; // nothing in the call (query, body) a price could depend on
  newSeller?: boolean; // the user is asked because the seller is new to them
  uncount?: () => void; // the payment counts towards the day's sum for new sellers; takes it back
  signed: boolean; // the check was signed (from the "signed" event): from then on the share stays charged until reconcile decides
  viaGateway?: boolean; // paid from the Circle Gateway balance: no transaction of its own
  paid: boolean; // a successful receipt arrived ("paid" event)
  tx?: string; // the transaction (or transfer at Circle) of that payment, as recorded in the history
  seller?: PublicSeller | null; // directory entry (null = not in the directory; undefined = not checked/unreachable)
  cut?: CutReason; // the end of the answer is missing
  ended: (() => void)[]; // run when the call is over
  sellerNotes: string[]; // seller directory info/warning lines (not a security check; open mode)
};

/** What a refund may take besides the usage fee without the user having seen the figure: the relay client's own cap (DEFAULT_MAX_FEE in topup.ts). */
const UNSEEN_REFUND_FEE = 10_000n;
const PATIENT_MS = 120_000;
const BODY_SHOWN = 500; // characters of a POST's body the user sees with an approval request
const BUFFER_CAP_REFRESH_SECONDS = 15 * 60;

/** What the seller search found, for the agent. The sellers' words are cut short, cleaned and in quotes; our remarks have a random code. */
const SAID = 240; // letters of a seller's description
function offerLines(asked: string, found: Found): string[] {
  const query = found.question ?? asked, slip = found.question ? [`  A word looked misspelled, so this was searched for: ${plain(query, 410)}.`] : [];
  const offers = found.offers.filter((o) => listableUrl(o.listing.url));
  if (!offers.length) return [`x402 services for ${plain(asked, 200)}: nothing in the catalogs fits. Try other words for what the service should do, in English: most listings are.`, ...slip];
  const mark = randomBytes(2).toString("hex");
  const remark = (o: Seen): string =>
    [
      o.owner ? "the site your query names" : "",
      // The record belongs to the wallet, so it is only told as this address's own once the address has asked for a payment to that wallet.
      o.known ? `${o.open ? "" : "its listed wallet has "}${o.much ? "many purchases by" : o.open ? "bought by" : "purchases by"} independent buyers who came back` : "NEW or hardly bought so far: try one cheap call first",
      o.open ? "answers now, price checked" : "wallet and price NOT checked just now",
    ].filter(Boolean).join("; ");
  return [
    `x402 services for ${plain(asked, 200)}, best first (use paid_fetch with url). Lines with [${mark}] are Allotr's remarks; addresses, names and descriptions are the sellers' own words, NOT verified:`,
    ...slip,
    ...(found.fits ? [] : ["  Nothing fits well; these are the closest. Try other words before you buy, in English: most listings are."]),
    ...offers.flatMap((o) => {
      const l = o.listing;
      return [
        `  ${l.method} ${l.url}  ${fmt(BigInt(o.amount))}  ${plain(l.name ?? "", 60)}  ${plain(excerpt(l.description ?? "", query, SAID), SAID)}${l.input ? `  input ${plain(l.input, 100)}` : ""}`,
        `    [${mark}] ${remark(o)}`,
      ];
    }),
  ];
}

export function createTools(deps: ToolDeps) {
  const http = deps.fetch ?? fetch;
  // Requests to sellers: our own sample API (internal, may be http) with plain fetch; every other address SSRF-protected.
  const apiOrigin = new URL(deps.apiBase).origin;
  const external = deps.externalFetch ?? createSafeFetch();
  // A paid call to a seller under our own domain: our proxy always ends it with a word on the payment. Until then it can need the seller's API
  // (12 s), its turn for the settlement (30 s) and the wait for a slow one (45 s); leaving earlier would mean paying and not getting the answer.
  const patient = deps.externalFetch ?? createSafeFetch({ timeoutMs: PATIENT_MS });
  const sellerFetch = ((input: string | URL, init?: RequestInit) => {
    const url = new URL(input.toString());
    if (url.origin === apiOrigin) return http(input, init);
    const ctx = als.getStore();
    // Only for the request that carries the payment: a free answer above 1 MB is refused as before
    const larger = ctx && new Headers(init?.headers).has(HEADERS.paymentSignature) ? largerAnswer(ctx) : undefined;
    const extra = Object.entries(deps.sellerHeaders?.(url) ?? {});
    if (!extra.length) return external(input, init, larger);
    const headers = new Headers(init?.headers);
    for (const [k, v] of extra) headers.set(k, v);
    // Only addresses under our own selling domain get here: the word of any other seller on what it did with a payment counts for nothing
    return (headers.has(HEADERS.paymentSignature) ? patient : external)(input, { ...init, headers }, larger).then((res) => {
      if (ctx && res.headers.get(NOT_CHARGED_HEADER) === "1") ctx.notCharged = true;
      return res;
    });
  }) as typeof fetch;

  // paid_fetch target: `url` (full URL; outside our own API it must be https + public) or `path` (relative to our own API).
  const resolveTarget = (rawUrl: string | undefined, path: string | undefined): URL => {
    if ((rawUrl == null) === (path == null)) throw new BookError("give exactly one of url or path");
    if ((rawUrl ?? path)!.length > MAX_URL_LENGTH) throw new BookError(`url can be at most ${MAX_URL_LENGTH} characters`);
    if (path != null) {
      if (!path.startsWith("/") || path.startsWith("//")) throw new BookError("path must start with '/' (e.g. /api/joke)");
      const u = new URL(path, deps.apiBase);
      if (u.origin !== apiOrigin) throw new BookError("path can only be relative to the Allotr sample API; give a url for another site");
      return u;
    }
    let u: URL;
    try {
      u = new URL(rawUrl!);
    } catch {
      throw new BookError("url isn't a valid URL (e.g. https://api.example.com/data)");
    }
    // "example.com." reaches the same server as "example.com": one spelling, so the directory, blocklist and reputation
    // entries of the host apply to both.
    if (u.hostname.endsWith(".")) u.hostname = normalizeHost(u.hostname);
    if (u.origin === apiOrigin) return u;
    const problem = safeUrlProblem(u);
    if (problem) throw new BookError(`url not accepted: ${problem}`);
    return u;
  };
  // The user may be anywhere: this service only sees the AI tool's servers, so it goes by the account's last visit in a browser.
  const assertRegion = () => {
    const r = deps.region?.() ?? "ok";
    if (r === "blocked")
      throw new BookError("Allotr isn't available in the country this account is used from: no payment can be made. The user can still stop the grant, take the money back (end_task with refund: true, or the panel) and delete the account");
    if (r === "unknown")
      throw new BookError(`Allotr has to know which country this account is used from before it can pay. Ask the user to open the panel once in their browser (${new URL("/app/", deps.panelUrl ?? "https://app.allotr.xyz").href}) and sign in, then try again`);
  };
  const assertGate = (url?: URL, payTo?: string) => {
    const why = deps.gate?.stopped();
    if (why) throw new BookError(why);
    if (url && deps.gate?.closed(url.hostname, payTo))
      throw new BookError(`Allotr doesn't pay this seller (${plain(url.hostname, 80)}): it was closed after a review, and no approval can change that. Use another service`);
  };
  const als = new AsyncLocalStorage<CallCtx>();
  let ownLarge = 0;
  let largeTimes: { at: number; took: number }[] = [];
  // A place for a large answer, held until the call ends. While all are taken the download waits (net.ts gives up after its time limit
  // and hands on what has arrived), so many large answers at once can't fill the memory.
  const largerAnswer = (ctx: CallCtx): LargerAnswer => ({
    maxBytes: LARGEST_ANSWER,
    minBytesPerSecond: SLOWEST_LARGE,
    onCut: (why) => (ctx.cut = why),
    room: (ended) =>
      new Promise((resolve) => {
        largeTimes = largeTimes.filter((t) => t.at > now() - 3600);
        if (largeTimes.length >= LARGE_PER_HOUR || largeTimes.reduce((sum, t) => sum + t.took, 0) >= LARGE_SECONDS_PER_HOUR) return resolve(false);
        let over = false;
        const waiter = { used: () => largeTimes.length, tryNow: () => tryNow() };
        const tryNow = () => {
          if (over || large.taken >= LARGE_IN_ALL || ownLarge >= LARGE_PER_ACCOUNT) return;
          over = true;
          large.waiting = large.waiting.filter((w) => w !== waiter);
          large.taken++;
          ownLarge++;
          const time = { at: now(), took: 0 }, began = performance.now();
          largeTimes.push(time);
          ctx.ended.push(() => {
            time.took = (performance.now() - began) / 1000;
            large.taken--;
            ownLarge--;
            // Accounts that had the fewest places in the last hour come first, then in the order they came
            for (const next of [...large.waiting].sort((a, b) => a.used() - b.used())) next.tryNow();
          });
          resolve(true);
        };
        const giveUp = () => {
          if (over) return;
          over = true;
          large.waiting = large.waiting.filter((w) => w !== waiter);
          resolve(false);
        };
        ended?.addEventListener("abort", giveUp, { once: true });
        ctx.ended.push(giveUp);
        large.waiting.push(waiter);
        tryNow();
      }),
  });
  let ownCalls = 0;
  const inTurn = async <T>(call: () => Promise<T>): Promise<T> => {
    if (ownCalls >= (callsRunning >= CALLS_BUSY ? CALLS_WHILE_BUSY : CALLS_PER_ACCOUNT) || callsRunning >= CALLS_IN_ALL)
      throw new BookError("too many paid_fetch calls are running at once; nothing was sent or paid for this one. Wait for some of them to finish, then try it again");
    ownCalls++;
    callsRunning++;
    try {
      return await call();
    } finally {
      ownCalls--;
      callsRunning--;
    }
  };
  // Checks signed but with an unknown outcome: client ledger entry → in which task, from which agent's share.
  // Persistent: after a server restart reconcile() reconciles them from the chain and applies them to the shares.
  const pendingStore = deps.stores?.pending ?? new MemoryPendingStore();
  const pendingMap = pendingStore.load();
  const pending = {
    get: (id: string) => pendingMap.get(id),
    set: (id: string, p: { agent: string; taskId: number; amount: bigint }) => (pendingStore.set(id, p), pendingMap.set(id, p)),
    delete: (id: string) => (pendingStore.delete(id), pendingMap.delete(id)),
    get size() {
      return pendingMap.size;
    },
  };
  // Tiny payments through Circle Gateway. The credit covers both pockets: what of it is in the wallet = credit − what is at Circle.
  const purse = deps.gateway?.purse;
  const gatewayOn = () => !!deps.gateway?.offered && !!deps.settings?.get().gateway;
  const walletCredit = (): bigint => {
    const credit = deps.credit?.get() ?? 0n, there = purse?.balance() ?? 0n;
    return credit > there ? credit - there : 0n;
  };
  // Unsettled checks that can still be cashed from the WALLET. A Gateway payment can only be taken from the balance at Circle, which
  // keeps its amount back (up to 7 days): it must not hold up refunds of the wallet.
  const walletChecks = () => (purse ? [...pendingMap.keys()].filter((id) => !purse.isOpen(id)).length : pendingMap.size);
  purse?.forgetExcept((id) => pendingMap.has(id));
  const history = deps.stores?.history ?? new MemoryHistoryStore();
  const kv = deps.stores?.kv ?? new MemoryKv();
  const together = deps.stores?.together ?? (<T,>(fn: () => T) => fn());
  const approvals = deps.approvals ?? new ApprovalQueue({ now: deps.now });
  const anomalies = deps.anomalies ?? new AnomalyMonitor({ now: deps.now });
  const blocklist = new Blocklist({ now: deps.now, store: deps.stores?.blocklist }); // a blocklist shared by all tasks and sub-agents
  // Large payment threshold: the user's signed setting, otherwise the server default (read on every use: takes effect as soon as it's changed in the panel)
  const thresholdPctOf = () => BigInt(deps.settings?.get().approvalPct ?? deps.approvalThresholdPct ?? 25);
  const panel = deps.panelUrl ?? "http://localhost:5173";
  const note = (ctx: CallCtx, a: Alert | null) => a && ctx.alerts.push(a);
  const agentKey = (taskId: number, agent: string) => `#${taskId}/${agent}`;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));

  // Buffer cap: fixed or based on the grants' daily limit (from the chain; refreshed at startup, in the periodic job and when the panel
  // reads/saves settings). If the cap drops the saved target isn't deleted, it's clipped to the cap when applied.
  let maxBuffer = deps.bufferCap ? deps.bufferCap.min : (deps.maxBufferTarget ?? parseUnits("0.50", 6));
  // Applies the buffer settings to the wallet. Background top-up: when the balance drops below half the target, without holding up the payment.
  const effectiveLimits = (b: McpSettings) => {
    // An old record below the minimum buffer (1 USDC) is raised to it (the record doesn't change; see settings.ts MIN_BUFFER_TARGET)
    const floorTarget = minTarget(maxBuffer);
    const full = b.target > maxBuffer ? maxBuffer : b.target < floorTarget ? floorTarget : b.target;
    // In an old record, if the threshold is below the fee-backed floor it's raised (the record doesn't change; see settings.ts minRefillBelow)
    const floor = minRefillBelow(full);
    const below = b.refillBelow < floor ? floor : b.refillBelow;
    // Money at Circle is part of the buffer the user chose, so the wallet is filled to that much less
    const placed = purse?.placed() ?? 0n;
    const least = below < full ? below : full;
    const target = full - placed > least ? full - placed : least;
    const threshold = below < target ? below : target;
    const half = target / 2n;
    const maxTopUp = deps.maxTopUp ?? maxBuffer;
    const minTopUp = deps.minTopUp ?? MIN_BUFFER_TARGET;
    return { threshold, target, maxTopUp, topUpAmount: minTopUp < maxTopUp ? minTopUp : maxTopUp, prefillBelow: half > threshold ? half : threshold };
  };
  const applySettings = (b: McpSettings) => deps.spendingWallet?.setLimits?.(effectiveLimits(b));
  if (deps.settings) applySettings(deps.settings.get());
  purse?.on({
    change: () => void (deps.settings && applySettings(deps.settings.get())),
    fee: (fee) => deps.credit?.sub(fee), // Circle's withdrawal fee came out of the grants' money
  });
  // After a payment: is it time to move a little of the buffer to Circle? In the background; no payment waits for it.
  const gatewayDeposit = () => {
    const w = deps.spendingWallet;
    if (!purse || !gatewayOn() || !w?.hold || refunding || withdrawing) return;
    const b = deps.settings!.get();
    const buffer = b.target > maxBuffer ? maxBuffer : b.target;
    purse.depositIfDue({
      max: buffer / 2n < GATEWAY_MAX ? buffer / 2n : GATEWAY_MAX,
      room: async () => {
        const inWallet = (await w.balance()) - (w.inFlight?.() ?? 0n) - (w.limits?.().threshold ?? 0n);
        const ours = walletCredit();
        return inWallet < ours ? inWallet : ours;
      },
      hold: (amount) => w.hold!(amount),
      ...(deps.deferIdleRefund ? { defer: deps.deferIdleRefund } : {}), // gas is expensive: later
    });
  };
  // The periodic job runs every minute per loaded account; the grants' daily limits rarely change, so it reads the chain at
  // most every BUFFER_CAP_REFRESH_SECONDS. The panel (reading/saving settings) forces a fresh read.
  let capReadAt = -Infinity;
  async function refreshBufferCap(force = false): Promise<bigint> {
    const rule = deps.bufferCap;
    if (!rule?.dailyLimit) return maxBuffer;
    if (!force && now() - capReadAt < BUFFER_CAP_REFRESH_SECONDS) return maxBuffer;
    capReadAt = now();
    try {
      const next = bufferCap(await rule.dailyLimit(), rule);
      if (next !== maxBuffer) {
        maxBuffer = next;
        if (deps.settings) applySettings(deps.settings.get());
      }
    } catch {
      // couldn't read the chain: the current cap stays (and the next periodic round tries again)
      capReadAt = -Infinity;
    }
    return maxBuffer;
  }
  void refreshBufferCap();

  // Spending summary per sub-agent (task + agent): how many payments, to which URLs. Shown in milestone lines and
  // check_budget, so the orchestrator decides "is this expected?" by looking at data rather than a percentage.
  const stats = new Map<string, { count: number; byUrl: Map<string, number> }>();
  const countPayment = (taskId: number, agent: string, url: string, sent = "") => {
    const k = agentKey(taskId, agent);
    const st = stats.get(k) ?? { count: 0, byUrl: new Map<string, number>() };
    const u = new URL(url);
    const path = `${u.pathname}${u.search} ${sent}`; // the same address with another body is another request
    st.count++;
    st.byUrl.set(path, (st.byUrl.get(path) ?? 0) + 1);
    stats.set(k, st);
  };
  // A closed task's row is deleted, but the panel's receipts still name it: the title is kept for tasks that signed a payment.
  const saveTitle = (taskId: number) => {
    const title = deps.book.task(taskId)?.title;
    if (title && kv.get("task-title", String(taskId)) === undefined) kv.set("task-title", String(taskId), title);
  };
  // Rebuild the open tasks' summary from history (after a restart).
  // Only the open tasks' own rows (at most a few tasks; an account with no open task reads nothing): an evicted tenant is
  // loaded again on its next request, and its whole history must not be read each time.
  for (const t of deps.book.tasks())
    for (const r of history.list({ kind: "payment", taskId: t.id, limit: 100_000 }).reverse())
      if (r.agent && r.url) countPayment(t.id, r.agent, r.url);
  // A closed task's per-agent counters aren't needed any more (its history stays in the database).
  const forgetTask = (taskId: number) => {
    const prefix = agentKey(taskId, "");
    for (const k of [...stats.keys()]) if (k.startsWith(prefix)) stats.delete(k);
    for (const k of kv.keys("unlocked")) if (k.startsWith(prefix)) kv.delete("unlocked", k);
    anomalies.forget(prefix);
    taskSeen.delete(taskId);
  };
  const summary = (taskId: number, agent: string): string => {
    const st = stats.get(agentKey(taskId, agent));
    if (!st) return "no payments yet";
    const [most, n] = [...st.byUrl.entries()].sort((a, b) => b[1] - a[1])[0];
    const top = most.split(" ")[0];
    return `${st.count} payments, ${st.byUrl.size} different URLs, most ${top} (${n}×)`;
  };
  // Share approval (user setting): an approved agent spends the rest of its share in this task without approval. Persistent.
  const unlocked = {
    has: (k: string) => kv.get("unlocked", k) !== undefined,
    add: (k: string) => kv.set("unlocked", k, "1"),
  };

  // Leftovers of tasks that are no longer open (closed by an older version, or the server stopped while closing): task numbers
  // are never reused, so their share-approval marks and paused agents can't matter again.
  {
    const open = deps.book.tasks().map((t) => agentKey(t.id, ""));
    const stale = (k: string) => !open.some((p) => k.startsWith(p));
    for (const k of kv.keys("unlocked")) if (stale(k)) kv.delete("unlocked", k);
    anomalies.forgetExcept(open);
  }
  // A share charged for a payment that was never signed (the server stopped between the charge and the signature, e.g. during
  // the top-up) has no pending check to reconcile it: nothing would ever return it. Each share's pending amount can't be more
  // than its unreconciled checks.
  {
    const sums = new Map<string, bigint>();
    for (const p of pendingMap.values()) sums.set(agentKey(p.taskId, p.agent), (sums.get(agentKey(p.taskId, p.agent)) ?? 0n) + p.amount);
    for (const t of deps.book.tasks()) for (const a of deps.book.list(t.id)) deps.book.capPending(t.id, a.agent, sums.get(agentKey(t.id, a.agent)) ?? 0n);
  }

  // Last activity per task (to close forgotten sessions' tasks when idle). Persistent: in the hosted
  // version an unused account's tools may be evicted from memory and rebuilt later; the timing must not be lost.
  const taskSeen = {
    get: (id: number) => (kv.get("activity", `task:${id}`) === undefined ? undefined : Number(kv.get("activity", `task:${id}`))),
    set: (id: number, at: number) => kv.set("activity", `task:${id}`, String(at), true),
    delete: (id: number) => kv.delete("activity", `task:${id}`),
  };
  // Without task_id: if only one task is open, that one; if none or several, a descriptive error (so sessions don't mix).
  const resolveTask = (taskId?: number): number => {
    if (taskId !== undefined) {
      if (!deps.book.task(taskId)) throw new BookError(`no open task: #${taskId}. Open tasks: ${taskList()}`);
      taskSeen.set(taskId, now());
      return taskId;
    }
    const open = deps.book.tasks();
    if (open.length === 1) {
      taskSeen.set(open[0].id, now());
      return open[0].id;
    }
    if (open.length === 0) throw new BookError("no active task: first set a task and budget with start_task");
    throw new BookError(`several tasks are open; give task_id. Open tasks: ${taskList()}`);
  };
  const taskList = () => deps.book.tasks().map((t) => `#${t.id} "${t.title}"`).join(", ") || "none";

  /**
   * Seller rules. Throws if it should be blocked (no payment, the reason goes back to the agent); returns the reason if user
   * approval is needed; null if allowed. The Allotr sample API is always allowed. Warning lines are added to ctx.sellerNotes.
   *   open mode:        not in the directory → info; suspended → warn / approval / block per setting; payTo mismatch → warning
   *   verified mode:    not in the directory, suspended or payTo mismatch → rejected; directory unreachable → approval (not fail closed:
   *                     an error in the directory service shouldn't stop payments entirely, decision 2026-11-29)
   *   shared reputation (T4): if the host or payTo is flagged (proven settlements without a receipt from 5+ accounts in 30 days), like a suspended
   *                     seller; also applies to those not in the directory.
   */
  const sellerRule = async (ctx: CallCtx, rawUrl: string, payTo: string): Promise<string | null> => {
    const url = new URL(rawUrl);
    if (url.origin === apiOrigin) return null;
    const s = deps.settings?.get();
    const mode = s?.sellerMode ?? "open";
    const host = url.hostname;
    const seller = ctx.seller;
    const payToOk = !!seller && seller.payTo.some((p) => p.toLowerCase() === payTo.toLowerCase());
    // Shared reputation flags (undefined if unreachable: ignored in open mode, needs approval in verified mode)
    const flags = deps.directory ? await deps.directory.flags(host, payTo).catch(() => undefined) : [];
    const reported = !!flags?.length;
    const byHand = !!flags?.every((f) => f.admin); // no proven strikes behind it, so it isn't called that
    const said = byHand ? "there's a warning from Allotr about" : "there's a proven complaint flag about";
    const reportedWhat = flags?.map((f) => (f.kind === "host" ? f.value : `payment address ${plain(f.value, 42)}`)).join(", ");
    if (reported)
      ctx.sellerNotes.push(byHand ? `⚠ attention: Allotr has put a warning on ${reportedWhat} after a review; check what you get from it before relying on it` : `⚠ attention: in the last 30 days there are proven complaints about ${reportedWhat} from several different Allotr accounts (payment taken but no response/receipt given); under review`);
    if (mode === "verified") {
      if (reported) throw new BookError(`verified seller mode is on: ${said} ${reportedWhat}, no payment made`);
      if (flags === undefined && seller !== undefined) return `verified seller mode is on but the complaint flags couldn't be checked (${host})`;
      if (seller === undefined)
        return `verified seller mode is on but the seller directory couldn't be reached; couldn't check whether ${host} is verified`;
      if (seller === null) throw new BookError(`verified seller mode is on: ${host} isn't in the verified seller directory, no payment made. The user can switch to open mode in the panel`);
      if (seller.status !== "verified") throw new BookError(`verified seller mode is on: ${host} is suspended in the directory, no payment made`);
      if (!payToOk) throw new BookError(`verified seller mode is on: ${host} wants the payment to an address not registered in the directory (${plain(payTo, 42)}), no payment made; the site may be compromised`);
      return null;
    }
    if (seller?.status === "suspended" || reported) {
      const what = reported ? `${said} ${reportedWhat}` : `${host} is suspended in the verified seller directory`;
      const action = s?.suspendedAction ?? "approval";
      if (action === "block") throw new BookError(`${what}; the user's setting blocks payments to suspended/flagged sellers`);
      if (action === "approval") return `${what} (user setting: paying a suspended/flagged seller needs approval)`;
    }
    if (seller?.status === "verified" && !payToOk)
      ctx.sellerNotes.push(`⚠ attention: ${seller.domain} is a verified seller but this payment isn't to one of its addresses in the directory (${plain(payTo, 42)}); the site may be compromised`);
    return null;
  };

  /**
   * New sellers (new-sellers.ts): what this account has had from the seller, what the catalogs say of it, and whether it asks for what it
   * shows. Without a catalog copy (none read yet, or no search here) only the account's own past counts.
   */
  const newSellers = new NewSellers({ history, kv, now });
  const lookAt = async (ctx: CallCtx, rawUrl: string, payTo: string, amount: bigint) => {
    const url = new URL(rawUrl), host = url.hostname;
    if (url.origin === apiOrigin) return undefined;
    const about = await deps.search?.about?.(rawUrl, payTo).catch(() => undefined);
    const past = newSellers.past(host, payTo, amount), unlooked = newSellers.unlooked(host, payTo);
    const proven = ctx.seller?.status === "verified" && ctx.seller.payTo.some((p) => p.toLowerCase() === payTo.toLowerCase());
    const found: Compared = about
      ? await compare({ host, payTo, amount, fmt, about, past: unlooked ? { ...past, good: 0, approved: false } : past, proven, plain: ctx.plain, again: async (l) => deps.search?.again?.(l).catch(() => undefined) })
      : {};
    if (about && unlooked && !found.ask && !found.rotates) newSellers.unlooked(host, payTo, false);
    ctx.looked = !!about;
    if (found.rotates && found.faces) deps.gate?.faces?.(found.faces); // otherwise when the user is asked
    if (found.rotates && amount > ROTATING) throw new BookError(`${host} names another payment wallet every time, so nobody can tell who is paid; at most ${fmt(ROTATING)} can be paid to such a seller. Use another service`);
    return { ...found, past, blind: !!deps.search?.about && !about && !past.good && !past.approved };
  };
  /** Reads and writes the day's sum in one go: nothing else can run in between. */
  const newRule = (shop: { past: Past }, host: string, payTo: string, amount: bigint): { ask?: string; counts: boolean } => {
    const s = deps.settings?.get(), company = isCompany(host, payTo), limit = NewSellers.limit(shop.past, company);
    const counts = !company && NewSellers.isNew(shop.past);
    if ((s?.askNewSeller ?? true) && amount > limit)
      return { counts, ask: NewSellers.jumps(shop.past, amount)
        ? `${host} asks for ${fmt(amount)}, clearly more than the ${fmt(shop.past.knows)} you agreed to there or paid first`
        : `${host} is new to this account: a payment above ${fmt(limit)} to it needs approval until more was bought there` };
    if ((s?.capNewSellers ?? true) && counts && newSellers.today() + amount > PER_DAY)
      return { counts, ask: `payments to new sellers would exceed ${fmt(PER_DAY)} in 24 hours (${host} is new to this account)` };
    return { counts };
  };

  const pf = createPaidFetch({
    signer: deps.signer,
    fetch: sellerFetch,
    now: deps.now,
    spendingWallet: deps.spendingWallet,
    isAuthorizationUsed: deps.isAuthorizationUsed,
    verifySettlement: deps.verifySettlement,
    blocklist,
    ledgerStore: deps.stores?.ledger,
    keepSettled: LEDGER_KEPT, // the past is in the history; the ledger is for checks awaiting their result
    ...(deps.gateway ? { gateway: { network: deps.gateway.network, transferByNonce: deps.gateway.transferByNonce, reserve: async (amount) => (gatewayOn() ? purse!.reserve(amount) : null) } } : {}),
    beforeSign: ({ url, requirement }) => assertGate(new URL(url), requirement.payTo),
    policy: {
      ...deps.policy,
      confirmAbove: {
        threshold: 0n, // every payment goes through these checks
        confirm: async ({ amount, url, requirement }) => {
          const ctx = als.getStore();
          if (!ctx) return false; // fail closed
          try {
            const { taskId, agent, key } = ctx;
            // 1. Unusual behavior (always on): many requests in a short time, a seller close to the blocklist.
            note(ctx, anomalies.attempt(key));
            note(ctx, anomalies.seller(key, url, await blocklist.activeStrikes(url, requirement.payTo)));
            // Stopped by the security engine, or a seller Allotr is closed to
            assertGate(new URL(url), requirement.payTo);
            ctx.payTo = requirement.payTo;
            // Sanctions list: no approval can lift it, and a list that can't be read means no payment.
            if (deps.sanctioned) {
              const listed = await deps.sanctioned(requirement.payTo).catch(() => null);
              if (listed === null) throw new BookError("the sanctions list couldn't be checked for this payment address; no payment made, try again in a minute");
              if (listed) throw new BookError(`the payment address ${plain(requirement.payTo, 42)} is on a sanctions list; no payment made`);
            }
            // Seller rules. Rejection here (before the share check),
            // approval in the approval step below.
            const sellerWhy = await sellerRule(ctx, url, requirement.payTo);
            const shop = await lookAt(ctx, url, requirement.payTo, amount);

            // 2. Is the share enough? (Before asking for approval: don't bother the user for a payment the share can't cover.)
            if (amount > deps.book.remaining(taskId, agent)) {
              note(ctx, anomalies.shareRejected(key));
              deps.book.charge(taskId, agent, amount); // throws BookError with the reason
            }

            // 3. Large spending, a paused agent or (if the user enabled it) exceeding a set percentage of the share
            //    → the user's signed approval is required.
            const task = deps.book.task(taskId);
            if (!task) throw new BookError(`task #${taskId} is closed`);
            const thresholdPct = thresholdPctOf();
            // 0 = large payment approval off (the user's signed setting); the other approval rules below still apply
            const overThreshold = thresholdPct > 0n && amount > (task.budget * thresholdPct) / 100n;
            const paused = anomalies.isPaused(key);
            const sharePct = deps.settings?.get().shareApprovalPct ?? 0;
            const alloc = deps.book.list(taskId).find((a) => a.agent === agent);
            const overShare =
              sharePct > 0 && !!alloc && !unlocked.has(key) &&
              (alloc.spent + alloc.pending + amount) * 100n > alloc.allocated * BigInt(sharePct);
            const fresh = shop && newRule(shop, new URL(url).hostname, requirement.payTo, amount);
            if (overThreshold || paused || overShare || sellerWhy || shop?.ask || fresh?.ask) {
              // Held, not used up: if the payment isn't signed after all (a failed top-up, an RPC error) the approval stays
              // usable. While held no other payment can take it (single use).
              const to = { payTo: getAddress(requirement.payTo), method: ctx.method, ...(ctx.sent ? { sent: ctx.sent, body: ctx.body } : {}) };
              const held = approvals.hold(key, url, amount, to);
              if (held === undefined) {
                const why = shop?.ask
                  ? shop.ask
                  : sellerWhy
                  ? sellerWhy
                  : paused
                  ? `${key} paused due to unusual behavior (${paused.message})`
                  : overThreshold
                    ? `a single payment (${fmt(amount)}) exceeds ${thresholdPct}% of task #${taskId}'s budget (${fmt((task.budget * thresholdPct) / 100n)})`
                    : fresh?.ask
                    ? fresh.ask
                    : `would exceed ${sharePct}% of ${key}'s share (user setting; ${summary(taskId, agent)}). ` +
                      `If approved, it may spend the rest of its share in this task without approval`;
                if (shop?.faces) deps.gate?.faces?.(shop.faces);
                ctx.newSeller = why === fresh?.ask;
                ctx.approval = approvals.request(key, url, amount, why, to);
                ctx.otherAddress = approvals.forOtherAddress(key, url, to);
                return false;
              }
              ctx.held = held;
              // Only when the user was asked about the share: approving a large payment doesn't free the rest of it
              const asked = parseReason(approvals.get(held)?.reason ?? "");
              ctx.unlockOnSign = overShare && !!asked && "code" in asked && asked.code === "ask_share";
            }

            deps.book.charge(taskId, agent, amount);
            ctx.charged = amount;
            if (fresh?.counts && ctx.held === undefined) ctx.uncount = newSellers.count(amount);
            if (shop?.blind) newSellers.unlooked(new URL(url).hostname, requirement.payTo, true);
            return true;
          } catch (e) {
            ctx.reason = (e as Error).message;
            return false;
          }
        },
      },
    },
    onEvent: (e) => {
      const ctx = als.getStore();
      if (e.type === "signed" && ctx) {
        ctx.signed = true;
        if (ctx.held !== undefined) {
          approvals.commit(ctx.held);
          if (ctx.payTo) newSellers.approved(new URL(e.entry.url).hostname, ctx.payTo, ctx.charged);
          if (ctx.payTo && ctx.looked) newSellers.unlooked(new URL(e.entry.url).hostname, ctx.payTo, false); // the user was told about the wallet
          if (ctx.unlockOnSign) unlocked.add(ctx.key);
        }
        if (e.entry.via === "gateway") {
          ctx.viaGateway = true;
          purse?.signed(e.entry.id, BigInt(e.entry.amount));
        }
        if (ctx.charged > 0n) pending.set(e.entry.id, { agent: ctx.agent, taskId: ctx.taskId, amount: ctx.charged });
        saveTitle(ctx.taskId);
      } else if (e.type === "paid") {
        // One write for all of it: either the payment is counted everywhere or, after a crash, its check is still open and gets settled from
        // the chain (reconcile).
        together(() => {
          deps.credit?.sub(BigInt(e.entry.amount));
          if (e.entry.via === "gateway") purse?.settled(e.entry.id, BigInt(e.entry.amount));
          const p = pending.get(e.entry.id);
          if (p) {
            deps.book.settle(p.agent, p.amount, p.taskId);
            countPayment(p.taskId, p.agent, e.url, ctx?.sent);
          }
          history.add({
            kind: "payment", at: now(), amount: BigInt(e.entry.amount), url: withoutInputs(e.url), payTo: e.entry.payTo,
            tx: e.receipt.transaction, ...(p ? { taskId: p.taskId, agent: p.agent } : {}), ...(deps.source ? { source: deps.source } : {}),
          });
          pending.delete(e.entry.id);
        });
        if (e.gatewayOffered && gatewayOn()) purse!.offered();
        if (e.gatewayOffered || e.entry.via === "gateway") gatewayDeposit();
        if (ctx) {
          ctx.paid = true;
          ctx.tx = e.receipt.transaction;
          note(ctx, anomalies.paid(ctx.key, e.url, ctx.sent));
          const a = deps.book.task(ctx.taskId) ? deps.book.list(ctx.taskId).find((x) => x.agent === ctx.agent) : undefined; // after settle
          if (a) note(ctx, anomalies.milestone(ctx.key, a.spent, a.allocated, summary(ctx.taskId, ctx.agent)));
        }
      } else if (e.type === "unpaid" && ctx) {
        // stays pending; reconcile() checks the chain after expiry and decides
        ctx.unpaidNoted = true;
        // The rule is for sellers who keep payments and give nothing. An answer our own proxy didn't charge for isn't that.
        if (!ctx.notCharged) note(ctx, anomalies.unpaid(ctx.key, e.url));
      }
    },
  });

  // Reconciles expired pending checks from the chain: unused → the share comes back, used → spent.
  // One round at a time: the minute job, check_budget and a refund can ask together, and the client ledger hands concurrent
  // callers the same result, which must be applied to the credit, the shares and the history once.
  type Reconciled = { released: bigint; settled: bigint; stillPending: number };
  let reconciling: Promise<Reconciled> | undefined;
  function reconcile(): Promise<Reconciled> {
    reconciling ??= reconcileOnce().finally(() => (reconciling = undefined));
    return reconciling;
  }
  async function reconcileOnce(): Promise<Reconciled> {
    await refreshBufferCap(); // periodic job: if the grants changed, the buffer cap changes too
    await deps.periodic?.().catch(() => {});
    const out = { released: 0n, settled: 0n, stillPending: 0 };
    if (!deps.isAuthorizationUsed || pending.size === 0) return { ...out, stillPending: pending.size };
    const r = await pf.reconcile();
    for (const e of r.released) {
      const p = pending.get(e.id);
      if (p) (deps.book.refund(p.agent, p.amount, p.taskId), (out.released += p.amount));
      if (e.via === "gateway") purse?.settled(e.id);
      pending.delete(e.id);
    }
    for (const e of [...r.settledLate, ...r.spent]) {
      deps.credit?.sub(BigInt(e.amount)); // no receipt had come but the check was cashed on-chain: the money is gone
      if (e.via === "gateway") purse?.settled(e.id, BigInt(e.amount));
      const p = pending.get(e.id);
      if (p) (deps.book.settle(p.agent, p.amount, p.taskId), (out.settled += p.amount));
      history.add({
        kind: "payment", at: now(), amount: BigInt(e.amount), url: withoutInputs(e.url), payTo: e.payTo, ...(e.txHash ? { tx: e.txHash } : {}),
        ...(p ? { taskId: p.taskId, agent: p.agent } : {}), ...(deps.source ? { source: deps.source } : {}), unseen: true,
      });
      pending.delete(e.id);
    }
    // Pending ids whose ledger entry is no longer reserved (settled/released by an earlier round whose share update was lost, or
    // pruned) would otherwise block refunds forever. Apply them to the shares from the ledger's final status.
    const byId = new Map((await pf.ledger.entries()).map((e) => [e.id, e]));
    for (const [id, p] of [...pendingMap]) {
      const e = byId.get(id);
      if (e?.status === "reserved") continue;
      // released → the share comes back; spent, or missing (pruned; can't tell) → counted as spent (the conservative side)
      if (e?.status === "released") deps.book.refund(p.agent, p.amount, p.taskId), (out.released += p.amount);
      else deps.book.settle(p.agent, p.amount, p.taskId), (out.settled += p.amount);
      if (e?.status !== "spent") purse?.settled(id);
      if (e?.status === "spent") {
        // The ledger knows the money left but the round that learned it never got to the credit and the history (the pending
        // row is removed last, so it's still here): without this the credit would stay above the wallet for good.
        deps.credit?.sub(BigInt(e.amount));
        if (e.via === "gateway") purse?.settled(id, BigInt(e.amount));
        history.add({
          kind: "payment", at: now(), amount: BigInt(e.amount), url: withoutInputs(e.url), payTo: e.payTo, ...(e.txHash ? { tx: e.txHash } : {}),
          taskId: p.taskId, agent: p.agent, ...(deps.source ? { source: deps.source } : {}), unseen: true,
        });
      }
      pending.delete(id);
    }
    out.stillPending = pending.size;
    return out;
  }

  // Last tool call (for the idle refund). Persistent; counts as "now" on first startup.
  const activity = {
    get: () => Number(kv.get("activity", "last") ?? (kv.set("activity", "last", String(now())), now())),
    touch: () => kv.set("activity", "last", String(now()), true), // on every call: not worth waiting for the disk
  };
  activity.get(); // start the clock if there's no record

  // Refunds the remaining money to the user. If there's a check awaiting a result (left over from a failed payment) the refund is postponed:
  // they must expire and be reconciled first. The buffer is in the wallet shared by all tasks: no refund while another task is open.
  // Refunds aren't limited in number: the relay pays the gas of every top-up and refund, and each top-up → refund cycle pays that back
  // in fees, at least a fixed minimum (fee-ledger.ts). When gas is expensive that's more than the minimum: the panel shows the user the
  // figure first and sends it back as `agreedFee`. Without that (the AI tool, the idle refund) a refund only goes while it costs at most
  // UNSEEN_REFUND_FEE besides the usage fee.
  // One refund at a time (the panel button and the AI tool can't run two side by side).
  let refunding: Promise<RefundOutcome> | null = null;
  function refundBuffer(panel?: { agreedFee?: bigint }): Promise<RefundOutcome> {
    refunding ??= doRefund(panel).finally(() => (refunding = null));
    return refunding;
  }
  async function doRefund(panel?: { agreedFee?: bigint }): Promise<RefundOutcome> {
    if (!deps.spendingWallet?.refundAll) return { status: "not_configured" };
    await withdrawing?.catch(() => {}); // never next to a withdrawal of the extra balance: both read the wallet and the credit
    if (deps.book.tasks().length) return { status: "task_open", tasks: taskList() };
    // Nothing came from the grants and no top-up is running (its lot would count): no chain reads for an empty wallet
    if (deps.credit && deps.credit.get() === 0n && !deps.spendingWallet.active?.()) return { status: "nothing", reason: "nothing to refund" };
    await reconcile().catch(() => {});
    if (walletChecks()) return { status: "pending_checks", count: walletChecks() };
    if (deps.book.tasks().length) return { status: "task_open", tasks: taskList() }; // a task opened while reconciling
    const agreed = panel?.agreedFee;
    const cost = await deps.refundQuote?.().catch(() => null); // unreadable: the refund itself will say so
    if (cost && cost.surcharge > (panel ? cost.min : UNSEEN_REFUND_FEE)) {
      if (deps.credit && cost.fee >= deps.credit.get()) return { status: "fee_over", fee: cost.fee };
      if (agreed === undefined || !withinAgreed(cost.fee, cost.surcharge, agreed)) return { status: "fee", fee: cost.fee };
    }
    // Money at Circle first comes back to the wallet; what can't (Circle is down, a deposit made minutes ago) follows with a later refund
    const back = purse ? await purse.recall() : { status: "nothing" as const };
    if (back.status === "pending") return { status: "pending_checks", count: 1 };
    if (deps.book.tasks().length) return { status: "task_open", tasks: taskList() };
    // The credit is read inside refundAll, after a background top-up finished (its lot counts too)
    const r = await deps.spendingWallet.refundAll(deps.credit ? walletCredit : undefined, agreed);
    if (!r.refunded) return { status: "nothing", reason: back.status === "later" || back.status === "failed" ? LEFT_AT_CIRCLE : r.reason };
    const relayFee = r.fee ?? 0n; // deducted from the refund: the unpaid usage fee (0.25% of spent) + the refund-minimum surcharge
    deps.credit?.sub(r.amount + relayFee);
    const fee = relayFee + (purse?.takeFees() ?? 0n); // Circle's fee for bringing the money back is already out of the credit
    history.add({ kind: "refund", at: now(), amount: r.amount, tx: r.txHash, ...(fee ? { fee } : {}), ...(deps.source ? { source: deps.source } : {}) });
    // Partial: a grant's refund failed; the remaining lots wait, and the user can ask again
    const atCircle = purse?.recallable() ?? 0n;
    const partial = atCircle > 0n || (!!deps.credit && walletCredit() > 0n && (await deps.spendingWallet.balance().catch(() => 0n)) > 0n);
    return { status: "refunded", amount: r.amount, fee, tx: r.txHash, ...(partial ? { left: walletCredit() + atCircle } : {}) };
  }
  // Extra balance: USDC in the spending wallet above the credit from the grants (someone sent money to the agent address, or a
  // transfer we never learned about). It is never refunded automatically (the lots say whose money the credit is; nothing says
  // whose this is), so the account's user takes it out by hand, with a wallet signature, to a wallet that gave this agent a grant.
  // The figure is only trustworthy while nothing is moving: 0 while a payment, top-up or refund runs, a check isn't reconciled or
  // an operation's outcome isn't known.
  const unsettled = () => walletChecks() + (deps.extra?.openOps() ?? 0) + (purse?.unsettled() || purse?.busy() ? 1 : 0);
  function extraOf(balance: bigint): bigint {
    if (!deps.extra || !deps.credit || refunding || withdrawing || deps.spendingWallet?.active?.() || unsettled()) return 0n;
    const credit = walletCredit();
    return balance > credit ? balance - credit : 0n;
  }
  // Once per cooldown, unlike the buffer's refund: the relay pays this transaction's gas too, and no top-up opened a cycle the refund
  // minimum would apply to. Persistent; also set when a withdrawal left undecided is confirmed later (tenant.ts).
  const extraCooldown = deps.extraCooldownSeconds ?? 86_400;
  const lastExtra = () => Number(kv.get("refund", "extra-last") ?? 0);
  let withdrawing: Promise<ExtraOutcome> | null = null;
  function withdrawExtra(wallet: Address): Promise<ExtraOutcome> {
    if (refunding) return Promise.resolve({ status: "pending", count: 1 }); // a buffer refund is running: not both at once
    withdrawing ??= doWithdrawExtra(wallet).finally(() => (withdrawing = null));
    return withdrawing;
  }
  async function doWithdrawExtra(wallet: Address): Promise<ExtraOutcome> {
    if (!deps.extra || !deps.credit || !deps.spendingWallet) return { status: "not_configured" };
    if (extraCooldown > 0 && lastExtra() && now() - lastExtra() < extraCooldown)
      return { status: "cooldown", nextAt: lastExtra() + extraCooldown, hours: Math.round(extraCooldown / 3600) };
    if (deps.book.tasks().length) return { status: "task_open", tasks: taskList() };
    const grant = await deps.extra.grantOf(wallet);
    if (!grant || grant.owner.toLowerCase() !== wallet.toLowerCase()) return { status: "no_grant" };
    await reconcile().catch(() => {}); // also settles operations left open
    if (unsettled() || deps.spendingWallet.active?.()) return { status: "pending", count: Math.max(1, unsettled()) };
    if (deps.book.tasks().length) return { status: "task_open", tasks: taskList() }; // a task opened while reconciling
    const balance = await deps.spendingWallet.balance();
    const credit = walletCredit();
    // Checked again after the read: a payment or top-up that started meanwhile makes the difference meaningless
    if (unsettled() || deps.spendingWallet.active?.() || deps.book.tasks().length) return { status: "pending", count: Math.max(1, unsettled()) };
    const extra = balance > credit ? balance - credit : 0n;
    if (extra === 0n) return { status: "nothing" };
    const r = await deps.extra.withdraw(grant, extra);
    const tx = r.txHash ?? "unknown";
    // "extra" as the source tells this row apart from a buffer refund (the credit didn't change)
    if (r.amount + r.fee > 0n) history.add({ kind: "refund", at: now(), amount: r.amount, tx, ...(r.fee ? { fee: r.fee } : {}), source: "extra" });
    if (r.pending) return { status: "pending", count: Math.max(1, unsettled()) };
    // Everything left (to the wallet and the fee): the cooldown starts and the reported surplus is forgotten. A part that
    // didn't go (the fee went, the refund's signature expired unused) can be asked for again.
    if (r.amount + r.fee === extra) {
      kv.set("refund", "extra-last", String(now()));
      kv.delete("surplus", "reported");
    }
    return { status: "withdrawn", amount: r.amount, fee: r.fee, tx };
  }
  // A requested refund that had to wait for a check is remembered (persistent) and done by the minute job once the check is settled.
  // A new task drops it: its payments need the money.
  const wanted = { get: () => kv.get("refund", "wanted") !== undefined, set: () => kv.set("refund", "wanted", String(now())), drop: () => kv.delete("refund", "wanted") };
  async function refundWallet(requested = false): Promise<string> {
    const r = await refundBuffer();
    if (requested) r.status === "pending_checks" ? wanted.set() : wanted.drop();
    switch (r.status) {
      case "not_configured":
        return "refund not configured";
      case "fee":
        return `no refund yet: the network is expensive right now, so a refund would cost the user ${fmt(r.fee)} in fees, and only the user can agree to that: ` +
          `if they want the money now, ask them to take it back on the panel's Wallet page (${new URL("/app/agents", deps.panelUrl ?? "https://app.allotr.xyz").href}). ` +
          `Otherwise the money stays in the spending wallet for the next tasks; ask again later, or it's refunded automatically when unused, once the network is cheaper.`;
      case "fee_over":
        return `no refund: the network is expensive right now and a refund would cost more in fees (${fmt(r.fee)}) than there is in the spending wallet. The money stays there for the next tasks; ask again later.`;
      case "task_open":
        return `no refund: another task is open (${r.tasks}); the buffer stays for it. It's refunded when the last task closes or when idle.`;
      case "pending_checks":
        return `refund postponed: the checks of ${r.count} payments haven't reconciled yet; the money goes back by itself once they have (usually within 5 minutes), unless a new task is started`;
      case "nothing":
        return `no refund: ${r.reason}`;
      case "refunded":
        return `${fmt(r.amount)} in the spending wallet was refunded to the user${r.fee ? ` (fees of ${fmt(r.fee)} deducted: the unpaid usage fee, the refund minimum${deps.gateway?.offered ? " and Circle's withdrawal fee" : ""})` : ""} (tx ${r.tx})` +
          (r.left !== undefined ? `. This was a partial refund: ${fmt(r.left)} couldn't be sent yet; ask again to retry (or it's retried automatically when idle)` : "");
    }
  }

  // The server calls this periodically: (1) closes tasks untouched for a long time (forgotten sessions),
  // (2) refunds the buffer to the user if there are no tool calls at all.
  async function idleTick(): Promise<string | null> {
    if (wanted.get() && !walletChecks() && !refunding) {
      try {
        const r = await refundWallet(true);
        if (!wanted.get()) return `postponed refund: ${r}`;
      } catch (e) {
        wanted.drop(); // not hammered every minute: the user can ask again, or the idle refund takes it
        throw e;
      }
    }
    if (!deps.idleRefundSeconds) return null;
    const closed = deps.book
      .tasks()
      .filter((t) => now() - (taskSeen.get(t.id) ?? t.createdAt) >= deps.idleRefundSeconds!)
      .map((t) => (deps.book.endTask(t.id), forgetTask(t.id), `#${t.id}`));
    const head = closed.length ? `idle tasks closed: ${closed.join(", ")}` : null;
    if (now() - activity.get() < deps.idleRefundSeconds || deps.book.tasks().length) return head;
    // The local credit first: every idle account would otherwise cost an RPC balance read each minute.
    const recall = !!purse?.recallDue();
    if (!deps.spendingWallet || (deps.credit && walletCredit() === 0n && !recall)) return head; // no money from this grant to refund
    if (deps.deferIdleRefund && (await deps.deferIdleRefund())) return head; // retried on the next tick
    if (!recall && (await deps.spendingWallet.balance()) === 0n) return head;
    if (((await deps.refundQuote?.().catch(() => null))?.surcharge ?? 0n) > UNSEEN_REFUND_FEE) return head; // too expensive to go unseen: also retried
    const r = await refundWallet();
    return head ? `${head}; ${r}` : r;
  }

  const usdc = (s: string) => {
    if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new BookError(`invalid USDC amount: ${s}`);
    return parseUnits(s, 6);
  };
  const wrap = async (fn: () => Promise<string> | string): Promise<ToolResult> => {
    activity.touch();
    try {
      return { text: await fn() };
    } catch (e) {
      return { text: redactRpc((e as Error).message), isError: true };
    }
  };

  const alertLines = (alerts: Alert[]) =>
    alerts.map((a) =>
      a.severity === "pause"
        ? `⚠ unusual behavior (${a.agent}, ${a.kind}): ${a.message}. ${a.agent} paused: its payments need approval until the user says "resume" in the panel.`
        : a.kind === "budget"
          ? `ⓘ info (${a.agent}): ${a.message}. If that's expected, continue; otherwise you can take back the remaining share with release_budget.`
          : `ⓘ attention (${a.agent}, ${a.kind}): ${a.message}. Payments continue; stop this behavior if it's unnecessary.`,
    );

  // Detailed report of a single task (check_budget).
  async function taskReport(taskId: number): Promise<string> {
    const t = deps.book.task(taskId)!;
    const rows = deps.book.list(taskId).map(
      (a) =>
        `  ${a.agent}: allocated ${fmt(a.allocated)}, spent ${fmt(a.spent)}` +
        (a.pending ? `, pending ${fmt(a.pending)}` : "") +
        `, remaining ${fmt(a.allocated - a.spent - a.pending)} · ${summary(taskId, a.agent)}`,
    );
    const pend = deps.book.pendingTotal(taskId);
    const lines = [
      `task #${t.id}: "${t.title}"`,
      `budget ${fmt(t.budget)} · allocated ${fmt(deps.book.allocatedTotal(taskId))} · unallocated ${fmt(deps.book.unallocated(taskId))} · spent ${fmt(deps.book.spentTotal(taskId))}` +
        (pend ? ` · pending ${fmt(pend)}` : ""),
      rows.length ? `shares:\n${rows.join("\n")}` : "no shares allocated yet",
    ];
    if (pend)
      lines.push("pending = the amount whose payment failed but whose signed check can still be cashed until it expires; after that (~5 min) it's checked on-chain and returned." +
        (purse && pending.size > walletChecks() ? " A tiny payment made through Circle Gateway can take up to 7 days." : ""));
    const prefix = `#${taskId}/`;
    const waiting = approvals.pending().filter((a) => a.agent.startsWith(prefix));
    if (waiting.length)
      lines.push(`awaiting user approval:\n${waiting.map((a) => `  #${a.id} ${a.agent} ${fmt(a.amount)}${a.payTo ? ` to ${a.payTo} for ${a.method}` : ""} ${a.url} — ${a.reason}`).join("\n")}\n  (approve in the web panel: ${panel})`);
    const paused = anomalies.paused().filter((a) => a.agent.startsWith(prefix));
    if (paused.length) lines.push(`paused sub-agents:\n${paused.map((a) => `  ${a.agent}: ${a.message}`).join("\n")}`);
    const thresholdPct = thresholdPctOf();
    lines.push(thresholdPct > 0n
      ? `large spending threshold: a single payment > ${fmt((t.budget * thresholdPct) / 100n)} (${thresholdPct}% of the budget) needs user approval (the user can change it in the panel)`
      : "large payment approval turned off by the user: the limits are the task budget and the on-chain limit")
    const sp = deps.settings?.get().shareApprovalPct ?? 0;
    if (sp) lines.push(`share approval: a payment that would exceed ${sp}% of a sub-agent's share needs user approval (once approved, the rest in that task is free)`);
    return lines.join("\n");
  }

  async function walletLine(): Promise<string | null> {
    if (!deps.spendingWallet) return null;
    const b = deps.settings?.get();
    const l = b ? effectiveLimits(b) : undefined; // what's actually applied (an old record is raised/clipped), not the saved record
    return (
      `spending wallet (automatic top-ups, shared by all tasks): ${fmt(await deps.spendingWallet.balance())}` +
      (l ? ` · topped up to ${fmt(l.target)} when it drops below ${fmt(l.threshold)} (in the background; buffer cap ${fmt(maxBuffer)})` : "") +
      (purse?.balance() ? ` · ${fmt(purse.balance())} at Circle Gateway for payments below 0.01 USDC` : "")
    );
  }

  return {
    // Not an MCP tool: the server calls it periodically
    reconcile,
    idleTick,
    // Not an MCP tool: the panel's "refund the buffer" button (same rules as end_task { refund: true })
    refundBuffer: (agreedFee?: bigint) => refundBuffer({ ...(agreedFee !== undefined ? { agreedFee } : {}) }),
    // Not an MCP tool: a refund is running (the tenant must not be evicted from memory meanwhile)
    refunding: () => refunding !== null || withdrawing !== null,
    // Not MCP tools: the account's work and money, for eviction and deletion (tenant.ts)
    walletChecks,
    walletCredit,
    // Not MCP tools: the panel's extra balance (see extraOf above): the figure for a balance already read, and its withdrawal
    extraOf,
    withdrawExtra,
    // Not an MCP tool: the extra balance was taken out a moment ago, so what has come since can't be taken out yet
    extraTaken: () => extraCooldown > 0 && now() - lastExtra() < extraCooldown,
    // Not an MCP tool: used by the HTTP approval endpoints (server.ts)
    approvals,
    anomalies,
    history, // Not an MCP tool: the panel's spending history
    /**
     * Not an MCP tool: the panel's receipts. For each task: its title (none for tasks older than this record), whether it's still
     * open, and the total of its payments that match the filter (the list itself may be cut by its limit).
     */
    taskTotals: (ids: number[], filter: HistoryFilter) =>
      ids.map((id) => {
        const open = deps.book.task(id);
        const s = history.summary({ ...filter, taskId: id, kind: "payment" });
        return { id, title: open?.title ?? kv.get("task-title", String(id)) ?? null, open: !!open, paid: s.payments, count: s.count };
      }),
    /** Not an MCP tool: the open tasks with every sub-agent's share, for the panel's picture of today. */
    openTasks: () => deps.book.tasks().map((x) => ({ ...x, shares: deps.book.list(x.id) })),
    // Not an MCP tool: the panel's settings endpoints (the signature is verified in server.ts)
    settings: {
      get: () => deps.settings?.get() ?? null,
      get max() {
        return maxBuffer;
      },
      gatewayAvailable: !!deps.gateway?.offered, // can this server make tiny payments through Circle Gateway at all?
      refresh: () => refreshBufferCap(true), // the current cap before the panel reads/saves settings
      set(b: McpSettings, deadline: bigint): McpSettings {
        if (!deps.settings) throw new BookError("settings not configured");
        validateSettings(b, maxBuffer);
        const saved = deps.settings.set(b, deadline);
        applySettings(saved);
        if (!gatewayOn() && purse?.recallDue() && !refunding) void purse.recall().catch(() => {}); // turned off: the money comes back (retried by the minute job)
        return saved;
      },
    },

    end_task: ({ task_id, refund }: { task_id?: number; refund?: boolean }) =>
      wrap(async () => {
        // No task left but the user wants the money back (a refund that was partial or too expensive before): nothing to close
        if (refund && task_id === undefined && !deps.book.tasks().length) return await refundWallet(true);
        const id = resolveTask(task_id);
        const r = deps.book.endTask(id);
        forgetTask(id);
        const lines = [
          `task #${id} closed: "${r.task.title}" · budget ${fmt(r.task.budget)} · spent ${fmt(r.spent)}` + (r.pending ? ` · pending ${fmt(r.pending)}` : ""),
        ];
        if (refund) {
          try {
            lines.push(await refundWallet(true));
          } catch (e) {
            // The task is closed either way; the money stays in the spending wallet and nothing is lost.
            lines.push(`the refund didn't go through (${plain(redactRpc((e as Error).message), 120)}); the money stays in the spending wallet. Ask again later, or it's refunded automatically when unused.`);
          }
        }
        else if (deps.spendingWallet)
          lines.push(
            `${fmt(await deps.spendingWallet.balance())} left in the spending wallet; it waits for the next tasks` +
              (deps.idleRefundSeconds ? `, refunded to the user automatically if unused for ${Math.round(deps.idleRefundSeconds / 3600)} hours` : "") + ".",
          );
        return lines.join("\n");
      }),

    start_task: ({ title, budget_usdc }: { title: string; budget_usdc: string }) =>
      wrap(() => {
        assertRegion();
        if (!(deps.pro?.() ?? true) && deps.book.tasks().length >= 1)
          throw new BookError("this account is on the free plan: one task at a time (concurrent tasks are a Pro feature). End the open task first with end_task.");
        const t = deps.book.startTask(title, usdc(budget_usdc));
        wanted.drop();
        taskSeen.set(t.id, now());
        const others = deps.book.tasks().length - 1;
        return (
          `task #${t.id} started: "${t.title}", budget ${fmt(t.budget)}. Pass task_id: ${t.id} in all calls for this task ` +
          `(give it to sub-agents too, with their own names). Now give the sub-agents shares with allocate_budget.` +
          (others ? ` (There are ${others} other open tasks on this server; don't touch them.)` : "")
        );
      }),

    check_budget: ({ task_id }: { task_id?: number } = {}) =>
      wrap(async () => {
        const rec = await reconcile().catch(() => null); // a reconciliation error shouldn't block the report
        const open = deps.book.tasks();
        const lines: string[] = [];
        if (task_id !== undefined || open.length === 1) {
          lines.push(await taskReport(resolveTask(task_id)));
        } else if (open.length === 0) {
          lines.push(`no active task. Per-task cap: ${fmt(deps.book.maxTaskBudget)}. Start with start_task.`);
        } else {
          lines.push(
            `open tasks (give task_id for details):\n` +
              open.map((t) => `  #${t.id} "${t.title}": budget ${fmt(t.budget)}, allocated ${fmt(t.allocated)}, spent ${fmt(t.spent)}`).join("\n"),
          );
        }
        if (rec && (rec.released || rec.settled)) lines.push(`reconciliation: ${fmt(rec.released)} returned to shares, ${fmt(rec.settled)} confirmed as spent`);
        const w = await walletLine();
        if (w) lines.push(w);
        return lines.join("\n");
      }),

    allocate_budget: ({ task_id, agent, amount_usdc }: { task_id?: number; agent: string; amount_usdc: string }) =>
      wrap(() => {
        const id = resolveTask(task_id);
        if (!(deps.pro?.() ?? true) && deps.book.list(id).some((x) => x.agent !== agent))
          throw new BookError("this account is on the free plan: one agent per task (sub-agents with their own shares are a Pro feature). Give the share to the same agent.");
        const a = deps.book.allocate(id, agent, usdc(amount_usdc));
        return `task #${id} · ${agent}'s share: ${fmt(a.allocated)} (unallocated remaining ${fmt(deps.book.unallocated(id))})`;
      }),

    release_budget: ({ task_id, agent }: { task_id?: number; agent: string }) =>
      wrap(() => {
        const id = resolveTask(task_id);
        return `task #${id} · ${fmt(deps.book.release(id, agent))} from ${agent}'s share returned to the pool (unallocated ${fmt(deps.book.unallocated(id))})`;
      }),

    list_services: ({ query }: { query?: string } = {}) =>
      wrap(async () => {
        const wordings = (query ?? "").split(";").map((w) => w.trim()).filter(Boolean).slice(0, 3); // "package tracking; parcel status"
        const endpoints = await sampleCatalog(http, new URL("/", deps.apiBase).toString(), now());
        const lines = [
          `Allotr sample API (with path in paid_fetch):`,
          ...endpoints.map((e) => `  ${e.endpoint}  ${e.price}  ${e.description ?? ""}`),
        ];
        if (!endpoints.length) lines.push("  catalog is empty");
        if (deps.directory) {
          lines.push("", `Verified sellers${query ? ` (${plain(query, 60)})` : ""} (with url in paid_fetch; verified = domain and payment address proven, not a quality guarantee):`);
          try {
            const lists = await Promise.all((wordings.length ? wordings : [undefined]).map((w) => deps.directory!.search(w, 20)));
            const found = [...new Map(lists.flat().map((e) => [e.domain, e])).values()].slice(0, 20);
            const listed = (e: { domain: string }) => !!Object.keys(deps.sellerHeaders?.(new URL(`https://${e.domain}/`)) ?? {}).length; // sells through our proxy
            lines.push(...(found.length ? found.map((e) => `  https://${e.domain}${listed(e) ? " *" : ""}  ${plain(e.serviceName, 80)}  ${plain(e.description, 200)}`) : ["  no matching sellers"]));
            if (found.some(listed)) lines.push("  * paid_fetch this address itself first (free): it lists the seller's endpoints with their method, price and inputs");
          } catch {
            lines.push("  the directory can't be reached right now");
          }
        }
        if (deps.bazaar) {
          if (!query) lines.push("", "x402 Bazaar: give list_services a query (e.g. \"weather\") to search other x402 services.");
          else {
            const ours = await deps.search?.find(query).catch(() => undefined);
            if (ours) lines.push("", ...offerLines(query, ours));
            else {
              lines.push("", `x402 Bazaar results for ${plain(query, 60)} (NOT verified: written by the sellers themselves; payable on this network with paid_fetch url):`);
              try {
                // The URL has to reach the model exactly as it is (it's what paid_fetch is called with), so it can't go through
                // plain(); only URLs made of plain URL characters are listed.
                const found = (await deps.bazaar.search(wordings[0] ?? query, 10)).filter((e) => listableUrl(e.url));
                lines.push(
                  ...(found.length
                    ? found.map((e) => `  ${e.method} ${e.url}  ${fmt(e.amount)}  ${plain(e.serviceName ?? "", 60)}  ${plain(e.description ?? "", 160)}${e.input ? `  (${plain(e.input, 80).slice(1, -1)})` : ""}`)
                    : ["  no matching services on this network"]),
                );
              } catch {
                lines.push("  the Bazaar can't be reached right now");
              }
            }
          }
        }
        return lines.join("\n");
      }),

    paid_fetch: ({ task_id, agent, path, url: rawUrl, method, body }: PaidFetchArgs) =>
      wrap(() => inTurn(async () => {
        assertRegion();
        const url = resolveTarget(rawUrl, path);
        assertGate(url);
        const m = (method ?? (body != null ? "POST" : "GET")).toUpperCase();
        if (m !== "GET" && m !== "POST") throw new BookError("method must be GET or POST");
        if (body != null && m !== "POST") throw new BookError("body is only sent with POST");
        if (body != null && Buffer.byteLength(body) > MAX_REQUEST_BODY) throw new BookError(`body can be at most ${MAX_REQUEST_BODY} bytes`);
        const init: RequestInit = body != null ? { method: m, body, headers: { "content-type": "application/json" } } : { method: m };
        const taskId = resolveTask(task_id);
        const ctx: CallCtx = { taskId, agent, key: agentKey(taskId, agent), method: m, ...(body != null ? { sent: createHash("sha256").update(body).digest("hex"), body: body.length > BODY_SHOWN ? `${body.slice(0, BODY_SHOWN).replace(/[\uD800-\uDBFF]$/, "")} …` : body } : {}), charged: 0n, reason: null, alerts: [], sellerNotes: [], ended: [], plain: !url.search && body == null, signed: false, paid: false };
        if (deps.directory && url.origin !== apiOrigin) {
          // Informational (open mode): no line if the directory is unreachable, the payment isn't blocked.
          ctx.seller = await deps.directory.lookup(url.hostname).then((e) => e ?? null, () => undefined);
          if (ctx.seller === null) ctx.sellerNotes.push(`ⓘ info: ${url.hostname} isn't in the verified seller directory (domain and payment address not proven)`);
          else if (ctx.seller?.status === "suspended") ctx.sellerNotes.push(`⚠ attention: ${url.hostname} is suspended in the verified seller directory`);
        }
        const withAlerts = (text: string) => [text, ...ctx.sellerNotes, ...alertLines(ctx.alerts)].join("\n");
        try {
          const res = await als.run(ctx, () => pf(url.toString(), init));
          const answer = readAnswer(await bytesOf(res), res.headers, url.toString(), !!ctx.cut);
          const { bytes } = answer;
          const body = answer.text ? headOf(bytes, SHOWN_CHARS) : "";
          const h = res.headers.get(HEADERS.paymentResponse);
          const receipt = h ? safeDecode<SettleResponse>(h) : undefined; // seller-supplied: a malformed header must not throw
          // Digest of the paid content: is the same data being bought again from different URLs? (waste warning)
          if (receipt?.success) note(ctx, anomalies.content(ctx.key, url.toString(), createHash("sha256").update(bytes).digest("hex")));
          // The amount shown is what WE signed (ctx.charged), never the seller's receipt.amount; the tx hash is clipped to its shape.
          const id = String(receipt?.transaction ?? "");
          const tx = (ctx.viaGateway ? isGatewayTransferId(id) : /^0x[0-9a-fA-F]{64}$/.test(id)) ? id : "unknown";
          const paid = ctx.paid
            ? `paid ${fmt(ctx.charged)} (${ctx.viaGateway ? "Circle Gateway transfer" : "tx"} ${tx})`
            : ctx.charged
              ? ctx.notCharged
                ? `not charged; ${fmt(ctx.charged)} comes back to the share ${ctx.viaGateway ? "when its signature runs out" : "within about 5 minutes"}`
                : `payment not settled${receipt?.errorReason ? ` (${plain(receipt.errorReason, 60)})` : ""}; ${fmt(ctx.charged)} pending, ${ctx.viaGateway ? "checked with Circle in the background" : "checked on-chain and returned when the check expires"}`
              : "free";
          // Whole texts up to 1 MB are looked into; of a longer one or a file only whether there is something
          const seen = !answer.text ? "file" : bytes.length <= 1_000_000 ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString() : notBlank(bytes) ? "text" : "";
          if (ctx.paid && ctx.payTo && url.origin !== apiOrigin) deps.gate?.bought({ host: url.hostname, payTo: ctx.payTo, type: answer.text ? "text" : answer.type, bytes: bytes.length });
          const odd = ctx.paid ? oddAnswer(res.status, res.headers.get("content-type"), seen) : undefined;
          if (odd) {
            ctx.sellerNotes.push(answerNote(odd));
            if (ctx.tx) history.oddAnswer(ctx.tx, odd);
          }
          const head = withAlerts(`HTTP ${res.status} · ${paid} · ${agent} share remaining ${fmt(deps.book.remaining(taskId, agent))}`);
          if (!bytes.length) return head;
          const shown = Buffer.byteLength(body);
          const notes: string[] = [];
          if (ctx.cut) notes.push(`⚠ attention: only the first ${sizeOf(bytes.length)} of the answer arrived, the end is missing: ${CUT[ctx.cut]}`);
          if (shown < bytes.length) {
            const what = answer.text ? `the answer is ${sizeOf(bytes.length)} of text; below are its first ${sizeOf(shown)}` : `the answer is a file (${answer.type}, ${sizeOf(bytes.length)}), not text`;
            // A signed payment may still be taken, so its answer is kept like a paid one
            const keep = ctx.signed && !ctx.notCharged;
            const kept = keep ? await deps.answers?.keep(bytes, { text: answer.text, type: answer.type, name: answer.name, host: url.hostname, ...(ctx.payTo ? { payTo: ctx.payTo } : {}) }, ctx.paid).catch(() => null) : undefined;
            if (kept)
              notes.push(
                `ⓘ info: ${what}. ` +
                  (answer.text ? `The rest is already paid for: read on with read_answer (answer_id: ${kept.id}, from: ${shown}), don't buy it again. As a whole: ` : `Download it, or give the user this link: `) +
                  `${kept.url} (works for up to ${deps.answers!.hours} hours, for anyone who has the link; Allotr hasn't checked what is in it)`,
              );
            else if (keep) notes.push(`⚠ attention: ${what}. The rest couldn't be kept this time`);
            else notes.push(`ⓘ info: ${what}. Nothing was paid for it, so the rest isn't kept${answer.text ? "" : "; the address can be opened directly"}`);
          }
          return [head, ...notes].join("\n") + (body ? `\n\n${between(url.host, body)}` : "");
        } catch (e) {
          if (e instanceof PolicyRejectedError && ctx.approval) {
            const a = ctx.approval;
            throw new BookError(
              withAlerts(
                `APPROVAL REQUIRED (#${a.id}): ${a.reason}. No payment was made. The payment: ${fmt(a.amount)}${a.payTo ? ` to ${a.payTo}` : ""} for ${ctx.method} ${a.url}. ` +
                  (ctx.otherAddress ? `The user approved #${ctx.otherAddress.id} for ${ctx.otherAddress.payTo}, but the seller asks for payment to another address now: tell the user. If it names a new address every time, only a higher approval threshold in the panel's settings lets such a payment through. ` : "") +
                  (ctx.newSeller ? `A cheaper call there, or a seller the user has bought from before, needs no approval; the user can turn this rule off in the panel under Settings > Security. ` : "") +
                  `Ask the user to approve this payment with their wallet in the Allotr panel (${panel}); ` +
                  `after approval call paid_fetch again with the same parameters (task_id, agent, url/path, method, body). ` +
                  `You can't give the approval yourself; don't assume the user approved.`,
              ),
            );
          }
          if (e instanceof PolicyRejectedError && ctx.reason) throw new BookError(withAlerts(`no payment made: ${ctx.reason}`));
          if (e instanceof PolicyRejectedError) throw new BookError(`rejected by policy: ${e.rejections.map((r) => r.reason).join("; ")}`);
          if (!ctx.signed) {
            // Nothing was signed (top-up / budget / chain read / signer error): the charged share is safely returned.
            if (ctx.charged > 0n) deps.book.refund(agent, ctx.charged, taskId);
            if (e instanceof BudgetExceededError || e instanceof TopUpError || ctx.charged > 0n) throw new BookError(withAlerts(`no payment made: ${redactRpc((e as Error).message)}`));
            throw e;
          }
          if (ctx.paid) {
            // Paid (a receipt arrived) but reading the response failed afterwards.
            throw new BookError(withAlerts(`paid ${fmt(ctx.charged)} but the response couldn't be read (${plain((e as Error).message, 80)}); don't retry automatically, the payment is done`));
          }
          // Signed, then the request failed (timeout, response too large, connection reset): the check may still be cashed.
          // The share stays pending; reconcile decides on-chain after the check expires. Counted as unsettled for the anomaly rule.
          if (!ctx.unpaidNoted) note(ctx, anomalies.unpaid(ctx.key, url.toString()));
          throw new BookError(
            withAlerts(
              `a signed payment of ${fmt(ctx.charged)} is pending (the request failed: ${plain((e as Error).message, 80)}); ` +
                `don't retry this call — check_budget will reconcile it ${ctx.viaGateway ? "once Circle says whether it was taken (about 5 minutes)" : "once the check expires (~5 min)"}`,
            ),
          );
        } finally {
          for (const end of ctx.ended) end();
          if (!ctx.signed || ctx.notCharged) ctx.uncount?.();
          if (ctx.held !== undefined && !ctx.signed) approvals.release(ctx.held); // nothing was signed: the approval wasn't used
        }
      })),

    read_answer: ({ answer_id, from }: { answer_id: string; from?: number }) =>
      wrap(async () => {
        const part = await deps.answers?.read(answer_id, from ?? 0, SHOWN_CHARS).catch(() => null);
        if (!part) throw new BookError(`no such answer: it was kept for at most ${deps.answers?.hours ?? 24} hours after it was bought. The answer_id is in the paid_fetch result; nothing was paid for this call`);
        const { meta } = part;
        if (!meta.text) throw new BookError(`this answer is a file (${meta.type}, ${sizeOf(meta.size)}), not text. Download it: ${part.url}`);
        const place = `bytes ${part.from} to ${part.to} of ${meta.size} · free, already paid for`;
        if (!part.text) return `${place} · this is the end of the answer`;
        return `${place} · ${part.to < meta.size ? `read on with read_answer (answer_id: ${answer_id}, from: ${part.to})` : "this is the end of the answer"}\n\n${between(meta.host, part.text)}`;
      }),
  };
}

export type Tools = ReturnType<typeof createTools>;

/** Outcome of a buffer refund (the AI tool turns it into text, the panel into a coded response). */
export type RefundOutcome =
  | { status: "refunded"; amount: bigint; fee: bigint; tx: string; left?: bigint } // left: a partial refund, this much still waits
  // The network is expensive: a refund pays `fee` in all. "fee": it goes once the user agrees to that (in the panel); "fee_over": it would take all there is
  | { status: "fee" | "fee_over"; fee: bigint }
  | { status: "task_open"; tasks: string }
  | { status: "pending_checks"; count: number }
  | { status: "nothing"; reason: string }
  | { status: "not_configured" };

/** Outcome of withdrawing the extra balance (money in the agent wallet no credit lot covers) from the panel. */
export type ExtraOutcome =
  | { status: "withdrawn"; amount: bigint; fee: bigint; tx: string } // amount: what reached the wallet (0 when the fee took it all)
  | { status: "cooldown"; nextAt: number; hours: number }
  | { status: "task_open"; tasks: string }
  | { status: "pending"; count: number } // checks unreconciled, a top-up/refund running or its outcome unknown (this one's too)
  | { status: "nothing" }
  | { status: "no_grant" } // the wallet gave this agent no grant: the relay has no way to send it there
  | { status: "not_configured" };
