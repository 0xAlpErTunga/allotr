// Seller directory HTTP endpoints (hosted mode).
//
// Panel (session + CSRF; panel-http.ts → mountPanel):
//   GET  /api/sellers          the account's domains + allotr.json example + signature types
//   POST /api/sellers          apply/update { domain, proofs: [{ address, deadline, signature }] }: allotr.json is read,
//                              each payTo's EIP-712 `VerifySeller` signature is verified. payTos that aren't the account's own
//                              wallets are fine too (that address's wallet signs); no linked-wallet signature is needed: the directory
//                              moves no money, the proof of identity is the payTo signature + the file.
//   POST /api/sellers/remove   { domain } (a session is enough: removing only takes it off the list)
//   POST /api/sellers/recheck  { domain } recheck now (once a minute per domain)
//   GET  /api/admin/sellers    admin: every entry, suspended ones included
//
// Public (no authentication, rate limited per IP):
//   GET  /directory?query=&limit=   verified sellers (no suspended ones), with those on sale without code
//   GET  /directory?domain=…        a single domain's entry (returned even if suspended, with a status field) — used by local MCPs
//   GET  /directory/flags?host=&payTo=   shared reputation flags (T4; unregistered servers included)
//
// Reputation (T4, mountReputationPanel):
//   POST /api/sellers/appeal               { kind, value, text } seller appeal (the host/payTo must be in the account's directory entry or its listing in selling without code)
//   GET  /api/admin/reputation             admin: flags + evidence, cleared ones, those approaching the threshold
//   POST /api/admin/reputation/decide      admin: { kind, value, decision: clear|keep|flag, note } + a linked wallet's `ReviewReport` signature

import type { Context, Hono } from "hono";
import { isHex, isAddress, getAddress, type Hex } from "viem";
import type { SellerBlocks } from "@allotrxyz/facilitator-app/billing";
import { DirectoryError, publicView, sellerTypes, type DirectoryLookup, type SellerDirectory, type SellerEntry, type PayToProof } from "./directory.ts";
import type { PanelHelpers } from "./facilitator-panel.ts";
import { ReputationError, type Reputation, type FlagKind } from "./reputation.ts";
import type { WalletAction } from "./panel-http.ts";
import type { SellService } from "./sell.ts";
import { minuteLimiter } from "./server.ts";
import { apiErrorBody, apiErrorJson, capMap, limitKey, MAX_LIMITER_KEYS, normalizeHost } from "@allotrxyz/shared";

const MAX_ADMIN_SELLERS = 2_000;

type Helpers = Pick<PanelHelpers, "session" | "body" | "fail" | "error" | "wallets" | "log" | "now" | "deadlineOf" | "linkedSigner"> & {
  chainDomain: Record<string, unknown>;
  isAdmin: (account: string) => boolean;
  notifyAdmins?: (subject: string, text: string) => void;
};

function proofsOf(v: unknown, h: Helpers): PayToProof[] {
  if (!Array.isArray(v)) throw h.error("bad_request", { detail: "proofs: [{ address, deadline, signature }] required" });
  return v.map((p) => {
    const x = (p ?? {}) as Record<string, unknown>;
    if (typeof x.address !== "string" || !isAddress(x.address, { strict: false })) throw h.error("bad_request", { detail: "proofs[].address must be a valid address" });
    if (typeof x.deadline !== "string" || !/^\d{1,12}$/.test(x.deadline)) throw h.error("bad_request", { detail: "proofs[].deadline (string) required" });
    if (!isHex(x.signature)) throw h.error("bad_request", { detail: "proofs[].signature required" });
    return { address: getAddress(x.address), deadline: BigInt(x.deadline), signature: x.signature as Hex };
  });
}

type Target = { kind: FlagKind; value: string };
const listed = (dir: SellerDirectory, account: string): Target[] =>
  dir.store.byAccount(account).flatMap((e) => [{ kind: "host" as const, value: e.domain }, ...e.payTo.map((value) => ({ kind: "payTo" as const, value }))]);

/** The open flags among these, as their seller sees them. `evidence`: with the purchases behind them (never whose they were). */
export function openFlags(rep: Reputation, targets: (Target & { evidence: boolean })[]) {
  return targets.flatMap(({ kind, value, evidence }) => {
    const f = rep.get(kind, value);
    if (f?.status !== "flagged") return [];
    return [{ kind, value: f.value, flaggedAt: f.flaggedAt, accounts: f.accounts, appealAt: f.appealAt, note: f.note, evidence: evidence ? rep.evidence(kind, value).map(({ account: _a, ...x }) => x).slice(0, 20) : [] }];
  });
}

export function mountDirectoryPanel(app: Hono<any>, h: Helpers, dir: SellerDirectory, rep?: Reputation, blocks?: Pick<SellerBlocks, "blocked">) {
  const fail = (c: Context, e: unknown) =>
    e instanceof DirectoryError || e instanceof ReputationError ? c.json(apiErrorBody(e), e.status as 400) : h.fail(c, e);
  /** Open flags on the account's domains and payTos (the seller sees them in the panel and appeals). */
  const ownFlags = (account: string) => (rep ? openFlags(rep, listed(dir, account).map((x) => ({ ...x, evidence: true }))) : []);
  const recheckAt = new Map<string, number>();

  app.get("/api/sellers", (c) => {
    try {
      const { account } = h.session(c, false);
      c.header("Cache-Control", "no-store");
      return c.json({
        domains: dir.store.byAccount(account),
        flags: ownFlags(account),
        example: { allotr: 1, account, payTo: h.wallets(account).slice(0, 1), serviceName: "", description: "" },
        domain: h.chainDomain,
        types: sellerTypes,
      });
    } catch (e) {
      return fail(c, e);
    }
  });

  // Everybody in the directory, for the list on the Admin page (sellers without code come with /api/admin/sell). Closed ones are marked.
  const closed = (e: SellerEntry) => !!blocks && [undefined, ...e.payTo].some((payTo) => blocks.blocked({ host: e.domain, account: e.account, ...(payTo ? { payTo } : {}) }));
  app.get("/api/admin/sellers", (c) => {
    try {
      if (!h.isAdmin(h.session(c, false).account)) throw h.error("bad_request", { detail: "not found" }, 404);
      c.header("Cache-Control", "no-store");
      return c.json({ sellers: dir.store.search({ limit: MAX_ADMIN_SELLERS, includeSuspended: true, includeClosed: true }).map((e) => ({ ...e, closed: closed(e) })) });
    } catch (e) {
      return fail(c, e);
    }
  });

  // Registering fetches the seller's domain: a few per account at a time
  const registerTries = minuteLimiter(10, h.now);
  app.post("/api/sellers", async (c) => {
    try {
      const { account } = h.session(c, true);
      if (registerTries(account)) throw h.error("rate_limited", {}, 429);
      const b = await h.body(c);
      const entry = await dir.register(account, b.domain, proofsOf(b.proofs, h));
      h.log(`seller directory: ${entry.domain} verified (payTo ${entry.payTo.join(", ")}) ← account ${account}`);
      return c.json({ entry });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.post("/api/sellers/remove", async (c) => {
    try {
      const { account } = h.session(c, true);
      const b = await h.body(c);
      dir.remove(account, b.domain);
      h.log(`seller directory: ${String(b.domain)} removed ← account ${account}`);
      return c.json({ domains: dir.store.byAccount(account) });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.post("/api/sellers/recheck", async (c) => {
    try {
      const { account } = h.session(c, true);
      const b = await h.body(c);
      const e = typeof b.domain === "string" ? dir.store.get(normalizeHost(b.domain.trim())) : undefined;
      if (!e || e.account !== account) throw h.error("domain_not_yours", {}, 404);
      if (h.now() - (recheckAt.get(e.domain) ?? 0) < 60) throw h.error("recheck_wait", {}, 429);
      recheckAt.set(e.domain, h.now());
      return c.json({ entry: await dir.recheck(e) });
    } catch (e) {
      return fail(c, e);
    }
  });
}

/** Appeal (seller) and admin (MCP_ADMIN_ACCOUNTS) endpoints. Admin endpoints return 404 to non-admin accounts. */
export function mountReputationPanel(app: Hono<any>, h: Helpers, dir: SellerDirectory, rep: Reputation, sell?: Pick<SellService, "flaggable">, seen?: (admin: string, what: string, why: string) => void) {
  const appealTries = minuteLimiter(3, h.now); // an appeal emails the admins
  const fail = (c: Context, e: unknown) =>
    e instanceof DirectoryError || e instanceof ReputationError ? c.json(apiErrorBody(e), e.status as 400) : h.fail(c, e);
  const kindOf = (v: unknown): FlagKind => {
    if (v !== "host" && v !== "payTo") throw h.error("bad_request", { detail: "kind must be host or payTo" });
    return v;
  };
  const admin = (c: Context, mutating: boolean) => {
    const s = h.session(c, mutating);
    if (!h.isAdmin(s.account)) throw h.error("not_found", {}, 404);
    return s;
  };

  // Seller appeal: the flagged host/payTo must be the account's: proven in the directory, or its own address in selling without code.
  app.post("/api/sellers/appeal", async (c) => {
    try {
      const { account } = h.session(c, true);
      if (appealTries(account)) throw h.error("rate_limited", {}, 429);
      const b = await h.body(c);
      const kind = kindOf(b.kind);
      const value = b.value;
      if (typeof value !== "string" || typeof b.text !== "string") throw h.error("bad_request", { detail: "value and text required" });
      const v = kind === "host" ? normalizeHost(value.trim()) : value.toLowerCase();
      const mine = [...listed(dir, account), ...(sell?.flaggable(account) ?? [])].some((x) => x.kind === kind && x.value.toLowerCase() === v);
      if (!mine) throw h.error("appeal_not_owner", {}, 403);
      const open = rep.get(kind, value)?.appealAt != null; // the admins already know: a changed text is on their page, without another email
      const f = rep.appeal(account, kind, value, b.text);
      h.log(`reputation: appeal for ${kind} ${f.value} ← account ${account}`);
      if (!open) h.notifyAdmins?.(`Allotr: appeal (${f.value})`, `The flag on ${kind} ${f.value} was appealed (account ${account}).\n\n${f.appealText}`);
      return c.json({ ok: true });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.get("/api/admin/reputation", (c) => {
    try {
      const { account } = admin(c, false);
      c.header("Cache-Control", "no-store");
      const withEvidence = (f: ReturnType<Reputation["list"]>[number]) => ({ ...f, evidence: rep.evidence(f.kind, f.value).slice(0, 50), seller: f.kind === "host" ? dir.store.get(f.value) ?? null : null });
      const flagged = rep.list().map(withEvidence), shown = flagged.filter((f) => f.evidence.length);
      if (shown.length) seen?.(account, `accounts a seller took money from without an answer: ${shown.map((f) => `${f.kind}:${f.value}`).join(" ")}`, "looking at the warnings on the Admin page");
      return c.json({ flagged, cleared: rep.list({ status: "cleared", limit: 30 }), watchlist: rep.watchlist() });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.post("/api/admin/reputation/decide", async (c) => {
    try {
      const { account } = admin(c, true);
      const b = await h.body(c);
      const kind = kindOf(b.kind);
      if (typeof b.value !== "string" || (b.decision !== "clear" && b.decision !== "keep" && b.decision !== "flag")) throw h.error("bad_request", { detail: "value and decision (clear | keep | flag) required" });
      const note = typeof b.note === "string" ? b.note : "";
      const deadline = h.deadlineOf(b.deadline);
      const signer = await h.linkedSigner(account, "ReviewReport", { account, kind, value: b.value, decision: b.decision, note, deadline }, b.signer, b.signature);
      const f = b.decision === "flag" ? rep.flag(account, kind, b.value, note) : rep.decide(account, kind, b.value, b.decision, note);
      h.log(`reputation: ${kind} ${f.value} → ${b.decision === "clear" ? "flag cleared" : b.decision === "flag" ? "flagged by hand" : "flag kept"} ← admin ${account} (signer ${signer})`);
      return c.json({ flag: f });
    } catch (e) {
      return fail(c, e);
    }
  });
}

/** Public reads. `clientIp` gives the right address behind a proxy (MCP_TRUST_PROXY). */
export function mountPublicDirectory(app: Hono<any>, dir: SellerDirectory, o: { clientIp: (c: Context) => string; now?: () => number; perMinute?: number; reputation?: Pick<Reputation, "check">; listed?: DirectoryLookup }) {
  const store = o.listed ?? dir.store;
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const limit = o.perMinute ?? 60;
  const hits = new Map<string, { start: number; n: number }>();
  let lastSweep = 0; // a full sweep at most once a window (not on every request while many IPs are live)
  const limited = (c: Context) => {
    const ip = limitKey(o.clientIp(c));
    const t = now();
    const hit = hits.get(ip);
    if (!hit || t - hit.start >= 60) (hits.delete(ip), hits.set(ip, { start: t, n: 1 }));
    else if (++hit.n > limit) return c.json(apiErrorJson("rate_limited"), 429, { "Retry-After": "60" });
    if (hits.size > 10_000 && t - lastSweep >= 60) {
      lastSweep = t;
      for (const [k, v] of hits) if (t - v.start >= 60) hits.delete(k);
    }
    capMap(hits, MAX_LIMITER_KEYS);
    return null;
  };
  // Shared reputation flags (local MCPs ask at payment time): ?host=…&payTo=…
  app.get("/directory/flags", (c) => {
    const r = limited(c);
    if (r) return r;
    c.header("Cache-Control", "public, max-age=300");
    const host = c.req.query("host")?.slice(0, 253);
    const payTo = c.req.query("payTo")?.slice(0, 42);
    return c.json({ flags: o.reputation && host ? o.reputation.check(host, payTo) : [] });
  });
  app.get("/directory", (c) => {
    const r = limited(c);
    if (r) return r;

    c.header("Cache-Control", "public, max-age=300");
    const domain = c.req.query("domain");
    if (domain) {
      const e = store.get(normalizeHost(domain.trim()));
      return c.json({ sellers: e ? [publicView(e)] : [] });
    }
    const n = Number(c.req.query("limit") ?? 20);
    const query = c.req.query("query")?.slice(0, 100);
    return c.json({ sellers: store.search({ query, limit: Number.isInteger(n) && n >= 1 && n <= 100 ? n : 20 }).map(publicView) });
  });
}
