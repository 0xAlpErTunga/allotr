// OAuth yetkilendirme sunucusunun ve giriş sayfasının HTTP yolları (Hono). Çekirdek mantık oauth.ts / login.ts /
// google.ts / siwe.ts'de; burası istekleri doğrular, oturum çerezini ve CSRF korumasını yönetir.
//
// Yollar:
//   GET  /.well-known/oauth-protected-resource[/mcp]   RFC 9728
//   GET  /.well-known/oauth-authorization-server       RFC 8414
//   POST /register                                      DCR (IP başına hız sınırı)
//   GET  /authorize                                     istek doğrulanır → /connect/:id sayfası
//   GET  /connect/:id                                   giriş + cüzdan bağlama + onay sayfası
//   POST /login/email/start | /login/email/verify       e-posta kodu
//   GET  /login/siwe/message?address=                   sunucuda üretilen SIWE metni (nonce'lu)
//   POST /login/siwe                                    cüzdanla giriş
//   GET  /login/google?req= , /login/google/callback    Google OIDC
//   POST /account/wallets                               (oturum) hesaptaki ilk cüzdanı bağla
//   POST /connect/:id/typed-data | approve | deny       (oturum) cüzdan imzalı onay
//   POST /logout
//   POST /token, POST /revoke                           istemci uçları (form gövdesi)
// CSRF: oturumlu uçlar `x-csrf-token` başlığı ister; oturumsuz giriş uçları JSON gövde + aynı köken (Origin) ister.
// Hiçbir uca CORS izni verilmez: başka bir site bu uçları tarayıcıdan çağıramaz.

import type { Context, Hono } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { createSiweMessage } from "viem/siwe";
import { getAddress, isAddress, isHex, type Address, type Hex } from "viem";
import { AuthorizeError, OAuthError, isLoopback, randomToken, type AuthRequest, type OAuthServer } from "./oauth.ts";
import { LoginError, type EmailLogin, type Sessions } from "./login.ts";
import { GoogleError, type GoogleFlow, type GoogleLogin } from "./google.ts";
import { SiweError, type SiweService } from "./siwe.ts";
import { AccountError } from "./sqlite.ts";
import type { AccountService } from "./accounts.ts";
import type { AuthStore } from "./oauth-store.ts";
import { decisionDomain } from "./approvals.ts";
import { connectPage, errorPage } from "./auth-pages.ts";
import { UnauthorizedError } from "./server.ts";

export const SESSION_COOKIE = "allotr_session";
/** Panelin yolu: girişten sonra sadece buraya dönülebilir. */
export const PANEL_PATH_RE = /^\/app(\/[A-Za-z0-9\-_/]*)?$/;

/** Bağlantı onayı (EIP-712): hangi uygulamaya, hangi isteğe, hangi hesap adına; tek kullanımlık istek kimliğine bağlı. */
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
  secureCookies: boolean;
  clientIp?: (c: Context) => string;
  extraOrigins?: string[]; // aynı kökten sayılacak ek kökenler (yalnızca geliştirme: Vite)
  now?: () => number;
  log?: (line: string) => void;
};

class HttpError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/** Basit sabit pencereli hız sınırı (süreç içi; tek sunucu süreci varsayımı, bkz. tasarım). */
function limiter(limit: number, windowSeconds: number, now: () => number) {
  const hits = new Map<string, { start: number; n: number }>();
  return (key: string) => {
    const t = now();
    const h = hits.get(key);
    if (!h || t - h.start >= windowSeconds) {
      if (hits.size > 10_000) for (const [k, v] of hits) if (t - v.start >= windowSeconds) hits.delete(k);
      hits.set(key, { start: t, n: 1 });
      return;
    }
    if (++h.n > limit) throw new HttpError("çok fazla istek; biraz sonra tekrar dene", 429);
  };
}

export function mountAuth(app: Hono<any>, o: AuthHttpOptions) {
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const log = o.log ?? (() => {});
  const ip = (c: Context) => o.clientIp?.(c) ?? "local";
  const origins = new Set([new URL(o.oauth.issuer).origin, ...(o.extraOrigins ?? [])]);
  const limitRegister = limiter(20, 3600, now);
  const limitLogin = limiter(30, 600, now);
  const limitToken = limiter(120, 60, now);

  const session = (c: Context) => o.sessions.get(getCookie(c, SESSION_COOKIE));
  const startSession = (c: Context, account: string) => {
    o.sessions.destroy(getCookie(c, SESSION_COOKIE)); // oturum sabitleme (fixation) önlemi: her girişte yeni jeton
    const { token } = o.sessions.create(account);
    setCookie(c, SESSION_COOKIE, token, { httpOnly: true, sameSite: "Lax", secure: o.secureCookies, path: "/", maxAge: o.sessions.ttl });
  };
  // Oturumsuz JSON uçları: aynı kökten gelmeli (tarayıcı başka siteden çağırırsa Origin farklı olur).
  const sameOrigin = (c: Context) => {
    const ori = c.req.header("origin");
    if (ori && !origins.has(ori)) throw new HttpError("izin verilmeyen köken", 403);
    if (!(c.req.header("content-type") ?? "").startsWith("application/json")) throw new HttpError("gövde JSON olmalı", 415);
  };
  const requireSession = (c: Context) => {
    sameOrigin(c);
    const s = session(c);
    if (!s) throw new HttpError("oturum yok ya da süresi doldu; sayfayı yenile", 401);
    if (c.req.header("x-csrf-token") !== s.csrf) throw new HttpError("CSRF jetonu geçersiz", 403);
    return s;
  };
  const json = async (c: Context) => ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const fail = (c: Context, e: unknown) => {
    if (e instanceof HttpError || e instanceof LoginError) return c.json({ error: e.message }, e.status as 400);
    if (e instanceof SiweError || e instanceof AccountError || e instanceof GoogleError || e instanceof AuthorizeError) return c.json({ error: e.message }, 400);
    log(`yetkilendirme hatası: ${(e as Error).message}`);
    return c.json({ error: "beklenmeyen hata" }, 500);
  };
  const noStore = (c: Context) => {
    c.header("Cache-Control", "no-store");
    c.header("Pragma", "no-cache");
  };
  const htmlHeaders = (c: Context, nonce?: string) => {
    noStore(c);
    c.header("Content-Security-Policy", `default-src 'none'; ${nonce ? `script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}' 'unsafe-inline'; ` : "style-src 'unsafe-inline'; "}img-src data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`);
    c.header("X-Frame-Options", "DENY");
    c.header("Referrer-Policy", "no-referrer");
  };
  const request = (id: string) => {
    const r = o.oauth.request(id);
    if (!r) throw new AuthorizeError("bağlantı isteğinin süresi doldu; uygulamadan yeniden bağlan");
    return r;
  };

  // ── Meta veri ──
  const prm = (c: Context) => c.json(o.oauth.resourceMetadata());
  app.get("/.well-known/oauth-protected-resource", prm);
  app.get("/.well-known/oauth-protected-resource/mcp", prm);
  app.get("/.well-known/oauth-authorization-server", (c) => c.json(o.oauth.metadata()));

  // ── İstemci kaydı ──
  app.post("/register", async (c) => {
    try {
      limitRegister(`reg:${ip(c)}`);
      noStore(c);
      return c.json(o.oauth.register(await c.req.json().catch(() => null)), 201);
    } catch (e) {
      if (e instanceof OAuthError) return c.json(e.body(), e.status as 400);
      if (e instanceof HttpError) return c.json({ error: "too_many_requests", error_description: e.message }, 429);
      throw e;
    }
  });

  // ── Yetki isteği ──
  app.get("/authorize", async (c) => {
    try {
      const req = await o.oauth.startAuthorization(new URL(c.req.url).searchParams);
      return c.redirect(`/connect/${encodeURIComponent(req.id)}`, 302);
    } catch (e) {
      if (e instanceof AuthorizeError) {
        if (e.redirect) return c.redirect(e.redirect, 302);
        htmlHeaders(c);
        return c.html(errorPage(e.message), 400);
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
      return c.html(errorPage((e as Error).message), 400);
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
          ...(acc?.email ? { email: acc.email } : {}),
          ...(acc ? { orchestrator: o.accounts.ensureOrchestrator(acc.id), csrf: s!.csrf } : {}),
        },
        nonce,
      ),
    );
  });

  // ── Giriş: e-posta ──
  app.post("/login/email/start", async (c) => {
    try {
      sameOrigin(c);
      limitLogin(`email:${ip(c)}`);
      const b = await json(c);
      await o.email.start(String(b.email ?? ""));
      return c.json({ ok: true });
    } catch (e) {
      return fail(c, e);
    }
  });
  app.post("/login/email/verify", async (c) => {
    try {
      sameOrigin(c);
      limitLogin(`verify:${ip(c)}`);
      const b = await json(c);
      const email = o.email.verify(String(b.email ?? ""), String(b.code ?? ""));
      const { account, created } = o.accounts.signInWithEmail(email);
      startSession(c, account.id);
      log(`giriş (e-posta${created ? ", yeni hesap" : ""}): ${account.id}`);
      return c.json({ ok: true });
    } catch (e) {
      return fail(c, e);
    }
  });

  // ── Giriş / cüzdan bağlama: SIWE ──
  app.get("/login/siwe/message", (c) => {
    const a = c.req.query("address") ?? "";
    if (!isAddress(a, { strict: false })) return c.json({ error: "geçersiz adres" }, 400);
    noStore(c);
    const message = createSiweMessage({
      ...o.siwe.params(), address: getAddress(a), nonce: o.siwe.nonce(), issuedAt: new Date(now() * 1000),
      expirationTime: new Date((now() + 300) * 1000), statement: "Allotr hesabına giriş / cüzdan bağlama. Bu imza ETH harcamaz.",
    });
    return c.json({ message });
  });
  const siweBody = async (c: Context) => {
    const b = await json(c);
    if (typeof b.message !== "string" || !isHex(b.signature)) throw new HttpError("gövde { message, signature } olmalı");
    return o.siwe.verify(b.message, b.signature as Hex);
  };
  app.post("/login/siwe", async (c) => {
    try {
      sameOrigin(c);
      limitLogin(`siwe:${ip(c)}`);
      const address = await siweBody(c);
      const { account, created } = o.accounts.signInWithWallet(address);
      startSession(c, account.id);
      log(`giriş (cüzdan${created ? ", yeni hesap" : ""}): ${account.id}`);
      return c.json({ ok: true });
    } catch (e) {
      return fail(c, e);
    }
  });
  app.post("/account/wallets", async (c) => {
    try {
      const s = requireSession(c);
      const address = await siweBody(c);
      if (o.accounts.wallets(s.account).length)
        throw new HttpError("hesapta zaten cüzdan var; yeni cüzdan bağlı bir cüzdanın onayıyla panelden eklenir");
      o.accounts.linkWallet(s.account, address);
      return c.json({ ok: true, wallets: o.accounts.wallets(s.account) });
    } catch (e) {
      return fail(c, e);
    }
  });

  // ── Giriş: Google ──
  app.get("/login/google", (c) => {
    if (!o.google) return c.html(errorPage("Google ile giriş bu sunucuda açık değil"), 404);
    try {
      // Dönüş: ya bekleyen OAuth isteğinin sayfası ya da panel (sadece /app altı; açık yönlendirme yok).
      const ret = c.req.query("return");
      const back = ret !== undefined ? (PANEL_PATH_RE.test(ret) ? ret : null) : `/connect/${encodeURIComponent(request(c.req.query("req") ?? "").id)}`;
      if (!back) throw new Error("geçersiz dönüş adresi");
      const { url, flow } = o.google.begin();
      o.store.putRequest(`google:${flow.state}`, { flow, back }, now() + 600);
      return c.redirect(url, 302);
    } catch (e) {
      htmlHeaders(c);
      return c.html(errorPage((e as Error).message), 400);
    }
  });
  app.get("/login/google/callback", async (c) => {
    htmlHeaders(c);
    if (!o.google) return c.html(errorPage("Google ile giriş bu sunucuda açık değil"), 404);
    const state = c.req.query("state") ?? "";
    const saved = state ? o.store.getRequest<{ flow: GoogleFlow; back: string }>(`google:${state}`, now()) : undefined;
    if (saved) o.store.deleteRequest(`google:${state}`); // tek kullanımlık
    if (!saved) return c.html(errorPage("Google girişi zaman aşımına uğradı ya da geçersiz; yeniden dene"), 400);
    if (c.req.query("error")) return c.redirect(saved.back, 302);
    try {
      const id = await o.google.finish(c.req.query("code") ?? "", saved.flow);
      const account = googleAccount(o.accounts, id);
      startSession(c, account);
      log(`giriş (Google): ${account}`);
      return c.redirect(saved.back, 302);
    } catch (e) {
      return c.html(errorPage((e as Error).message), 400);
    }
  });

  // ── Onay ──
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
      const b = await json(c);
      if (typeof b.address !== "string" || !isAddress(b.address, { strict: false }) || typeof b.deadline !== "string" || !/^\d{1,12}$/.test(b.deadline) || !isHex(b.signature))
        throw new HttpError("gövde { address, deadline, signature } olmalı");
      const deadline = BigInt(b.deadline);
      if (deadline < BigInt(now()) || deadline > BigInt(now() + 3600)) throw new HttpError("imzanın süresi geçersiz");
      const address = getAddress(b.address);
      if (!o.accounts.wallets(s.account).includes(address)) throw new HttpError("imzalayan cüzdan bu hesaba bağlı değil");
      if (!(await o.verifyConnect(address, connectMessage(req, s.account, deadline), b.signature as Hex).catch(() => false)))
        throw new HttpError("imza doğrulanamadı");
      const redirect = o.oauth.approve(req.id, s.account);
      log(`bağlantı onaylandı: ${req.clientName} (${req.clientId}) → hesap ${s.account}, imzalayan ${address}`);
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
    o.sessions.destroy(getCookie(c, SESSION_COOKIE));
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ ok: true });
  });

  // ── İstemci uçları ──
  const form = async (c: Context) => {
    if (!(c.req.header("content-type") ?? "").startsWith("application/x-www-form-urlencoded")) throw new OAuthError("invalid_request", "gövde application/x-www-form-urlencoded olmalı");
    return new URLSearchParams(await c.req.text());
  };
  app.post("/token", async (c) => {
    noStore(c);
    try {
      limitToken(`token:${ip(c)}`);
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
      await o.oauth.revoke(await form(c), c.req.header("authorization"));
      return c.body(null, 200);
    } catch (e) {
      if (e instanceof OAuthError) return c.json(e.body(), e.status as 400);
      throw e;
    }
  });
}

/** Google kimliğini hesaba eşler: önce Google `sub`; sonra SADECE doğrulanmış e-postayla var olan hesap; yoksa yeni hesap. */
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
  return accounts.create({ googleSub: id.sub }).id; // doğrulanmamış e-posta: hesaba yazılmaz
}

/**
 * MCP uç noktaları için kiracı çözümü: `Authorization: Bearer <erişim jetonu>` → hesap → kiracı.
 * Jeton yoksa/geçersizse 401 + `WWW-Authenticate` (istemci buradan korunan kaynak meta verisini ve AS'yi bulur).
 * `devAccountHeader`: sadece yerel geliştirme için eski `X-Allotr-Account` başlığı (açıkça açılırsa).
 */
export function bearerResolver<T>(o: { oauth: OAuthServer; tenant: (account: string) => T; accountExists: (id: string) => boolean; devAccountHeader?: boolean }) {
  const meta = `${o.oauth.issuer}/.well-known/oauth-protected-resource/mcp`;
  const scope = o.oauth.scopes.join(" ");
  return (req: Request): T => {
    const auth = req.headers.get("authorization") ?? "";
    if (auth.startsWith("Bearer ")) {
      const t = o.oauth.verifyAccess(auth.slice(7).trim());
      if (!t || !o.accountExists(t.account))
        throw new UnauthorizedError("erişim jetonu geçersiz ya da süresi dolmuş", `Bearer error="invalid_token", resource_metadata="${meta}", scope="${scope}"`);
      return o.tenant(t.account);
    }
    if (o.devAccountHeader) {
      const id = req.headers.get("x-allotr-account");
      if (id && o.accountExists(id)) return o.tenant(id);
    }
    throw new UnauthorizedError("kimlik doğrulaması gerekli", `Bearer resource_metadata="${meta}", scope="${scope}"`);
  };
}
