// HTTP routes of the OAuth authorization server and the sign-in page (Hono). The core logic is in oauth.ts / login.ts /
// google.ts / siwe.ts; this file validates requests and manages the session cookie and CSRF protection.
//
// Routes:
//   GET  /.well-known/oauth-protected-resource[/mcp]   RFC 9728
//   GET  /.well-known/oauth-authorization-server       RFC 8414
//   POST /register                                      DCR (rate limited per IP)
//   GET  /authorize                                     request validated → /connect/:id page
//   GET  /connect/:id                                   sign-in + wallet linking + consent page
//   POST /login/email/start | /login/email/verify       email code (bound to the asking browser by a cookie)
//   GET  /login/siwe/message?address=                   SIWE text generated on the server (with a nonce)
//   POST /login/siwe                                    sign in with a wallet
//   GET  /login/google?req= , /login/google/callback    Google OIDC
//   POST /account/wallets                               (session) link the account's first wallet
//   POST /connect/:id/typed-data | approve | deny       (session) wallet-signed consent
//   POST /logout
//   POST /token, POST /revoke                           client endpoints (form body)
// CSRF: session endpoints require the `x-csrf-token` header; session-less sign-in endpoints require a JSON body + same origin (Origin).
// No endpoint gets CORS: another site can't call these endpoints from the browser.

import { SIWE_STATEMENT, TERMS_VERSION } from "./terms.ts";
import { INVITE_COOKIE, type Invites } from "./invites.ts";
import type { Context, Hono } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { createSiweMessage } from "viem/siwe";
import { getAddress, isAddress, isHex, type Address, type Hex } from "viem";
import { AuthorizeError, OAuthError, isLoopback, randomToken, sameSecret, type AuthRequest, type OAuthServer } from "./oauth.ts";
import { LoginError, normalizeEmail, type EmailLogin, type Sessions } from "./login.ts";
import { GoogleError, type GoogleFlow, type GoogleLogin } from "./google.ts";
import { SiweError, type SiweService } from "./siwe.ts";
import { AccountError } from "./sqlite.ts";
import { assertFirstWalletSignIn, type AccountService } from "./accounts.ts";
import type { AuthStore } from "./oauth-store.ts";
import { decisionDomain } from "./approvals.ts";
import { LANG_COOKIE, connectPage, errorPage, isPageLang, pageText, pickLang, type PageLang, localizedMessage } from "./auth-pages.ts";
import { UnauthorizedError } from "./server.ts";
import type { RegionGate } from "./regions.ts";
import { ApiError, apiErrorBody, apiErrorJson, assertNotSanctioned, capMap, limitKey, MAX_LIMITER_KEYS, network, wideLimitKey, type SanctionsCheck } from "@allotrxyz/shared";
import { timingSafeEqual } from "node:crypto";
import type { SignInMethod } from "./emails.ts";

export const SESSION_COOKIE = "allotr_session";
/**
 * On https the session is kept under this name: browsers accept a "__Host-" cookie only from this very host, never from another one
 * under the same domain. The plain name is still read for the sessions that began before (their tokens lack the prefix), which move
 * over the next time they're extended; the last of them end 90 days after their sign-in.
 */
export const HOST_SESSION_COOKIE = `__Host-${SESSION_COOKIE}`;
const HOST_TOKEN = "h.";

/** The browser session's token in a Cookie header. */
export function sessionToken(cookies: string | null | undefined): string | undefined {
  const read = (name: string) => {
    for (const part of (cookies ?? "").split(";")) {
      const i = part.indexOf("=");
      if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
    }
    return undefined;
  };
  const plain = read(SESSION_COOKIE);
  return read(HOST_SESSION_COOKIE) ?? (plain?.startsWith(HOST_TOKEN) ? undefined : plain);
}

/** Removes the session cookie from the browser, under both names. */
export function clearSessionCookie(c: Context, secure: boolean) {
  if (secure) deleteCookie(c, HOST_SESSION_COOKIE, { path: "/", secure });
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
}

/** Binds a Google sign-in to the browser that started it (value = the flow's state). */
export const GOOGLE_COOKIE = "allotr_google";
/** A random id per browser (no personal data): tells a sign-in from a browser the account has used before from a new one. */
export const DEVICE_COOKIE = "allotr_device";
const DEVICE_MAX_AGE = 400 * 86400; // the longest a browser keeps a cookie
/** A random id per browser that an email code is bound to: the code is only accepted from the browser that asked for it. */
export const CODE_COOKIE = "allotr_code";
const CODE_COOKIE_MAX_AGE = 2 * 86400; // outlives a code (10 min) and a browser's 24 h wrong-code lock

/**
 * The browser id for email codes. `create` (asking for a code): the browser's id, a new one if it has none, set as a cookie.
 * Without it (typing the code): the id the browser sent, or undefined.
 */
export function codeBrowser(c: Context, secure: boolean, create: boolean): string | undefined {
  const sent = getCookie(c, CODE_COOKIE);
  const id = sent && /^[A-Za-z0-9_-]{22,64}$/.test(sent) ? sent : undefined;
  if (!create) return id;
  const browser = id ?? randomToken();
  setCookie(c, CODE_COOKIE, browser, { httpOnly: true, sameSite: "Lax", secure, path: "/", maxAge: CODE_COOKIE_MAX_AGE });
  return browser;
}
/** The panel's path: after sign-in, returning is only allowed here. */
export const PANEL_PATH_RE = /^\/app(\/[A-Za-z0-9\-_/]*)?$/;

/** Connection consent (EIP-712): to which app, for which request, on behalf of which account; bound to a one-time request id. */
export const connectTypes = {
  Connect: [
    { name: "client", type: "string" },
    { name: "clientName", type: "string" },
    { name: "redirect", type: "string" },
    { name: "request", type: "string" },
    { name: "account", type: "string" },
    { name: "deadline", type: "uint256" },
  ],
} as const;
export type ConnectMessage = { client: string; clientName: string; redirect: string; request: string; account: string; deadline: bigint };
export type ConnectVerifier = (address: Address, message: ConnectMessage, signature: Hex) => Promise<boolean>;

export type AuthHttpOptions = {
  oauth: OAuthServer;
  store: AuthStore;
  sessions: Sessions;
  email: EmailLogin;
  google?: GoogleLogin;
  siwe: SiweService;
  accounts: AccountService;
  verifyConnect: ConnectVerifier;
  chainId: number;
  /** URL of the built module that offers Base Account on the connect page; without it only browser extensions are offered. */
  baseWallet?: string;
  secureCookies: boolean;
  clientIp?: (c: Context) => string;
  extraOrigins?: string[]; // extra origins counted as same-origin (development only: Vite)
  /** Sends the welcome email to a newly created account (fire and forget; a failure doesn't affect the sign-in). */
  welcome?: (to: string, lang: PageLang) => void;
  /**
   * A sign-in to an existing account with an email, from a browser that account hadn't signed in from before (fire and forget).
   * Not for email-code sign-ins: the code itself just went to that address.
   */
  newDevice?: (to: string, method: SignInMethod, lang: PageLang) => void;
  admins?: () => string[]; // admin account ids (the panel's list)
  /** Tells the account's email address that a wallet was linked (fire and forget). */
  walletChanged?: WalletNotice;
  /** Countries Allotr isn't available in (regions.ts): no new accounts and no new connections from there. */
  region?: RegionGate;
  /** Sanctioned wallets can't open an account or be linked. */
  sanctioned?: SanctionsCheck;
  /** Closed beta: invite codes for new accounts (without it anyone can open an account). */
  invites?: Invites;
  /** The security engine has stopped new accounts (guard.ts); signing in to one there is still works. */
  closed?: () => boolean;
  now?: () => number;
  log?: (line: string) => void;
};

/** A security notice to the account's email address: a wallet was added to or removed from the account. */
export type WalletNotice = (to: string, change: "added" | "removed", wallet: Address, lang: PageLang) => void;

class HttpError extends ApiError {}

/** Simple fixed-window rate limit (in-process; single server process assumption, see the design). */
function limiter(limit: number, windowSeconds: number, now: () => number) {
  const hits = new Map<string, { start: number; n: number }>();
  let lastSweep = 0; // a full sweep at most once a window
  return (key: string) => {
    const t = now();
    const h = hits.get(key);
    if (!h || t - h.start >= windowSeconds) {
      if (hits.size > 10_000 && t - lastSweep >= windowSeconds) {
        lastSweep = t;
        for (const [k, v] of hits) if (t - v.start >= windowSeconds) hits.delete(k);
      }
      hits.delete(key);
      hits.set(key, { start: t, n: 1 });
      capMap(hits, MAX_LIMITER_KEYS);
      return;
    }
    if (++h.n > limit) throw new HttpError("rate_limited", {}, 429);
  };
}

export function mountAuth(app: Hono<any>, o: AuthHttpOptions) {
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const log = o.log ?? (() => {});
  const ip = (c: Context) => o.clientIp?.(c) ?? "local"; // the country rule needs the full address
  const net = (c: Context) => limitKey(ip(c)); // the limits count an IPv6 network as one
  const origins = new Set([new URL(o.oauth.issuer).origin, ...(o.extraOrigins ?? [])]);
  const wideNet = (c: Context) => wideLimitKey(ip(c));
  const limitRegister = limiter(20, 3600, now);
  const limitRegisterWide = limiter(200, 3600, now); // ten networks' worth for a whole IPv6 /48
  const limitLogin = limiter(30, 600, now);
  const limitLoginWide = limiter(300, 600, now); // ten networks' worth, as above: an account costs nothing, and each agent is one more to watch
  const limitToken = limiter(120, 60, now);
  const limitNonce = limiter(60, 600, now); // SIWE messages per IP
  // Each /authorize stores a pending request row and each Google start a state row; /revoke reads the token tables.
  const limitAuthorize = limiter(60, 600, now);
  const limitAuthorizeWide = limiter(600, 600, now);
  const limitRevoke = limiter(120, 60, now);
  const limitNotice = limiter(5, 3600, now);
  const tooMany = (c: Context) => (htmlHeaders(c), c.html(errorPage(localizedMessage(new HttpError("rate_limited", {}, 429), pageLang(c)), pageLang(c)), 429));

  const tokenOf = (c: Context) => sessionToken(c.req.header("cookie"));
  const session = (c: Context) => o.sessions.get(tokenOf(c));
  const setSessionCookie = (c: Context, token: string, maxAge: number) =>
    setCookie(c, o.secureCookies ? HOST_SESSION_COOKIE : SESSION_COOKIE, token, { httpOnly: true, sameSite: "Lax", secure: o.secureCookies, path: "/", maxAge });
  const googleCookie = o.secureCookies ? `__Host-${GOOGLE_COOKIE}` : GOOGLE_COOKIE;
  // Sliding sessions: a request carrying a live session cookie extends it (server record + cookie) at most once a day.
  app.use("*", async (c, next) => {
    await next();
    const token = tokenOf(c);
    if (!token || c.res.headers.get("set-cookie")?.includes(`${SESSION_COOKIE}=`)) return; // signing in/out set it already
    const maxAge = o.sessions.renew(token);
    if (maxAge) setSessionCookie(c, token, maxAge);
  });
  // Language of the server-rendered pages; an explicit ?lang= choice is remembered in a cookie (shared with the panel).
  const pageLang = (c: Context): PageLang => {
    const q = c.req.query("lang");
    if (isPageLang(q)) setCookie(c, LANG_COOKIE, q, { sameSite: "Lax", secure: o.secureCookies, path: "/", maxAge: 365 * 86400 });
    return pickLang(q, getCookie(c, LANG_COOKIE), c.req.header("accept-language"));
  };
  // The language of an email we send from a JSON endpoint: the page's (the panel sends its own), else the remembered choice /
  // the browser language.
  const mailLang = (c: Context, asked: unknown): PageLang =>
    isPageLang(asked) ? asked : pickLang(undefined, getCookie(c, LANG_COOKIE), c.req.header("accept-language"));
  const startSession = (c: Context, account: string, how?: { method: SignInMethod; created: boolean; lang: PageLang; proof?: string }) => {
    // A new account accepted the terms by signing in: the notice sits next to every sign-in button, and a wallet's SIWE
    // message says so in the text it signs (kept as proof). Existing accounts without a record are asked in the panel.
    if (how?.created) o.accounts.acceptTerms(account, { version: TERMS_VERSION, at: now(), method: how.method }, how.proof);
    o.sessions.destroy(tokenOf(c)); // session fixation protection: a new token on every sign-in
    const { token } = o.sessions.create(account, o.secureCookies ? HOST_TOKEN : "");
    if (o.secureCookies && getCookie(c, SESSION_COOKIE)) deleteCookie(c, SESSION_COOKIE, { path: "/" });
    setSessionCookie(c, token, o.sessions.ttl);
    if (how) rememberDevice(c, account, how);
    o.region?.seen(account, ip(c));
  };
  // Closed beta: a NEW account needs the invite code its link left in this browser (checked before anything is used up:
  // the email code, the SIWE nonce). Returns what to call once the account exists.
  const admit = (c: Context, email?: string) => {
    if (o.closed?.()) throw new ApiError("paused", {}, 503);
    o.region?.assert(ip(c)); // a new account can't be opened from a country Allotr isn't available in
    const use = o.invites ? o.invites.admit(getCookie(c, INVITE_COOKIE), email) : () => {};
    return (account: string) => {
      use(account);
      if (o.invites?.required) deleteCookie(c, INVITE_COOKIE, { path: "/" });
    };
  };
  // Known browsers per account: only a hash of (account, device id) is stored, expiring with the cookie.
  const rememberDevice = (c: Context, account: string, how: { method: SignInMethod; created: boolean; lang: PageLang }) => {
    let device = getCookie(c, DEVICE_COOKIE);
    if (!device || !/^[A-Za-z0-9_-]{22,64}$/.test(device)) device = randomToken();
    setCookie(c, DEVICE_COOKIE, device, { httpOnly: true, sameSite: "Lax", secure: o.secureCookies, path: "/", maxAge: DEVICE_MAX_AGE });
    const key = o.sessions.deviceKey(account, device);
    const known = o.store.getRequest(key, now()) !== undefined;
    o.store.deleteRequest(key);
    o.store.putRequest(key, { at: now() }, now() + DEVICE_MAX_AGE);
    if (known || how.created || how.method === "email") return;
    const email = o.accounts.get(account)?.email;
    try {
      limitNotice(`device:${account}`); // at most a few notices an hour per account (a sign-in loop doesn't flood the inbox)
    } catch {
      return;
    }
    if (email) o.newDevice?.(email, how.method, how.lang);
  };
  const knownDevice = (c: Context, email: string) => {
    const account = o.accounts.findByEmail(normalizeEmail(email))?.id;
    const device = getCookie(c, DEVICE_COOKIE);
    return !!account && !!device && o.store.getRequest(o.sessions.deviceKey(account, device), now()) !== undefined;
  };
  // Session-less JSON endpoints: must come from the same origin (if a browser calls from another site, Origin differs).
  const sameOrigin = (c: Context) => {
    const ori = c.req.header("origin");
    if (ori && !origins.has(ori)) throw new HttpError("origin_not_allowed", {}, 403);
    if (!(c.req.header("content-type") ?? "").startsWith("application/json")) throw new HttpError("bad_request", { detail: "body must be JSON" }, 415);
  };
  const requireSession = (c: Context) => {
    sameOrigin(c);
    const s = session(c);
    if (!s) throw new HttpError("session_expired", {}, 401);
    if (!sameSecret(c.req.header("x-csrf-token"), s.csrf)) throw new HttpError("csrf_invalid", {}, 403);
    return s;
  };
  const json = async (c: Context) => ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const fail = (c: Context, e: unknown) => {
    if (e instanceof HttpError || e instanceof LoginError) return c.json(apiErrorBody(e), e.status as 400);
    if (e instanceof SiweError || e instanceof AccountError) return c.json(apiErrorBody(e), e.status as 400); // ApiError: 400 unless set (e.g. 429)
    if (e instanceof AuthorizeError && e.expired) return c.json(apiErrorJson("connect_expired"), 400);
    if (e instanceof GoogleError || e instanceof AuthorizeError) return c.json(apiErrorBody(e), 400);
    if (e instanceof ApiError) return c.json(apiErrorBody(e), e.status as 400); // coded errors from other modules (e.g. invites)
    log(`authorization error: ${(e as Error).message}`);
    return c.json(apiErrorJson("unexpected"), 500);
  };
  const noStore = (c: Context) => {
    c.header("Cache-Control", "no-store");
    c.header("Pragma", "no-cache");
  };
  // Base Account's module comes from the panel's build (same origin): only that folder is allowed besides the page's own script.
  // Its dialog (shown when the browser blocks the wallet window) brings its own <style>, so styles can't be tied to the nonce.
  const baseScripts = o.baseWallet ? ` ${new URL(".", o.baseWallet).href}` : "";
  const htmlHeaders = (c: Context, nonce?: string) => {
    noStore(c);
    c.header("Content-Security-Policy", `default-src 'none'; ${nonce ? `script-src 'nonce-${nonce}'${baseScripts}; style-src 'unsafe-inline'; ` : "style-src 'unsafe-inline'; "}img-src data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`);
    c.header("X-Frame-Options", "DENY");
    c.header("Referrer-Policy", "no-referrer");
  };
  const request = (id: string) => {
    const r = o.oauth.request(id);
    if (!r) throw new AuthorizeError("the connection request expired; reconnect from the app", true);
    return r;
  };

  // ── Metadata ──
  const prm = (c: Context) => c.json(o.oauth.resourceMetadata());
  app.get("/.well-known/oauth-protected-resource", prm);
  app.get("/.well-known/oauth-protected-resource/mcp", prm);
  app.get("/.well-known/oauth-authorization-server", (c) => c.json(o.oauth.metadata()));

  // ── Client registration ──
  app.post("/register", async (c) => {
    try {
      limitRegister(`reg:${net(c)}`);
      limitRegisterWide(`reg:${wideNet(c)}`);
      noStore(c);
      return c.json(o.oauth.register(await c.req.json().catch(() => null)), 201);
    } catch (e) {
      if (e instanceof OAuthError) return c.json(e.body(), e.status as 400);
      if (e instanceof HttpError) return c.json({ error: "too_many_requests", error_description: e.message }, 429);
      throw e;
    }
  });

  // ── Authorization request ──
  app.get("/authorize", async (c) => {
    try {
      limitAuthorize(`authorize:${net(c)}`);
      limitAuthorizeWide(`authorize:${wideNet(c)}`);
    } catch {
      return tooMany(c);
    }
    try {
      const req = await o.oauth.startAuthorization(new URL(c.req.url).searchParams);
      return c.redirect(`/connect/${encodeURIComponent(req.id)}`, 302);
    } catch (e) {
      if (e instanceof AuthorizeError) {
        // Always our own error page: nothing the user hasn't approved or denied sends the browser to the client's address
        // (anyone can register a client, so a redirect here would turn a link on this domain into a link to any site).
        htmlHeaders(c);
        return c.html(errorPage(localizedMessage(e, pageLang(c)), pageLang(c)), 400);
      }
      throw e;
    }
  });

  app.get("/connect/:id", (c) => {
    let req: AuthRequest;
    try {
      req = request(c.req.param("id"));
    } catch (e) {
      htmlHeaders(c);
      return c.html(errorPage(localizedMessage(e, pageLang(c)), pageLang(c)), 400);
    }
    try {
      o.region?.assert(ip(c), session(c)?.account); // said before anyone signs in or signs anything
    } catch (e) {
      htmlHeaders(c);
      return c.html(errorPage(localizedMessage(e, pageLang(c)), pageLang(c)), (e as ApiError).status as 403);
    }
    const s = session(c);
    const acc = s ? o.accounts.get(s.account) : undefined;
    const redirect = new URL(req.redirectUri);
    const nonce = randomToken(16);
    htmlHeaders(c, nonce);
    return c.html(
      connectPage(
        {
          request: req.id, clientName: req.clientName, clientId: req.clientId, redirectHost: redirect.host, loopback: isLoopback(redirect),
          loggedIn: !!acc, wallets: acc ? o.accounts.wallets(acc.id) : [], google: !!o.google, chainId: o.chainId,
          ...(o.baseWallet ? { baseWallet: o.baseWallet } : {}),
          chain: { name: network.name, rpc: network.publicRpc, explorer: network.explorer },
          ...(acc?.email ? { email: acc.email } : {}),
          ...(acc ? { orchestrator: o.accounts.ensureOrchestrator(acc.id), csrf: s!.csrf } : {}),
        },
        nonce,
        pageLang(c),
      ),
    );
  });

  // ── Sign-in: email ──
  app.post("/login/email/start", async (c) => {
    try {
      sameOrigin(c);
      limitLogin(`email:${net(c)}`);
      limitLoginWide(wideNet(c));
      const b = await json(c);
      const email = String(b.email ?? "");
      await o.email.start(email, codeBrowser(c, o.secureCookies, true)!, mailLang(c, b.lang), undefined, { ip: ip(c), known: knownDevice(c, email) });
      return c.json({ ok: true });
    } catch (e) {
      return fail(c, e);
    }
  });
  app.post("/login/email/verify", async (c) => {
    try {
      sameOrigin(c);
      limitLogin(`verify:${net(c)}`);
      const b = await json(c);
      const typed = normalizeEmail(String(b.email ?? ""));
      // The invite is checked only once the code is right (and before it's used up): whether an address has an account is
      // told to nobody but the person reading its inbox. No await from here to the account's creation.
      let admitted: ((account: string) => void) | undefined;
      const email = o.email.verify(typed, String(b.code ?? ""), codeBrowser(c, o.secureCookies, false), undefined, () => {
        if (!o.accounts.findByEmail(typed)) admitted = admit(c, typed);
      });
      const { account, created } = o.accounts.signInWithEmail(email);
      if (created) admitted?.(account.id);
      startSession(c, account.id, { method: "email", created, lang: mailLang(c, b.lang) });
      log(`sign-in (email${created ? ", new account" : ""}): ${account.id}`);
      if (created) o.welcome?.(email, mailLang(c, b.lang));
      return c.json({ ok: true, created });
    } catch (e) {
      return fail(c, e);
    }
  });

  // ── Sign-in / wallet linking: SIWE ──
  // Invite link: keeps the code in this browser, then the panel's sign-in. The code is used up only when an account is opened.
  app.get("/invite/:code", (c) => {
    if (!o.invites?.required) return c.redirect("/app/", 302);
    htmlHeaders(c);
    try {
      const code = c.req.param("code").trim().toUpperCase();
      if (!o.invites.peek(code, net(c))) return c.html(errorPage(localizedMessage(new ApiError("invite_invalid"), pageLang(c)), pageLang(c)), 404);
      setCookie(c, INVITE_COOKIE, code, { httpOnly: true, sameSite: "Lax", secure: o.secureCookies, path: "/", maxAge: 30 * 86_400 });
      return c.redirect("/app/", 302);
    } catch (e) {
      return c.html(errorPage(localizedMessage(e, pageLang(c)), pageLang(c)), 429);
    }
  });

  app.get("/login/siwe/message", (c) => {
    const a = c.req.query("address") ?? "";
    if (!isAddress(a, { strict: false })) return c.json(apiErrorJson("address_invalid"), 400);
    noStore(c);
    try {
      limitNonce(net(c));
    } catch (e) {
      return fail(c, e);
    }
    try {
      const message = createSiweMessage({
        ...o.siwe.params(), address: getAddress(a), nonce: o.siwe.nonce(), issuedAt: new Date(now() * 1000),
        expirationTime: new Date((now() + o.siwe.ttlSeconds) * 1000), // same as the nonce (15 min: linking a wallet is two signatures)
        statement: SIWE_STATEMENT,
      });
      return c.json({ message });
    } catch (e) {
      return fail(c, e);
    }
  });
  const siweBody = async (c: Context, before?: (claimed: Address) => void) => {
    const b = await json(c);
    if (typeof b.message !== "string" || !isHex(b.signature)) throw new HttpError("bad_request", { detail: "body must be { message, signature }" });
    before?.(o.siwe.addressOf(b.message)); // e.g. the invite check, before the nonce is used up
    const address = await o.siwe.verify(b.message, b.signature as Hex);
    lastProof.set(c, JSON.stringify({ message: b.message, signature: b.signature })); // kept as terms proof for a new account
    return address;
  };
  const lastProof = new WeakMap<Context, string>();

  app.post("/login/siwe", async (c) => {
    try {
      sameOrigin(c);
      limitLogin(`siwe:${net(c)}`);
      limitLoginWide(wideNet(c));
      const address = await siweBody(c, (claimed) => {
        if (!o.accounts.findByWallet(claimed)) admit(c); // refused before the nonce is used up
      });
      if (!o.accounts.findByWallet(address)) await assertNotSanctioned(o.sanctioned, address);
      // Checked again now that the signature is verified, with no await before the account exists: verifying takes time, and
      // requests signing in different new wallets with one invite in the meantime would otherwise all pass the first check.
      const admitted = o.accounts.findByWallet(address) ? undefined : admit(c);
      const { account, created } = o.accounts.signInWithWallet(address);
      if (created) admitted?.(account.id);
      startSession(c, account.id, { method: "wallet", created, lang: mailLang(c, undefined), ...(created && lastProof.has(c) ? { proof: lastProof.get(c)! } : {}) });
      log(`sign-in (wallet${created ? ", new account" : ""}): ${account.id}`);
      return c.json({ ok: true, created });
    } catch (e) {
      return fail(c, e);
    }
  });
  app.post("/account/wallets", async (c) => {
    try {
      const s = requireSession(c);
      o.region?.assert(ip(c), s.account);
      const address = await siweBody(c);
      await assertNotSanctioned(o.sanctioned, address);
      if (o.accounts.wallets(s.account).length)
        throw new HttpError("account_has_wallet");
      const admin = !!o.admins?.().includes(s.account);
      assertFirstWalletSignIn(admin, s.since, now());
      o.accounts.linkWallet(s.account, address);
      if (admin) log(`!!! first wallet linked to the admin account ${s.account}: ${address}. If this wasn't you, remove the account from MCP_ADMIN_ACCOUNTS`);
      const email = o.accounts.get(s.account)?.email;
      if (email) o.walletChanged?.(email, "added", address, mailLang(c, undefined));
      return c.json({ ok: true, wallets: o.accounts.wallets(s.account) });
    } catch (e) {
      return fail(c, e);
    }
  });

  // ── Sign-in: Google ──
  app.get("/login/google", (c) => {
    if (!o.google) return c.html(errorPage(pageText(pageLang(c)).googleOff, pageLang(c)), 404);
    try {
      limitAuthorize(`google:${net(c)}`);
    } catch {
      return tooMany(c);
    }
    try {
      // Return: either the pending OAuth request's page or the panel (only under /app; no open redirect).
      const ret = c.req.query("return");
      const back = ret !== undefined ? (PANEL_PATH_RE.test(ret) ? ret : null) : `/connect/${encodeURIComponent(request(c.req.query("req") ?? "").id)}`;
      if (!back) throw new Error("invalid return address");
      const { url, flow } = o.google.begin();
      o.store.putRequest(`google:${flow.state}`, { flow, back }, now() + 600);
      // Bind the flow to THIS browser: the callback must come back with the same cookie. Otherwise someone could finish a Google
      // sign-in with their own account and send the callback link to a victim, whose browser would land in the attacker's account
      // (login CSRF; a wallet linked there afterwards would be in the attacker's hands).
      setCookie(c, googleCookie, flow.state, { httpOnly: true, sameSite: "Lax", secure: o.secureCookies, path: "/", maxAge: 600 });
      return c.redirect(url, 302);
    } catch (e) {
      if (!(e instanceof ApiError)) log(`Google sign-in couldn't start: ${(e as Error).message}`); // the page only shows a plain sentence
      htmlHeaders(c);
      return c.html(errorPage(localizedMessage(e, pageLang(c)), pageLang(c)), 400);
    }
  });
  app.get("/login/google/callback", async (c) => {
    htmlHeaders(c);
    if (!o.google) return c.html(errorPage(pageText(pageLang(c)).googleOff, pageLang(c)), 404);
    const state = c.req.query("state") ?? "";
    const saved = state ? o.store.getRequest<{ flow: GoogleFlow; back: string }>(`google:${state}`, now()) : undefined;
    if (saved) o.store.deleteRequest(`google:${state}`); // one-time
    if (!saved) return c.html(errorPage(pageText(pageLang(c)).googleExpired, pageLang(c)), 400);
    const bound = getCookie(c, googleCookie);
    deleteCookie(c, googleCookie, { path: "/", secure: o.secureCookies });
    if (!bound || bound.length !== state.length || !timingSafeEqual(Buffer.from(bound), Buffer.from(state)))
      return c.html(errorPage(localizedMessage(new ApiError("google_browser"), pageLang(c)), pageLang(c)), 400);
    if (c.req.query("error")) return c.redirect(saved.back, 302);
    try {
      const id = await o.google.finish(c.req.query("code") ?? "", saved.flow);
      const known = o.accounts.findByGoogleSub(id.sub) ?? (id.email && id.emailVerified ? o.accounts.findByEmail(id.email) : undefined);
      const admitted = known ? undefined : admit(c, id.email && id.emailVerified ? id.email : undefined);
      const account = googleAccount(o.accounts, id);
      admitted?.(account);
      startSession(c, account, { method: "google", created: !known, lang: pageLang(c) });
      log(`sign-in (Google${known ? "" : ", new account"}): ${account}`);
      if (!known && id.email && id.emailVerified) o.welcome?.(id.email, pageLang(c));
      return c.redirect(saved.back, 302);
    } catch (e) {
      if (!(e instanceof ApiError)) log(`Google sign-in failed: ${(e as Error).message}`);
      return c.html(errorPage(localizedMessage(e, pageLang(c)), pageLang(c)), 400);
    }
  });

  // ── Approval ──
  const connectMessage = (req: AuthRequest, account: string, deadline: bigint): ConnectMessage => ({
    client: req.clientId, clientName: req.clientName, redirect: req.redirectUri, request: req.id, account, deadline,
  });
  app.post("/connect/:id/typed-data", async (c) => {
    try {
      const s = requireSession(c);
      const req = request(c.req.param("id"));
      const m = connectMessage(req, s.account, BigInt(now() + 600));
      return c.json({
        typedData: {
          domain: decisionDomain(o.chainId),
          types: { EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }], ...connectTypes },
          primaryType: "Connect",
          message: { ...m, deadline: m.deadline.toString() },
        },
      });
    } catch (e) {
      return fail(c, e);
    }
  });
  app.post("/connect/:id/approve", async (c) => {
    try {
      const s = requireSession(c);
      const req = request(c.req.param("id"));
      o.region?.assert(ip(c), s.account);
      const b = await json(c);
      if (typeof b.address !== "string" || !isAddress(b.address, { strict: false }) || typeof b.deadline !== "string" || !/^\d{1,12}$/.test(b.deadline) || !isHex(b.signature))
        throw new HttpError("bad_request", { detail: "body must be { address, deadline, signature }" });
      const deadline = BigInt(b.deadline);
      if (deadline < BigInt(now()) || deadline > BigInt(now() + 3600)) throw new HttpError("deadline_invalid");
      const address = getAddress(b.address);
      if (!o.accounts.wallets(s.account).includes(address)) throw new HttpError("signer_not_linked");
      if (!(await o.verifyConnect(address, connectMessage(req, s.account, deadline), b.signature as Hex).catch(() => false)))
        throw new HttpError("signature_unverified");
      if (!o.accounts.wallets(s.account).includes(address)) throw new HttpError("signer_not_linked"); // removed while the signature was checked
      const redirect = o.oauth.approve(req.id, s.account, address);
      o.region?.seen(s.account, ip(c));
      log(`connection approved: ${req.clientName} (${req.clientId}) → account ${s.account}, signer ${address}`);
      return c.json({ redirect });
    } catch (e) {
      return fail(c, e);
    }
  });
  app.post("/connect/:id/deny", async (c) => {
    try {
      sameOrigin(c);
      return c.json({ redirect: o.oauth.deny(request(c.req.param("id")).id) });
    } catch (e) {
      return fail(c, e);
    }
  });
  app.post("/logout", (c) => {
    try {
      sameOrigin(c); // another site can't sign the user out
    } catch (e) {
      if (e instanceof HttpError) return c.json(apiErrorBody(e), e.status as 403);
      throw e;
    }
    o.sessions.destroy(tokenOf(c));
    clearSessionCookie(c, o.secureCookies);
    return c.json({ ok: true });
  });

  // ── Client endpoints ──
  const form = async (c: Context) => {
    if (!(c.req.header("content-type") ?? "").startsWith("application/x-www-form-urlencoded")) throw new OAuthError("invalid_request", "body must be application/x-www-form-urlencoded");
    return new URLSearchParams(await c.req.text());
  };
  app.post("/token", async (c) => {
    noStore(c);
    try {
      limitToken(`token:${net(c)}`);
      return c.json(await o.oauth.token(await form(c), c.req.header("authorization")));
    } catch (e) {
      if (e instanceof OAuthError) {
        if (e.status === 401) c.header("WWW-Authenticate", 'Basic realm="Allotr"');
        return c.json(e.body(), e.status as 400);
      }
      if (e instanceof HttpError) return c.json({ error: "slow_down", error_description: e.message }, 429);
      throw e;
    }
  });
  app.post("/revoke", async (c) => {
    try {
      limitRevoke(`revoke:${net(c)}`);
    } catch {
      return c.json({ error: "slow_down", error_description: "too many requests" }, 429);
    }
    try {
      await o.oauth.revoke(await form(c), c.req.header("authorization"));
      return c.body(null, 200);
    } catch (e) {
      if (e instanceof OAuthError) return c.json(e.body(), e.status as 400);
      throw e;
    }
  });
}

/** Maps a Google identity to an account: first Google `sub`; then ONLY an existing account with a verified email; otherwise a new account. */
export function googleAccount(accounts: AccountService, id: { sub: string; email?: string; emailVerified: boolean }): string {
  const bySub = accounts.findByGoogleSub(id.sub);
  if (bySub) return bySub.id;
  if (id.email && id.emailVerified) {
    const byEmail = accounts.findByEmail(id.email);
    if (byEmail) {
      accounts.setGoogleSub(byEmail.id, id.sub);
      return byEmail.id;
    }
    return accounts.create({ email: id.email, googleSub: id.sub }).id;
  }
  return accounts.create({ googleSub: id.sub }).id; // unverified email: not written to the account
}

/**
 * Tenant resolution for MCP endpoints: `Authorization: Bearer <access token>` → account → tenant.
 * Without/with an invalid token, 401 + `WWW-Authenticate` (from which the client finds the protected resource metadata and the AS).
 * `devAccountHeader`: the old `X-Allotr-Account` header, for local development only (if explicitly enabled).
 */
export function bearerResolver<T>(o: { oauth: OAuthServer; tenant: (account: string) => T; accountExists: (id: string) => boolean; devAccountHeader?: boolean }) {
  const meta = `${o.oauth.issuer}/.well-known/oauth-protected-resource/mcp`;
  const scope = o.oauth.scopes.join(" ");
  return (req: Request): T => {
    const auth = req.headers.get("authorization") ?? "";
    if (auth.startsWith("Bearer ")) {
      const t = o.oauth.verifyAccess(auth.slice(7).trim());
      if (!t || !o.accountExists(t.account))
        throw new UnauthorizedError("access token invalid or expired", `Bearer error="invalid_token", resource_metadata="${meta}", scope="${scope}"`);
      return o.tenant(t.account);
    }
    if (o.devAccountHeader) {
      const id = req.headers.get("x-allotr-account");
      if (id && o.accountExists(id)) return o.tenant(id);
    }
    throw new UnauthorizedError("authentication required", `Bearer resource_metadata="${meta}", scope="${scope}"`);
  };
}
