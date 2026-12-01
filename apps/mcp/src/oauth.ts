// OAuth 2.1 yetkilendirme sunucusu çekirdeği (HTTP'den bağımsız; Hono yolları oauth-http.ts'de).
//
// MCP yetkilendirme spesifikasyonu (2025-11-25) ve Claude bağlayıcıları için gerekenler:
//   - Yetki kodu akışı + PKCE S256 zorunlu (plain yok); `state` istemciye aynen döner; cevapta `iss` (RFC 9207).
//   - İstemci kaydı: DCR (POST /register, RFC 7591) ve CIMD (client_id = https belge adresi).
//   - Dönüş adresi kayıtlı değerle birebir; SADECE loopback (127.0.0.1 / localhost / [::1], http) için port yok
//     sayılır (RFC 8252 §7.3: Claude Code her seferinde başka port kullanır).
//   - `resource` (RFC 8707): jeton sadece bu MCP adresi için verilir; MCP uç noktası kitleyi doğrular.
//   - Erişim jetonu opak, 1 saat; yenileme jetonu 30 gün ve her kullanımda yenisi verilir. Kullanılmış bir yenileme
//     jetonu tekrar gelirse (çalınma belirtisi) o yetkiden doğan TÜM jetonlar iptal edilir.
//   - Kod, jeton ve sırlar sadece hash olarak saklanır (oauth-store.ts).
// Kullanıcı girişi ve cüzdan imzalı onay bu sınıfın dışında: HTTP katmanı isteği hesapla eşleyip `approve` çağırır.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { AuthStore, OAuthClient } from "./oauth-store.ts";
import { isCimdClientId, type CimdFetcher } from "./cimd.ts";

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const randomToken = (bytes = 32) => randomBytes(bytes).toString("base64url");

export class OAuthError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, description: string, status = 400) {
    super(description);
    this.name = "OAuthError";
    this.code = code;
    this.status = status;
  }
  body() {
    return { error: this.code, error_description: this.message };
  }
}

/** /authorize hatası: dönüş adresi doğrulanmışsa istemciye yönlendirilir, değilse kullanıcıya hata sayfası gösterilir. */
export class AuthorizeError extends Error {
  readonly redirect?: string;
  constructor(message: string, redirect?: string) {
    super(message);
    this.name = "AuthorizeError";
    if (redirect) this.redirect = redirect;
  }
}

export type AuthRequest = {
  id: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  resource: string;
  state?: string;
  createdAt: number;
};

type CodeData = { account: string; clientId: string; redirectUri: string; codeChallenge: string; scope: string; resource: string };

export type TokenResponse = { access_token: string; token_type: "Bearer"; expires_in: number; refresh_token: string; scope: string };

export type OAuthOptions = {
  store: AuthStore;
  issuer: string; // ör. https://mcp.allotr.xyz (sonda / yok)
  resource: string; // ör. https://mcp.allotr.xyz/mcp
  scopes?: string[]; // varsayılan ["mcp", "offline_access"]
  // offline_access (OIDC): "yenileme jetonu da ver" demek. Biz yenileme jetonunu her zaman veriyoruz; yine de ChatGPT
  // keşif belgesinde görmek istiyor, bazı istemciler de isteğe ekliyor → listede yoksa invalid_scope ile reddederdik.
  fetchClientMetadata?: CimdFetcher; // verilmezse CIMD kapalı
  now?: () => number;
  accessTtl?: number;
  refreshTtl?: number;
  codeTtl?: number;
  requestTtl?: number;
  cimdCacheSeconds?: number;
};

const VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;

export type ConnectedClient = { clientId: string; name: string; lastUsed: number; firstUsed: number; source: string; group: string };

export function isLoopback(u: URL): boolean {
  return u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]");
}

/** Kayıtta kabul edilecek dönüş adresi: https ya da http loopback; parça (#) yok. */
export function validRedirectUri(uri: string): boolean {
  try {
    const u = new URL(uri);
    return !u.hash && !u.username && !u.password && (u.protocol === "https:" || isLoopback(u));
  } catch {
    return false;
  }
}

/** Gelen dönüş adresi kayıtlı olanla eşleşiyor mu (loopback'te port hariç birebir). */
export function redirectMatches(registered: string, given: string): boolean {
  if (registered === given) return true;
  try {
    const r = new URL(registered), g = new URL(given);
    if (!isLoopback(r) || !isLoopback(g)) return false;
    return r.hostname === g.hostname && r.pathname === g.pathname && r.search === g.search && !g.hash;
  } catch {
    return false;
  }
}

const safeEqualHex = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));

export class OAuthServer {
  readonly #o: Required<Omit<OAuthOptions, "fetchClientMetadata">> & { fetchClientMetadata?: CimdFetcher };

  constructor(o: OAuthOptions) {
    this.#o = {
      scopes: ["mcp", "offline_access"], now: () => Math.floor(Date.now() / 1000), accessTtl: 3600, refreshTtl: 30 * 86400, codeTtl: 60, requestTtl: 600,
      cimdCacheSeconds: 3600, ...o,
    };
  }

  get issuer() {
    return this.#o.issuer;
  }
  get resource() {
    return this.#o.resource;
  }
  get scopes() {
    return this.#o.scopes;
  }

  /** RFC 8414 yetkilendirme sunucusu meta verisi. */
  metadata() {
    const i = this.#o.issuer;
    return {
      issuer: i,
      authorization_endpoint: `${i}/authorize`,
      token_endpoint: `${i}/token`,
      registration_endpoint: `${i}/register`,
      revocation_endpoint: `${i}/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
      revocation_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
      scopes_supported: this.#o.scopes,
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: !!this.#o.fetchClientMetadata,
    };
  }

  /** RFC 9728 korunan kaynak meta verisi. */
  resourceMetadata() {
    return {
      resource: this.#o.resource,
      authorization_servers: [this.#o.issuer],
      scopes_supported: this.#o.scopes,
      bearer_methods_supported: ["header"],
      resource_name: "Allotr",
    };
  }

  // ── İstemci kaydı ────────────────────────────────────────────────────

  /** DCR (RFC 7591). Gizli istemci isterse sır bir kez döner, hash'i saklanır. */
  register(body: unknown) {
    const b = (body ?? {}) as Record<string, unknown>;
    const uris = b.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every((x) => typeof x === "string" && validRedirectUri(x)))
      throw new OAuthError("invalid_redirect_uri", "redirect_uris: https ya da http loopback adresleri olmalı (en fazla 10)");
    const method = (b.token_endpoint_auth_method ?? "none") as string;
    if (!["none", "client_secret_basic", "client_secret_post"].includes(method))
      throw new OAuthError("invalid_client_metadata", "token_endpoint_auth_method desteklenmiyor");
    const grants = (b.grant_types ?? ["authorization_code", "refresh_token"]) as unknown;
    if (!Array.isArray(grants) || grants.some((g) => g !== "authorization_code" && g !== "refresh_token"))
      throw new OAuthError("invalid_client_metadata", "grant_types sadece authorization_code ve refresh_token olabilir");
    const name = typeof b.client_name === "string" && b.client_name.trim() ? b.client_name.trim().slice(0, 100) : "Adsız uygulama";
    const now = this.#o.now();
    const id = `dcr_${randomToken(16)}`;
    const secret = method === "none" ? undefined : randomToken();
    const client: OAuthClient = {
      id, kind: "dcr", name, redirectUris: uris as string[], authMethod: method as OAuthClient["authMethod"], createdAt: now, refreshedAt: now,
      ...(secret ? { secretHash: sha256(secret) } : {}),
    };
    this.#o.store.saveClient(client);
    return {
      client_id: id,
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: now,
      client_name: name,
      redirect_uris: client.redirectUris,
      token_endpoint_auth_method: method,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    };
  }

  /** İstemciyi bulur: DCR kaydı ya da CIMD belgesi (önbellekli). */
  async client(clientId: string): Promise<OAuthClient | undefined> {
    const now = this.#o.now();
    const cached = this.#o.store.client(clientId);
    if (cached?.kind === "dcr") return cached;
    if (!isCimdClientId(clientId) || !this.#o.fetchClientMetadata) return undefined;
    if (cached && now - cached.refreshedAt < this.#o.cimdCacheSeconds) return cached;
    try {
      const m = await this.#o.fetchClientMetadata(clientId);
      const c: OAuthClient = { id: clientId, kind: "cimd", name: m.name, redirectUris: m.redirectUris, authMethod: "none", createdAt: cached?.createdAt ?? now, refreshedAt: now };
      this.#o.store.saveClient(c);
      return c;
    } catch (e) {
      if (cached && now - cached.refreshedAt < 86400) return cached; // belge geçici olarak erişilemiyor: bir güne kadar önbellek
      throw new AuthorizeError(`istemci doğrulanamadı: ${(e as Error).message}`);
    }
  }

  // ── Yetki isteği ─────────────────────────────────────────────────────

  /** /authorize parametrelerini doğrular, bekleyen isteği kaydeder. */
  async startAuthorization(q: URLSearchParams): Promise<AuthRequest> {
    const clientId = q.get("client_id") ?? "";
    const redirectUri = q.get("redirect_uri") ?? "";
    const client = clientId ? await this.client(clientId) : undefined;
    if (!client) throw new AuthorizeError("bilinmeyen istemci (client_id)");
    // Dönüş adresi doğrulanmadan istemciye yönlendirme YAPILMAZ (açık yönlendirme açığı).
    const match = redirectUri ? client.redirectUris.find((r) => redirectMatches(r, redirectUri)) : client.redirectUris.length === 1 ? client.redirectUris[0] : undefined;
    if (!match) throw new AuthorizeError("redirect_uri bu istemci için kayıtlı değil");
    const target = redirectUri || match;
    const state = q.get("state") ?? undefined;
    const fail = (code: string, desc: string) => new AuthorizeError(desc, this.errorRedirect(target, code, desc, state));

    if (q.get("response_type") !== "code") throw fail("unsupported_response_type", "sadece response_type=code");
    const challenge = q.get("code_challenge") ?? "";
    if (q.get("code_challenge_method") !== "S256" || !CHALLENGE_RE.test(challenge)) throw fail("invalid_request", "PKCE zorunlu: code_challenge + code_challenge_method=S256");
    const scope = this.#scope(q.get("scope"));
    if (!scope) throw fail("invalid_scope", `desteklenen kapsamlar: ${this.#o.scopes.join(" ")}`);
    const resource = q.get("resource");
    if (resource && !this.#sameResource(resource)) throw fail("invalid_target", "resource bu MCP sunucusu değil");

    const now = this.#o.now();
    const req: AuthRequest = {
      id: randomToken(), clientId: client.id, clientName: client.name, redirectUri: target, codeChallenge: challenge, scope,
      resource: this.#o.resource, createdAt: now, ...(state !== undefined ? { state } : {}),
    };
    this.#o.store.putRequest(req.id, req, now + this.#o.requestTtl);
    return req;
  }

  request(id: string): AuthRequest | undefined {
    return this.#o.store.getRequest<AuthRequest>(id, this.#o.now());
  }

  /** Kullanıcı (giriş yapmış ve cüzdanla onaylamış) izin verdi: kod üretilir, istemciye dönüş adresi döner. */
  approve(requestId: string, account: string): string {
    const req = this.request(requestId);
    if (!req) throw new AuthorizeError("yetki isteğinin süresi doldu; uygulamadan yeniden bağlanın");
    this.#o.store.deleteRequest(requestId);
    const code = randomToken();
    const data: CodeData = { account, clientId: req.clientId, redirectUri: req.redirectUri, codeChallenge: req.codeChallenge, scope: req.scope, resource: req.resource };
    this.#o.store.putCode(sha256(code), data, this.#o.now() + this.#o.codeTtl);
    const u = new URL(req.redirectUri);
    u.searchParams.set("code", code);
    if (req.state !== undefined) u.searchParams.set("state", req.state);
    u.searchParams.set("iss", this.#o.issuer);
    return u.toString();
  }

  /** Kullanıcı reddetti. */
  deny(requestId: string): string {
    const req = this.request(requestId);
    if (!req) throw new AuthorizeError("yetki isteğinin süresi doldu");
    this.#o.store.deleteRequest(requestId);
    return this.errorRedirect(req.redirectUri, "access_denied", "kullanıcı reddetti", req.state);
  }

  errorRedirect(redirectUri: string, code: string, description: string, state?: string): string {
    const u = new URL(redirectUri);
    u.searchParams.set("error", code);
    u.searchParams.set("error_description", description);
    if (state !== undefined) u.searchParams.set("state", state);
    u.searchParams.set("iss", this.#o.issuer);
    return u.toString();
  }

  // ── Jeton ucu ────────────────────────────────────────────────────────

  async token(form: URLSearchParams, authorization?: string | null): Promise<TokenResponse> {
    const client = await this.#authenticate(form, authorization);
    const grant = form.get("grant_type");
    const resource = form.get("resource");
    if (resource && !this.#sameResource(resource)) throw new OAuthError("invalid_target", "resource bu MCP sunucusu değil");
    const now = this.#o.now();

    if (grant === "authorization_code") {
      const code = form.get("code") ?? "";
      const data = code ? this.#o.store.takeCode<CodeData>(sha256(code), now) : undefined;
      if (!data) throw new OAuthError("invalid_grant", "kod geçersiz, kullanılmış ya da süresi dolmuş");
      if (data.clientId !== client.id) throw new OAuthError("invalid_grant", "kod bu istemciye verilmedi");
      if ((form.get("redirect_uri") ?? "") !== data.redirectUri) throw new OAuthError("invalid_grant", "redirect_uri yetki isteğindekiyle aynı olmalı");
      const verifier = form.get("code_verifier") ?? "";
      if (!VERIFIER_RE.test(verifier) || createHash("sha256").update(verifier).digest("base64url") !== data.codeChallenge)
        throw new OAuthError("invalid_grant", "PKCE doğrulaması başarısız");
      this.#o.store.touchClient(client.id, now);
      return this.#issue(data.account, client.id, data.scope, data.resource, randomToken(16));
    }

    if (grant === "refresh_token") {
      const raw = form.get("refresh_token") ?? "";
      const hash = sha256(raw);
      const t = raw ? this.#o.store.token(hash) : undefined;
      if (!t || t.kind !== "refresh" || t.clientId !== client.id) throw new OAuthError("invalid_grant", "yenileme jetonu geçersiz");
      if (t.revoked || t.expiresAt < now) throw new OAuthError("invalid_grant", "yenileme jetonu iptal edilmiş ya da süresi dolmuş");
      if (!this.#o.store.markUsed(hash, now)) {
        // Döndürülmüş (eski) jeton yeniden geldi: jeton çalınmış olabilir → bu yetkinin tüm jetonları iptal.
        this.#o.store.revokeFamily(t.family);
        throw new OAuthError("invalid_grant", "yenileme jetonu zaten kullanılmış; güvenlik için bağlantı iptal edildi");
      }
      const scope = form.get("scope") ? this.#narrow(t.scope, form.get("scope")!) : t.scope;
      this.#o.store.touchClient(client.id, now);
      return this.#issue(t.account, client.id, scope, t.resource, t.family);
    }

    throw new OAuthError("unsupported_grant_type", "grant_type authorization_code ya da refresh_token olmalı");
  }

  /** RFC 7009: jeton iptali. Bilinmeyen jeton için de başarı döner (bilgi sızdırmamak için). */
  async revoke(form: URLSearchParams, authorization?: string | null): Promise<void> {
    const client = await this.#authenticate(form, authorization);
    const raw = form.get("token") ?? "";
    const t = raw ? this.#o.store.token(sha256(raw)) : undefined;
    if (!t || t.clientId !== client.id) return;
    if (t.kind === "refresh") this.#o.store.revokeFamily(t.family);
    else this.#o.store.revokeToken(t.hash);
  }

  /** MCP uç noktası için: erişim jetonu geçerli mi, kitlesi bu sunucu mu? */
  verifyAccess(raw: string): { account: string; clientId: string; scope: string } | undefined {
    const t = raw ? this.#o.store.token(sha256(raw)) : undefined;
    if (!t || t.kind !== "access" || t.revoked || t.expiresAt < this.#o.now() || !this.#sameResource(t.resource)) return undefined;
    return { account: t.account, clientId: t.clientId, scope: t.scope };
  }

  /**
   * Kullanıcının bağlı uygulamaları (panel). AI araçları yeniden bağlanınca ya da yeniden giriş yapınca DCR ile kendini
   * YENİ istemci olarak kaydeder; eski kaydın jetonu süresi dolana kadar geçerli kalır. Bu yüzden aynı araç birkaç kez
   * görünür. `group` = ad + dönüş adresleri (loopback'te port hariç): aynı grubun kayıtları büyük olasılıkla aynı araçtır
   * ve panel onları tek satırda gösterir. `source`: dönüş adresi loopback ise yerel uygulama, değilse adresin sunucusu.
   */
  connectedClients(account: string): ConnectedClient[] {
    return this.#o.store.clientsOf(account, this.#o.now()).map((c) => {
      const client = this.#o.store.client(c.clientId);
      const uris = (client?.redirectUris ?? []).map((u) => {
        try {
          return new URL(u);
        } catch {
          return undefined;
        }
      }).filter((u): u is URL => !!u);
      const local = uris.length > 0 && uris.every(isLoopback);
      const source = local ? "local" : (uris[0]?.host ?? "");
      const norm = uris.map((u) => (isLoopback(u) ? `${u.protocol}//loopback${u.pathname}` : u.href)).sort().join(" ");
      const name = client?.name ?? c.clientId;
      return { ...c, name, source, group: `${name}\n${norm}` };
    });
  }
  disconnect(account: string, clientId: string) {
    this.#o.store.revokeClientTokens(account, clientId);
  }
  /** Her gruptan en son kullanılanı bırakıp diğer bağlantıları keser; kesilen sayısını döner. */
  pruneDuplicates(account: string): number {
    const seen = new Set<string>();
    let n = 0;
    for (const c of this.connectedClients(account)) { // en son kullanılan önce
      if (!seen.has(c.group)) seen.add(c.group);
      else (this.disconnect(account, c.clientId), n++);
    }
    return n;
  }

  // ── yardımcılar ──────────────────────────────────────────────────────

  #issue(account: string, clientId: string, scope: string, resource: string, family: string): TokenResponse {
    const now = this.#o.now();
    const access = randomToken(), refresh = randomToken();
    const base = { account, clientId, scope, resource, family, createdAt: now, revoked: false };
    this.#o.store.putToken({ ...base, hash: sha256(access), kind: "access", expiresAt: now + this.#o.accessTtl });
    this.#o.store.putToken({ ...base, hash: sha256(refresh), kind: "refresh", expiresAt: now + this.#o.refreshTtl });
    return { access_token: access, token_type: "Bearer", expires_in: this.#o.accessTtl, refresh_token: refresh, scope };
  }

  async #authenticate(form: URLSearchParams, authorization?: string | null): Promise<OAuthClient> {
    let id = form.get("client_id") ?? "";
    let secret: string | undefined = form.get("client_secret") ?? undefined;
    let viaBasic = false;
    if (authorization?.startsWith("Basic ")) {
      const dec = Buffer.from(authorization.slice(6), "base64").toString("utf8");
      const i = dec.indexOf(":");
      if (i < 0) throw new OAuthError("invalid_client", "Basic kimlik biçimi hatalı", 401);
      id = decodeURIComponent(dec.slice(0, i));
      secret = decodeURIComponent(dec.slice(i + 1));
      viaBasic = true;
    }
    const client = id ? await this.client(id).catch(() => undefined) : undefined;
    if (!client) throw new OAuthError("invalid_client", "istemci bilinmiyor", 401);
    if (client.authMethod === "none") {
      if (secret) throw new OAuthError("invalid_client", "herkese açık istemci sır göndermemeli", 401);
      return client;
    }
    if (!secret || !client.secretHash || !safeEqualHex(sha256(secret), client.secretHash)) throw new OAuthError("invalid_client", "istemci sırrı hatalı", 401);
    if ((client.authMethod === "client_secret_basic") !== viaBasic) throw new OAuthError("invalid_client", `bu istemci ${client.authMethod} kullanmalı`, 401);
    return client;
  }

  #scope(requested: string | null): string | undefined {
    if (!requested) return this.#o.scopes.join(" ");
    const parts = requested.split(" ").filter(Boolean);
    return parts.length && parts.every((s) => this.#o.scopes.includes(s)) ? [...new Set(parts)].join(" ") : undefined;
  }

  #narrow(granted: string, requested: string): string {
    const g = new Set(granted.split(" "));
    const parts = requested.split(" ").filter(Boolean);
    if (!parts.length || parts.some((s) => !g.has(s))) throw new OAuthError("invalid_scope", "yenilemede kapsam genişletilemez");
    return parts.join(" ");
  }

  #sameResource(r: string): boolean {
    const norm = (s: string) => s.replace(/\/+$/, "");
    return norm(r) === norm(this.#o.resource);
  }
}
