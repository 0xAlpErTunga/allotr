// Panel API (hosted mode): works with the browser session (cookie); the panel is served from the SAME origin as the MCP service.
//
//   GET  /api/me                 account, linked wallets, orchestrator address, grants (with their on-chain remaining), CSRF token
//   POST /api/wallets            new wallet: the new wallet's SIWE signature + (if the account has wallets) a linked wallet's
//                                EIP-712 `LinkWallet` approval
//   POST /api/wallets/remove     remove a wallet: a linked wallet's `UnlinkWallet` signature. The account's other browsers are signed
//                                out and the AI tools that wallet connected are disconnected; the account's email is told
//   POST /api/wallets/order      source order: a linked wallet's `WalletOrder` signature (deadline increasing → no replay)
//   POST /api/email/start        send a confirmation code to the address to add (or to replace the account's email with)
//   POST /api/email              save it: the code + (if the account has wallets) a linked wallet's `SetEmail` signature;
//                                the previous address is told about the change
//   POST /api/account/delete     delete the account: a linked wallet's `DeleteAccount` signature (no wallets: a code from
//                                /api/account/delete/start); refused while the agent wallet holds money or work is in flight
//   POST /api/buffer/withdraw-extra  send the agent wallet's extra balance (money no grant's credit covers) to a linked wallet that
//                                gave the orchestrator a grant: that wallet's `WithdrawExtra` signature
//   POST /api/buffer/refund      refund the agent's spending wallet to the grant owners (same rules as end_task { refund: true };
//                                no wallet signature: the money can only go back to the owners' own wallets)
//   GET  /api/apps               connected apps (OAuth clients)
//   POST /api/apps/revoke        disconnect (revoke all tokens)
//   POST /api/apps/prune         disconnect the same tool's old entries (the newest of each group stays)
//   /api/facilitator/*           hosted facilitator section (facilitator-panel.ts; if configured)
//   /api/plan/*                  Pro subscription (plan-panel.ts; if configured)
//   /api/sell*, /api/admin/sell*  selling without code (sell-panel.ts; if configured)
//   /api/purchases/*, /api/admin/buyer-reports*  problems buyers report (buyer-reports.ts)
//   /api/sellers/*               verified seller directory (directory-panel.ts; if configured)
//   GET  /api/market?q=          Market page: verified sellers + x402 catalog results (market.ts; read-only, never pays)
// Session POSTs require `x-csrf-token` and check the origin.
//
// Why removing a wallet also needs a signature (the design said "free"): someone who takes over the email could remove all wallets,
// link their own wallet as the "first wallet", then approve large payments themselves and drain the buffer in the spending
// wallet. With the signature requirement, the email alone can't lead to money movement.

import type { SignupStats } from "./signup-stats.ts";
import { inviteMax, inviteUses, type Invite, type Invites } from "./invites.ts";
import { TERMS_VERSION } from "./terms.ts";
import type { Context, Hono } from "hono";
import { getCookie } from "hono/cookie";
import { formatUnits, getAddress, isAddress, isHex, type Address, type Hex } from "viem";
import { decisionDomain } from "./approvals.ts";
import { clearSessionCookie, codeBrowser, sessionToken, type WalletNotice } from "./oauth-http.ts";
import { UnauthorizedError, minuteLimiter, type TenantView } from "./server.ts";
import { normalizeEmail, type EmailLogin, type Sessions } from "./login.ts";
import { LANG_COOKIE, isPageLang, pickLang, type PageLang } from "./auth-pages.ts";
import { assertFirstWalletSignIn, type AccountService } from "./accounts.ts";
import { LOGO_PATH, type Logos } from "./logos.ts";
import { sameSecret, type OAuthServer } from "./oauth.ts";
import type { SiweService } from "./siwe.ts";
import type { KvStore } from "./store.ts";
import { UsedSignatures } from "./used-signatures.ts";
import type { ExtraOutcome, RefundOutcome } from "./tools.ts";
import { AccountError } from "./sqlite.ts";
import { SiweError } from "./siwe.ts";
import { mountFacilitatorPanel, type FacilitatorPanelOptions } from "./facilitator-panel.ts";
import { mountPlanPanel } from "./plan-panel.ts";
import { mountSellPanel } from "./sell-panel.ts";
import type { SellService } from "./sell.ts";
import { sellTypes } from "@allotrxyz/sell-proxy/listing";
import type { MarketResponse } from "./market.ts";
import type { SubscriptionService } from "./subscriptions.ts";
import { mountDirectoryPanel, mountReputationPanel } from "./directory-panel.ts";
import { mountGuardPanel, type GuardPanel } from "./guard-panel.ts";
import type { SellerDirectory } from "./directory.ts";
import type { Reputation } from "./reputation.ts";
import { mountBuyerReports, type BuyerReports } from "./buyer-reports.ts";
import type { RegionGate } from "./regions.ts";
import { ApiError, apiErrorBody, apiErrorJson, assertNotSanctioned, capMap, MAX_LIMITER_KEYS, network, type ApiErrorCode, type ApiErrorParams, type SanctionsCheck } from "@allotrxyz/shared";

export const walletTypes = {
  LinkWallet: [{ name: "account", type: "string" }, { name: "wallet", type: "address" }, { name: "deadline", type: "uint256" }],
  UnlinkWallet: [{ name: "account", type: "string" }, { name: "wallet", type: "address" }, { name: "deadline", type: "uint256" }],
  WalletOrder: [{ name: "account", type: "string" }, { name: "order", type: "string" }, { name: "deadline", type: "uint256" }],
  // Adding/changing the account email: notices and sign-in codes go there, so it changes only with a wallet signature (someone
  // holding a session alone can't move the account's email to their own address).
  SetEmail: [{ name: "account", type: "string" }, { name: "email", type: "string" }, { name: "deadline", type: "uint256" }],
  // Deleting the account: an email session alone isn't enough when the account has wallets.
  DeleteAccount: [{ name: "account", type: "string" }, { name: "deadline", type: "uint256" }],
  // Taking out money in the agent wallet that no grant's credit covers: it goes to `wallet`, which signs for it itself (a
  // session alone can't decide where money of unknown origin goes).
  WithdrawExtra: [{ name: "account", type: "string" }, { name: "wallet", type: "address" }, { name: "deadline", type: "uint256" }],
  // Facilitator section (facilitator-panel.ts)
  CreateApiKey: [{ name: "account", type: "string" }, { name: "name", type: "string" }, { name: "deadline", type: "uint256" }],
  RevokeApiKey: [{ name: "account", type: "string" }, { name: "keyId", type: "string" }, { name: "deadline", type: "uint256" }],
  AddPayTo: [{ name: "account", type: "string" }, { name: "address", type: "address" }, { name: "deadline", type: "uint256" }],
  RemovePayTo: [{ name: "account", type: "string" }, { name: "address", type: "address" }, { name: "deadline", type: "uint256" }],
  // Adding/removing a webhook URL: where notifications go changes only with a wallet signature (someone who takes over the email
  // can't redirect the seller's notifications to their own server).
  AddWebhook: [{ name: "account", type: "string" }, { name: "url", type: "string" }, { name: "events", type: "string" }, { name: "deadline", type: "uint256" }],
  RemoveWebhook: [{ name: "account", type: "string" }, { name: "webhookId", type: "string" }, { name: "deadline", type: "uint256" }],
  // Admin (reputation, T4): the decision to clear/keep a flag is signed with the admin's linked wallet.
  ReviewReport: [
    { name: "account", type: "string" }, { name: "kind", type: "string" }, { name: "value", type: "string" },
    { name: "decision", type: "string" }, { name: "note", type: "string" }, { name: "deadline", type: "uint256" },
  ],
  // Admin, security (guard-panel.ts). Stopping needs no signature; opening, closing an account and closing or opening a seller do.
  GuardDecision: [{ name: "account", type: "string" }, { name: "action", type: "string" }, { name: "target", type: "string" }, { name: "note", type: "string" }, { name: "deadline", type: "uint256" }],
  BlockSeller: [{ name: "account", type: "string" }, { name: "action", type: "string" }, { name: "targets", type: "string" }, { name: "reason", type: "string" }, { name: "deadline", type: "uint256" }],
  // Selling without code (sell-panel.ts)
  ...sellTypes,
} as const;
export type WalletAction = keyof typeof walletTypes;
export type WalletActionVerifier = (signer: Address, action: WalletAction, message: Record<string, unknown>, signature: Hex) => Promise<boolean>;

// available: toppable on-chain right now (daily/total remaining); dailyLimit: periodic limit converted to a day (0 if revoked/expired).
// resetsAt: when the running period ends and its limit is whole again (only while part of it is used).
// totalLimit / spent: the grant's whole budget and what it has moved so far (live grants only); funds: what the owner's wallet can pay
// right now, min(USDC balance, allowance). Missing when the chain couldn't be read.
export type GrantView = { id: string; owner: Address; expiry: number; revoked: boolean; available: string; dailyLimit: string; totalLimit?: string; spent?: string; funds?: string; resetsAt?: number };

export type PanelOptions = {
  sessions: Sessions;
  accounts: AccountService;
  oauth: OAuthServer;
  siwe: SiweService;
  verifyWallet: WalletActionVerifier;
  chainId: number;
  globalKv: KvStore; // deadlines of source-order signatures (replay protection)
  grants: (account: string) => Promise<GrantView[]>;
  ownedGrantIds?: (owner: Address) => Promise<number[]>; // every grant id this wallet gave (the panel's grant table reads only these)
  buffer?: (account: string) => Promise<bigint>; // USDC in the agent's spending wallet (panel overview)
  atCircle?: (account: string) => bigint; // the agent's money at Circle Gateway a refund would bring back (gateway.ts)
  refundBuffer?: (account: string, agreedFee?: bigint) => Promise<RefundOutcome>; // the panel's "refund the buffer" button; `agreedFee`: what the user saw and said yes to
  /** Extra balance: the part of `balance` (the figure `buffer` just read) no credit lot covers; 0 while it can't be trusted. */
  extra?: (account: string, balance: bigint) => bigint;
  withdrawExtra?: (account: string, wallet: Address) => Promise<ExtraOutcome>; // without it /api/buffer/withdraw-extra 404
  origins: string[]; // origins counted as same-origin
  secureCookies?: boolean; // cookies this module sets are Secure (default: when the first origin, the public URL, is https)
  googleEnabled?: boolean;
  emailLogin?: EmailLogin; // adding/changing the account email (without it /api/email 404)
  emailChanged?: (oldEmail: string, newEmail: string, lang: PageLang) => void; // notice to the previous address
  walletChanged?: WalletNotice; // notice to the account's address when a wallet is added or removed
  facilitator?: FacilitatorPanelOptions; // hosted facilitator section (without it /api/facilitator 404)
  sell?: SellService; // selling without code (sell-panel.ts; without it /api/sell 404)
  plans?: SubscriptionService; // Pro subscription (plan-panel.ts; without it /api/plan 404)
  directory?: SellerDirectory; // seller directory section (without it /api/sellers 404)
  market?: (query: string) => Promise<MarketResponse>; // Market page (market.ts; without it /api/market 404)
  logos?: Logos; // the logos on that page (without it: the sellers' initials)
  reputation?: Reputation; // shared reputation: appeal and admin endpoints (together with directory)
  guard?: GuardPanel; // security engine and closed sellers (guard-panel.ts; without it /api/admin/guard 404)
  buyerReports?: BuyerReports; // problems buyers report (buyer-reports.ts; without it /api/purchases 404)
  admins?: string[] | (() => string[]); // admin account ids (MCP_ADMIN_ACCOUNTS); admin endpoints only for these
  notifyAdmins?: (subject: string, text: string) => void;
  /** Deletes the account after its checks (throws an ApiError such as delete_has_buffer); without it /api/account/delete 404. */
  deleteAccount?: (account: string) => Promise<void>;
  grantCap?: bigint; // beta: the largest total budget a grant may have (MCP_MAX_GRANT_TOTAL), shown in the panel
  invites?: Invites; // closed beta: admins create invite codes (without it /api/admin/invites 404)
  stats?: (since: number, exclude: string[]) => SignupStats; // sign-up counts for the admin page (without it /api/admin/stats 404)
  /** Countries Allotr isn't available in (regions.ts), by the address `clientIp` gives. */
  region?: { gate: RegionGate; clientIp: (c: Context) => string };
  sanctioned?: SanctionsCheck; // a sanctioned wallet can't be linked
  now?: () => number;
  log?: (line: string) => void;
};

/**
 * What can't be started from a country Allotr isn't available in. Deliberately NOT here: revoking grants and keys, refunds,
 * withdrawals, removing wallets, deleting the account (nobody's money gets locked in).
 */
const REGION_BOUND = [
  "/api/wallets", "/api/plan/subscribe", "/api/sellers",
  "/api/facilitator/keys", "/api/facilitator/pay-to", "/api/facilitator/fee-grants", "/api/facilitator/webhooks",
  "/api/sell/prove", "/api/sell/test", "/api/sell/publish", "/api/sell/price", "/api/sell/secret", "/api/sell/resume",
];

class PanelError extends ApiError {}

/**
 * The Safe signing page's files, the only panel responses that may load inside Safe{Wallet}'s frame: `page` for
 * /app/safe-sign/<token>[/], /app/safe-sign/<token>/manifest.json (also read cross-origin) and /icon.svg. Exactly these shapes:
 * a longer path under the prefix is served the panel itself, which must never be framed.
 */
export function safeSignShape(path: string): "page" | "manifest" | "icon" | undefined {
  const m = /^\/app\/safe-sign\/[^/]+(\/|\/manifest\.json|\/icon\.svg)?$/.exec(path);
  if (!m) return undefined;
  return m[1] === "/manifest.json" ? "manifest" : m[1] === "/icon.svg" ? "icon" : "page";
}

export const walletOrderString = (addresses: string[]) => addresses.map((a) => a.toLowerCase()).join(",");

/**
 * For approval/settings/history endpoints: first Bearer (MCP client), otherwise the panel session (cookie). For
 * modifying requests (POST) arriving with a cookie, the CSRF token and origin are required.
 */
export function sessionOrBearer(o: { bearer: (req: Request) => TenantView; sessions: Sessions; tenant: (account: string) => TenantView; origins: string[] }) {
  const origins = new Set(o.origins);
  return (req: Request): TenantView => {
    if (req.headers.get("authorization")) return o.bearer(req);
    const s = o.sessions.get(sessionToken(req.headers.get("cookie")));
    if (!s) return o.bearer(req); // neither → Bearer's 401 (with WWW-Authenticate)
    if (req.method !== "GET" && req.method !== "HEAD") {
      const ori = req.headers.get("origin");
      if (ori && !origins.has(ori)) throw new UnauthorizedError("origin not allowed");
      if (!sameSecret(req.headers.get("x-csrf-token"), s.csrf)) throw new UnauthorizedError("invalid CSRF token");
    }
    return o.tenant(s.account);
  };
}

export function mountPanel(app: Hono<any>, o: PanelOptions) {
  const adminIds = () => (typeof o.admins === "function" ? o.admins() : (o.admins ?? []));
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const log = o.log ?? (() => {});
  const origins = new Set(o.origins);

  // The bare address (typed by hand, or a link without a path) opens the panel.
  app.get("/", (c) => c.redirect("/app/", 302));
  const secureCookies = o.secureCookies ?? !!o.origins[0]?.startsWith("https://");

  /**
   * Which panels this account has something in: the panel shows the agents/sellers switch only to accounts that use both, and
   * asks an account that uses neither what it came for. Something that was used once still counts (a revoked key, an old grant).
   */
  const usesOf = (account: string, grants: GrantView[]) => ({
    agents: grants.length > 0 || o.oauth.connectedClients(account).length > 0,
    sellers:
      (!!o.facilitator && (o.facilitator.store.listKeys(account).length > 0 || o.facilitator.store.listFeeGrants(account).length > 0)) ||
      (o.directory?.store.byAccount(account).length ?? 0) > 0,
  });

  const session = (c: Context, mutating: boolean) => {
    const s = o.sessions.get(sessionToken(c.req.header("cookie")));
    if (!s) throw new PanelError("sign_in_required", {}, 401);
    if (mutating) {
      const ori = c.req.header("origin");
      if (ori && !origins.has(ori)) throw new PanelError("origin_not_allowed", {}, 403);
      if (!(c.req.header("content-type") ?? "").startsWith("application/json")) throw new PanelError("bad_request", { detail: "body must be JSON" }, 415);
      if (!sameSecret(c.req.header("x-csrf-token"), s.csrf)) throw new PanelError("csrf_invalid", {}, 403);
    }
    return s;
  };
  const body = async (c: Context) => ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const fail = (c: Context, e: unknown) => {
    // Coded errors (ApiError) carry code + params so the panel can show them in the user's language
    // Any coded error (PanelError, AccountError, SiweError, SubscriptionError, …) is meant for the person: its own status.
    if (e instanceof ApiError) return c.json(apiErrorBody(e), e.status as 400);
    log(`panel error: ${(e as Error).message}`);
    return c.json(apiErrorJson("unexpected"), 500);
  };
  const deadlineOf = (v: unknown) => {
    if (typeof v !== "string" || !/^\d{1,12}$/.test(v)) throw new PanelError("bad_request", { detail: "deadline (string) required" });
    const d = BigInt(v);
    if (d < BigInt(now()) || d > BigInt(now() + 3600)) throw new PanelError("deadline_invalid");
    return d;
  };
  /** Verifies the signer is a wallet linked to the account; returns the signer address. */
  const used = new UsedSignatures(o.globalKv, now);
  // Marks a signed message used; false if it already was. Callers run it with no await between it and the action it allows.
  const consumeSig = (action: WalletAction, message: Record<string, unknown>) =>
    used.consume(UsedSignatures.key(action, message), (message.deadline as bigint | undefined) ?? BigInt(now() + 3600));
  /** Verifies a linked wallet's signature and uses it up (`consume: false`: the caller does it once its own checks pass). */
  const linkedSigner = async (account: string, action: WalletAction, message: Record<string, unknown>, signer: unknown, signature: unknown, opts: { consume?: boolean } = {}) => {
    if (typeof signer !== "string" || !isAddress(signer, { strict: false }) || !isHex(signature)) throw new PanelError("signer_required");
    const a = getAddress(signer);
    if (!o.accounts.wallets(account).includes(a)) throw new PanelError("signer_not_linked");
    if (!(await o.verifyWallet(a, action, message, signature as Hex).catch(() => false))) throw new PanelError("signature_unverified");
    // Every panel message carries a deadline (≤ 1 h ahead, `deadlineOf`); the same message is accepted once.
    if (opts.consume !== false && !consumeSig(action, message)) throw new PanelError("signature_used");
    return a;
  };

  const tellWallet = (c: Context, account: string, change: "added" | "removed", wallet: Address) => {
    const to = o.accounts.get(account)?.email;
    if (to) o.walletChanged?.(to, change, wallet, pickLang(undefined, getCookie(c, LANG_COOKIE), c.req.header("accept-language")));
  };

  if (o.region)
    for (const path of REGION_BOUND)
      app.post(path, async (c, next) => {
        try {
          o.region!.gate.assert(o.region!.clientIp(c), o.sessions.get(sessionToken(c.req.header("cookie")))?.account);
        } catch (e) {
          return fail(c, e);
        }
        await next();
      });

  /** `region` as the panel gets it, with the reason when it's blocked (region-reasons.ts has the texts). */
  const regionOf = (c: Context, account?: string) => {
    if (!o.region) return {};
    const { gate, clientIp } = o.region, ip = clientIp(c);
    const region = account === undefined ? gate.here(ip) : gate.seen(account, ip);
    const regionReason = region === "blocked" ? gate.why(ip, account) : undefined;
    return { region, ...(regionReason ? { regionReason } : {}) };
  };

  // Session-less: which methods are available on the panel's sign-in screen, and whether new accounts can be opened from here.
  app.get("/api/config", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({
      google: !!o.googleEnabled, plans: !!o.plans, network: network.key,
      ...regionOf(c),
    });
  });

  /** Why payments don't work for this account right now, for the notice in the panel. */
  const pausedOf = (account: string) => {
    const g = o.guard!.guard, h = g.held(account);
    return h ? { paused: h.closed ? "closed" : "held" } : g.status().stops.purchases ? { paused: "all" } : {};
  };

  app.get("/api/me", async (c) => {
    try {
      const s = session(c, false);
      const acc = o.accounts.get(s.account);
      if (!acc) throw new PanelError("account_not_found", {}, 401);
      c.header("Cache-Control", "no-store");
      const buffer = o.buffer ? await o.buffer(acc.id).catch(() => null) : null;
      // From the same balance read; a failure here must not take the whole page down
      let extra = 0n, atCircle = 0n;
      try {
        atCircle = o.atCircle?.(acc.id) ?? 0n;
        if (buffer !== null && o.extra) extra = o.extra(acc.id, buffer);
      } catch (e) {
        log(`extra balance of ${acc.id} couldn't be computed: ${(e as Error).message}`);
      }
      const grants = await o.grants(acc.id);
      return c.json({
        account: acc.id,
        email: acc.email ?? null,
        google: !!acc.googleSub,
        wallets: o.accounts.wallets(acc.id),
        orchestrator: o.accounts.ensureOrchestrator(acc.id),
        grants,
        uses: usesOf(acc.id, grants),
        buffer: buffer?.toString() ?? null,
        extra: extra.toString(),
        atCircle: atCircle.toString(),
        ...regionOf(c, acc.id),
        csrf: s.csrf,
        chainId: o.chainId,
        domain: decisionDomain(o.chainId),
        types: walletTypes,
        ...(o.sell ? { sell: true } : {}),
        ...(o.guard && adminIds().includes(acc.id) ? { guard: true } : {}),
        ...(o.guard ? pausedOf(acc.id) : {}),
        // Grants to this address pay the seller's settlement fees: the panel shows them on the seller's setup page only
        ...(o.facilitator ? { feeCollector: o.facilitator.reader.collector } : {}),
        admin: (!!o.guard || !!o.reputation || !!o.invites?.required || !!o.stats || !!o.sell) && adminIds().includes(acc.id),
        ...(o.invites?.required ? { inviteOnly: true } : {}),
        ...(o.grantCap !== undefined ? { grantCap: o.grantCap.toString() } : {}),
        terms: { current: TERMS_VERSION, accepted: acc.terms?.version ?? null },
      });
    } catch (e) {
      return fail(c, e);
    }
  });

  // Accepting a new Terms of Service version (accounts created earlier, or after the terms changed). The version must be the
  // current one: a page opened before a change can't accept text the user never saw.
  app.post("/api/terms/accept", async (c) => {
    try {
      const s = session(c, true);
      const b = await body(c);
      if (b.version !== TERMS_VERSION) throw new PanelError("terms_outdated", {}, 409);
      o.accounts.acceptTerms(s.account, { version: TERMS_VERSION, at: now(), method: "panel" });
      log(`terms ${TERMS_VERSION} accepted in the panel: account ${s.account}`);
      return c.json({ accepted: TERMS_VERSION });
    } catch (e) {
      return fail(c, e);
    }
  });

  // Ids of the grants a linked wallet gave (any agent), from the server's grant index: the panel then reads just these from the
  // chain instead of every grant ever created. The browser still checks each grant's owner on-chain.
  if (o.ownedGrantIds) app.get("/api/grants/owned", async (c) => {
    try {
      const s = session(c, false);
      const owner = c.req.query("owner") ?? "";
      if (!isAddress(owner, { strict: false })) throw new PanelError("bad_request", { detail: "owner must be an address" });
      if (!o.accounts.wallets(s.account).includes(getAddress(owner))) throw new PanelError("signer_not_linked");
      c.header("Cache-Control", "no-store");
      return c.json({ ids: (await o.ownedGrantIds!(getAddress(owner))).map(String) });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.post("/api/wallets", async (c) => {
    try {
      const s = session(c, true);
      const b = await body(c);
      if (typeof b.message !== "string" || !isHex(b.signature)) throw new PanelError("siwe_required");
      // The linked wallet's approval is checked FIRST, against the address the message claims: the SIWE nonce is single-use, so a
      // failed approval must not burn the new wallet's proof (the user retries the approval with the same proof).
      const claimed = o.siwe.addressOf(b.message);
      let approver: Address | undefined;
      let approval: Record<string, unknown> | undefined;
      if (o.accounts.wallets(s.account).length) {
        const a = (b.approval ?? {}) as Record<string, unknown>;
        const deadline = deadlineOf(a.deadline);
        approval = { account: s.account, wallet: claimed, deadline };
        approver = await linkedSigner(s.account, "LinkWallet", approval, a.signer, a.signature, { consume: false });
      } else assertFirstWalletSignIn(adminIds().includes(s.account), s.since, now());
      const wallet = await o.siwe.verify(b.message, b.signature as Hex); // ownership of the new wallet (consumes the nonce)
      if (wallet !== claimed) throw new PanelError("siwe_mismatch");
      await assertNotSanctioned(o.sanctioned, wallet);
      // The approval counts as used only once the new wallet's proof passed too (a proof that expired doesn't make the user
      // sign the approval again); no await between this and the link.
      if (approval && !consumeSig("LinkWallet", approval)) throw new PanelError("signature_used");
      o.accounts.linkWallet(s.account, wallet, approver);
      log(`wallet linked: ${wallet} → account ${s.account}${approver ? ` (approved by ${approver})` : ""}`);
      if (!approver && adminIds().includes(s.account)) log(`!!! first wallet linked to the admin account ${s.account}: ${wallet}. If this wasn't you, remove the account from MCP_ADMIN_ACCOUNTS`);
      tellWallet(c, s.account, "added", wallet);
      return c.json({ wallets: o.accounts.wallets(s.account) });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.post("/api/wallets/remove", async (c) => {
    try {
      const s = session(c, true);
      const b = await body(c);
      if (typeof b.wallet !== "string" || !isAddress(b.wallet, { strict: false })) throw new PanelError("bad_request", { detail: "wallet required" });
      const wallet = getAddress(b.wallet);
      const deadline = deadlineOf(b.deadline);
      // A wallet taken off a closed account could open a new one the next minute
      if (o.guard?.guard.held(s.account)?.closed) throw new PanelError("account_closed", {}, 409);
      // The last wallet can't be removed: an account without wallets lets a session alone (email/Google) link a "first wallet",
      // which would hand someone who took over the email the money-moving signatures (and the buffer still in the spending wallet).
      const linked = o.accounts.wallets(s.account);
      if (linked.length === 1 && linked[0]!.toLowerCase() === wallet.toLowerCase())
        throw new PanelError("last_wallet");
      const signer = await linkedSigner(s.account, "UnlinkWallet", { account: s.account, wallet, deadline }, b.signer, b.signature);
      if (!o.accounts.unlinkWallet(s.account, wallet))
        throw new PanelError(o.accounts.wallets(s.account).some((w) => w.toLowerCase() === wallet.toLowerCase()) ? "last_wallet" : "wallet_not_linked");
      // A wallet is removed because it was lost, sold or taken over: whoever holds it may be signed in with it and may have connected
      // AI tools with it. This browser and the tools another linked wallet approved stay.
      o.sessions.destroyOthers(s.account, sessionToken(c.req.header("cookie"))!);
      o.sessions.forgetDevices(s.account);
      const ended = o.oauth.disconnectWallet(s.account, wallet);
      log(`wallet removed: ${wallet} ← account ${s.account} (signer ${signer}); other browsers signed out, ${ended} AI tool connections ended`);
      tellWallet(c, s.account, "removed", wallet);
      return c.json({ wallets: o.accounts.wallets(s.account) });
    } catch (e) {
      return fail(c, e);
    }
  });

  // ── Account email ─────────────────────────────────────────────────────
  // Code requests are limited per account too (EmailLogin limits per address): a signed-in user can't use this to
  // mail codes to many addresses or to probe which addresses have accounts.
  const emailStarts = new Map<string, { windowStart: number; count: number }>();
  const EMAIL_STARTS_PER_HOUR = 10;
  const langOf = (v: unknown): PageLang => (isPageLang(v) ? v : "en");
  app.post("/api/email/start", async (c) => {
    try {
      if (!o.emailLogin) throw new PanelError("bad_request", { detail: "email isn't configured" }, 404);
      const s = session(c, true);
      const b = await body(c);
      if (typeof b.email !== "string") throw new PanelError("email_invalid");
      const email = normalizeEmail(b.email);
      const t = now();
      const w = emailStarts.get(s.account);
      const win = w && t - w.windowStart < 3600 ? w : { windowStart: t, count: 0 };
      if (win.count >= EMAIL_STARTS_PER_HOUR) throw new PanelError("email_too_many", {}, 429);
      const acc = o.accounts.get(s.account);
      if (acc?.email === email) throw new PanelError("email_same");
      // Counted BEFORE the "taken" answer: otherwise probing which addresses have accounts would cost nothing.
      emailStarts.delete(s.account);
      emailStarts.set(s.account, { ...win, count: win.count + 1 });
      capMap(emailStarts, MAX_LIMITER_KEYS);
      const owner = o.accounts.findByEmail(email);
      if (owner && owner.id !== s.account) throw new PanelError("email_taken", {}, 409);
      await o.emailLogin.start(email, codeBrowser(c, secureCookies, true)!, langOf(b.lang), { kind: "confirm", account: s.account }, { ip: o.region?.clientIp(c) ?? s.account });
      return c.json({ sent: true });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.post("/api/email", async (c) => {
    try {
      if (!o.emailLogin) throw new PanelError("bad_request", { detail: "email isn't configured" }, 404);
      const s = session(c, true);
      const b = await body(c);
      if (typeof b.email !== "string" || typeof b.code !== "string") throw new PanelError("bad_request", { detail: "email and code required" });
      const email = normalizeEmail(b.email);
      // Signature first (nothing is used up if it's missing or wrong), then the code
      let signer: Address | undefined;
      let signed: Record<string, unknown> | undefined;
      if (o.accounts.wallets(s.account).length) {
        signed = { account: s.account, email, deadline: deadlineOf(b.deadline) };
        signer = await linkedSigner(s.account, "SetEmail", signed, b.signer, b.signature, { consume: false });
      }
      o.emailLogin.verify(email, b.code, codeBrowser(c, secureCookies, false), { kind: "confirm", account: s.account });
      // The signature counts as used only with a right code (a typo doesn't make the user sign again)
      if (signed && !consumeSig("SetEmail", signed)) throw new PanelError("signature_used");
      const previous = o.accounts.setEmail(s.account, email);
      if (previous) {
        // A changed address is a security step: whoever held the old one (its Google account, a browser signed in with it)
        // keeps no way in. Google sign-in links again only through a verified email equal to the new one.
        o.accounts.clearGoogleSub(s.account);
        o.sessions.destroyOthers(s.account, sessionToken(c.req.header("cookie"))!);
        o.sessions.forgetDevices(s.account);
      }
      log(`account email ${previous ? "changed" : "added"}: account ${s.account}${signer ? ` (signer ${signer})` : ""}`);
      if (previous) o.emailChanged?.(previous, email, langOf(b.lang));
      return c.json({ email });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.post("/api/wallets/order", async (c) => {
    try {
      const s = session(c, true);
      const b = await body(c);
      if (!Array.isArray(b.order) || !b.order.every((x) => typeof x === "string" && isAddress(x, { strict: false }))) throw new PanelError("bad_request", { detail: "order: an array of addresses" });
      const order = (b.order as string[]).map((x) => getAddress(x));
      const deadline = deadlineOf(b.deadline);
      const key = `order-deadline:${s.account}`;
      if (deadline <= BigInt(o.globalKv.get("panel", key) ?? "0")) throw new PanelError("order_signature_old");
      await linkedSigner(s.account, "WalletOrder", { account: s.account, order: walletOrderString(order), deadline }, b.signer, b.signature);
      o.accounts.setWalletOrder(s.account, order);
      o.globalKv.set("panel", key, deadline.toString());
      return c.json({ wallets: o.accounts.wallets(s.account) });
    } catch (e) {
      return fail(c, e);
    }
  });

  // Each market read can start catalog searches (cached 5 min for everyone): a page of typing and paging, not a crawler.
  const marketTries = minuteLimiter(30, now);
  app.get("/api/market", async (c) => {
    try {
      if (!o.market) throw new PanelError("bad_request", { detail: "the market isn't configured" }, 404);
      const s = session(c, false);
      const wait = marketTries(s.account);
      if (wait) {
        c.header("Retry-After", String(wait));
        throw new PanelError("rate_limited", {}, 429);
      }
      const q = c.req.query("q") ?? "";
      if (q.length > 200) throw new PanelError("bad_request", { detail: "q can be at most 200 characters" });
      c.header("Cache-Control", "no-store");
      return c.json(await o.market(q));
    } catch (e) {
      return fail(c, e);
    }
  });

  const logoTries = minuteLimiter(300, now); // a page shows a few dozen; the browser keeps them for a day
  app.get(`${LOGO_PATH}:id`, async (c) => {
    try {
      const s = session(c, false);
      if (logoTries(s.account)) throw new PanelError("rate_limited", {}, 429);
      const logo = await o.logos?.read(c.req.param("id"));
      if (!logo) return c.body(null, 404);
      // An SVG opened on its own is a document: it gets no scripts, no origin and nothing from outside
      return c.body(logo.bytes, 200, {
        "Content-Type": logo.type, "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        "Cache-Control": "private, max-age=86400",
      });
    } catch (e) {
      return fail(c, e);
    }
  });

  const refundTries = minuteLimiter(5, now);
  app.post("/api/buffer/refund", async (c) => {
    try {
      if (!o.refundBuffer) throw new PanelError("bad_request", { detail: "refund isn't configured" }, 404);
      const s = session(c, true);
      // Each try reads the chain (reconcile, balances): a few a minute per account is plenty for a button
      if (refundTries(s.account)) throw new PanelError("rate_limited", {}, 429);
      const { fee } = await body(c);
      if (fee !== undefined && (typeof fee !== "string" || !/^\d{1,12}$/.test(fee))) throw new PanelError("bad_request", { detail: "fee must be an amount in USDC units" });
      const r = await o.refundBuffer(s.account, fee === undefined ? undefined : BigInt(fee));
      switch (r.status) {
        case "refunded":
          log(`buffer refunded from the panel: account ${s.account}, ${r.amount} (fee ${r.fee}, ${r.tx})`);
          return c.json({ amount: r.amount.toString(), fee: r.fee.toString(), tx: r.tx, ...(r.left !== undefined ? { left: r.left.toString() } : {}) });
        case "fee":
        case "fee_over":
          throw new PanelError(r.status === "fee" ? "refund_fee" : "refund_fee_over", { fee: formatUnits(r.fee, 6) }, 409);
        case "task_open":
          throw new PanelError("refund_task_open", {}, 409);
        case "pending_checks":
          throw new PanelError("refund_pending", { count: r.count }, 409);
        case "nothing":
          log(`panel refund: nothing to refund for account ${s.account}: ${r.reason}`);
          throw new PanelError("refund_nothing", {}, 409);
        case "not_configured":
          throw new PanelError("bad_request", { detail: "refund isn't configured" }, 404);
      }
    } catch (e) {
      return fail(c, e);
    }
  });

  // The extra balance goes ONLY to the wallet that signed for it, and only if that wallet gave this account's orchestrator a
  // grant (the relay sends an agent's money to a grant's owner and nowhere else). Shares the buffer refund's per-minute limit.
  app.post("/api/buffer/withdraw-extra", async (c) => {
    try {
      if (!o.withdrawExtra) throw new PanelError("bad_request", { detail: "withdrawal isn't configured" }, 404);
      const s = session(c, true);
      if (refundTries(s.account)) throw new PanelError("rate_limited", {}, 429);
      const b = await body(c);
      if (typeof b.wallet !== "string" || !isAddress(b.wallet, { strict: false })) throw new PanelError("bad_request", { detail: "wallet (address) required" });
      const wallet = getAddress(b.wallet);
      const deadline = deadlineOf(b.deadline);
      // The signer is the receiving wallet itself: linked to the account, verified, and the message is used up
      await linkedSigner(s.account, "WithdrawExtra", { account: s.account, wallet, deadline }, wallet, b.signature);
      const r = await o.withdrawExtra(s.account, wallet);
      switch (r.status) {
        case "withdrawn":
          log(`extra balance withdrawn from the panel: account ${s.account}, ${r.amount} to ${wallet} (fee ${r.fee}, ${r.tx})`);
          return c.json({ amount: r.amount.toString(), fee: r.fee.toString(), tx: r.tx });
        case "cooldown":
          throw new PanelError("refund_cooldown", { hours: r.hours, next: new Date(r.nextAt * 1000).toISOString().replace(/\.\d+Z$/, "Z") }, 429);
        case "task_open":
          throw new PanelError("refund_task_open", {}, 409);
        case "pending":
          throw new PanelError("refund_pending", { count: r.count }, 409);
        case "nothing":
          throw new PanelError("extra_nothing", {}, 409);
        case "no_grant":
          throw new PanelError("extra_wallet_no_grant", {}, 409);
        case "not_configured":
          throw new PanelError("bad_request", { detail: "withdrawal isn't configured" }, 404);
      }
    } catch (e) {
      return fail(c, e);
    }
  });

  app.get("/api/apps", (c) => {
    try {
      const s = session(c, false);
      return c.json({ apps: o.oauth.connectedClients(s.account) });
    } catch (e) {
      return fail(c, e);
    }
  });

  // Disconnect the same tool's old entries (the most recently used of each group stays). Disconnecting isn't money movement: no signature needed.
  app.post("/api/apps/prune", async (c) => {
    try {
      const s = session(c, true);
      const n = o.oauth.pruneDuplicates(s.account);
      if (n) log(`duplicate connections removed: ${n} ← account ${s.account}`);
      return c.json({ removed: n, apps: o.oauth.connectedClients(s.account) });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.post("/api/apps/revoke", async (c) => {
    try {
      const s = session(c, true);
      const b = await body(c);
      if (typeof b.clientId !== "string" || !b.clientId) throw new PanelError("bad_request", { detail: "clientId required" });
      o.oauth.disconnect(s.account, b.clientId);
      log(`disconnected: ${b.clientId} ← account ${s.account}`);
      return c.json({ apps: o.oauth.connectedClients(s.account) });
    } catch (e) {
      return fail(c, e);
    }
  });

  // ── Closed beta invites (admins only; 404 to everyone else) ────────────
  const inviteAdmin = (c: Context, modifying: boolean) => {
    const s = session(c, modifying);
    if (!o.invites?.required || !adminIds().includes(s.account)) throw new PanelError("bad_request", { detail: "not found" }, 404);
    return s;
  };
  const inviteView = (i: Invite) => ({ ...i, uses: inviteUses(i), max: inviteMax(i), link: `${o.origins[0]}/invite/${i.code}` });
  app.get("/api/admin/invites", (c) => {
    try {
      inviteAdmin(c, false);
      c.header("Cache-Control", "no-store");
      return c.json({ invites: o.invites!.list().slice(0, 200).map(inviteView) });
    } catch (e) {
      return fail(c, e);
    }
  });
  app.post("/api/admin/invites", async (c) => {
    try {
      const s = inviteAdmin(c, true);
      const b = await body(c);
      const invite = o.invites!.create(s.account, typeof b.note === "string" ? b.note : "", b.max === undefined ? 1 : Number(b.max));
      log(`invite created by admin ${s.account}${inviteMax(invite) > 1 ? ` for ${inviteMax(invite)} accounts` : ""}${invite.note ? ` (${invite.note})` : ""}`);
      return c.json({ invite: inviteView(invite) });
    } catch (e) {
      return fail(c, e);
    }
  });
  app.post("/api/admin/invites/revoke", async (c) => {
    try {
      const s = inviteAdmin(c, true);
      const b = await body(c);
      if (typeof b.code !== "string" || !o.invites!.revoke(b.code)) throw new PanelError("invite_invalid", {}, 409);
      log(`invite revoked by admin ${s.account}`);
      return c.json({ ok: true });
    } catch (e) {
      return fail(c, e);
    }
  });

  // ── Sign-up numbers (admins only; 404 to everyone else) ───────────────
  // Counts for the last 7, 30 or 90 days and in total, admin accounts left out. No email or account id in the answer.
  app.get("/api/admin/stats", (c) => {
    try {
      const s = session(c, false);
      if (!o.stats || !adminIds().includes(s.account)) throw new PanelError("bad_request", { detail: "not found" }, 404);
      const days = [7, 30, 90].includes(Number(c.req.query("days"))) ? Number(c.req.query("days")) : 30;
      c.header("Cache-Control", "no-store");
      return c.json(o.stats(now() - days * 86_400, adminIds()));
    } catch (e) {
      return fail(c, e);
    }
  });

  // ── Deleting the account ──────────────────────────────────────────────
  // Confirmed with a linked wallet's signature; an account without wallets confirms with a code sent to its email. The money
  // checks (empty agent wallet, no work in flight, no fee debt) are in `deleteAccount`.
  const deleteTries = minuteLimiter(5, now);
  app.post("/api/account/delete/start", async (c) => {
    try {
      if (!o.deleteAccount || !o.emailLogin) throw new PanelError("bad_request", { detail: "account deletion isn't configured" }, 404);
      const s = session(c, true);
      if (o.accounts.wallets(s.account).length) throw new PanelError("delete_use_signature");
      const email = o.accounts.get(s.account)?.email;
      if (!email) throw new PanelError("delete_no_email");
      const b = await body(c);
      await o.emailLogin.start(email, codeBrowser(c, secureCookies, true)!, langOf(b.lang), { kind: "delete", account: s.account }, { known: true });
      return c.json({ sent: true });
    } catch (e) {
      return fail(c, e);
    }
  });
  app.post("/api/account/delete", async (c) => {
    try {
      if (!o.deleteAccount) throw new PanelError("bad_request", { detail: "account deletion isn't configured" }, 404);
      const s = session(c, true);
      if (deleteTries(s.account)) throw new PanelError("rate_limited", {}, 429);
      // Closed for what it bought: deleting would make the records nobody's, and a new account would take a minute
      if (o.guard?.guard.held(s.account)?.closed) throw new PanelError("account_closed", {}, 409);
      const b = await body(c);
      let signer: Address | undefined;
      let signed: Record<string, unknown> | undefined;
      if (o.accounts.wallets(s.account).length) {
        signed = { account: s.account, deadline: deadlineOf(b.deadline) };
        signer = await linkedSigner(s.account, "DeleteAccount", signed, b.signer, b.signature, { consume: false });
      } else {
        const email = o.accounts.get(s.account)?.email;
        if (!o.emailLogin || !email) throw new PanelError("delete_no_email");
        if (typeof b.code !== "string") throw new PanelError("bad_request", { detail: "code required" });
        o.emailLogin.verify(email, b.code, codeBrowser(c, secureCookies, false), { kind: "delete", account: s.account });
      }
      await o.deleteAccount(s.account); // throws before anything changes if the account isn't ready
      if (signed) consumeSig("DeleteAccount", signed);
      clearSessionCookie(c, secureCookies);
      log(`account deleted: ${s.account} (${signer ? "a linked wallet's signature" : "email code"})`);
      return c.json({ deleted: true });
    } catch (e) {
      return fail(c, e);
    }
  });

  // Sign out everywhere: deletes every browser session of the account, this one included. Connected AI tools keep their
  // tokens (they're disconnected separately, and connecting one needs a wallet signature anyway).
  app.post("/api/sessions/revoke-all", (c) => {
    try {
      const s = session(c, true);
      const count = o.sessions.destroyAll(s.account);
      o.sessions.forgetDevices(s.account); // the next sign-in from any browser (one an attacker used included) sends a notice
      clearSessionCookie(c, secureCookies);
      log(`signed out everywhere: account ${s.account} (${count} sessions)`);
      return c.json({ ok: true, count });
    } catch (e) {
      return fail(c, e);
    }
  });

  if (o.plans) mountPlanPanel(app, { session, body, fail, log, error: (code, params, status) => new PanelError(code, params, status) }, o.plans);

  const sellerHelpers = {
    session, body, fail, deadlineOf, linkedSigner, consumeSig, now, log,
    wallets: (account: string) => o.accounts.wallets(account),
    error: (code: ApiErrorCode, params?: ApiErrorParams, status?: number) => new PanelError(code, params, status),
  };
  if (o.facilitator) mountFacilitatorPanel(app, sellerHelpers, o.facilitator);
  if (o.guard) mountGuardPanel(app, { ...sellerHelpers, isAdmin: (account) => adminIds().includes(account) }, o.guard);
  if (o.buyerReports) mountBuyerReports(app, { session, body, fail, now, error: sellerHelpers.error, isAdmin: (account) => adminIds().includes(account) }, o.buyerReports);
  if (o.sell) mountSellPanel(app, { ...sellerHelpers, isAdmin: (account) => adminIds().includes(account) }, o.sell, o.directory && o.reputation);

  if (o.directory) {
    const helpers = {
      session, body, fail, now, log, deadlineOf, linkedSigner,
      wallets: (account: string) => o.accounts.wallets(account),
      error: (code: ApiErrorCode, params?: ApiErrorParams, status?: number) => new PanelError(code, params, status),
      chainDomain: decisionDomain(o.chainId),
      isAdmin: (account: string) => adminIds().includes(account),
      ...(o.notifyAdmins ? { notifyAdmins: o.notifyAdmins } : {}),
    };
    mountDirectoryPanel(app, helpers, o.directory, o.reputation, o.guard?.blocks);
    if (o.reputation) mountReputationPanel(app, helpers, o.directory, o.reputation, o.sell, o.guard?.seen);
  }
}
