// OAuth 2.1 authorization server core (HTTP-independent; the Hono routes are in oauth-http.ts).
//
// What the MCP authorization spec (2025-11-25) and Claude connectors need:
//   - Authorization code flow + PKCE S256 required (no plain); `state` returned to the client as is; `iss` in the response (RFC 9207).
//   - Client registration: DCR (POST /register, RFC 7591) and CIMD (client_id = https document URL).
//   - The redirect URI exactly matches the registered value; ONLY for loopback (127.0.0.1 / localhost / [::1], http) the port is
//     ignored (RFC 8252 §7.3: Claude Code uses a different port every time).
//   - `resource` (RFC 8707): the token is issued only for this MCP URL; the MCP endpoint verifies the audience.
//   - Access token opaque, 1 hour; refresh token 30 days with a new one issued on every use. If a used refresh
//     token comes back (a sign of theft) ALL tokens born from that grant are revoked, except within a short grace window
//     after its first use (`refreshGrace`, 30 s): a client whose refresh response was lost, or two requests of the same
//     client racing, get a fresh pair instead of losing the connection.
//   - A connection ends 180 days after it was approved, however often it is refreshed: the user approves it again with a wallet.
//     Which wallet approved it is kept, so removing that wallet from the account ends it too.
//   - Codes, tokens and secrets are stored only as hashes (oauth-store.ts).
// User sign-in and the wallet-signed consent are outside this class: the HTTP layer matches the request to an account and calls `approve`.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { AuthStore, OAuthClient } from "./oauth-store.ts";
import { appName, isCimdClientId, type CimdFetcher } from "./cimd.ts";
import { capMap, MAX_LIMITER_KEYS } from "@allotrxyz/shared";

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
/** Constant-time string comparison (CSRF tokens, PKCE, nonces): compares fixed-length hashes, so length doesn't leak either. */
export const sameSecret = (a: string | undefined | null, b: string | undefined | null): boolean =>
  typeof a === "string" && typeof b === "string" && timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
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

/**
 * /authorize error: an error page is shown to the user. The client is redirected to only from the consent page (approve / deny):
 * registration is open, so redirecting on a bad request would send anyone following a link on this domain to any registered address.
 */
export class AuthorizeError extends Error {
  readonly expired: boolean; // the request timed out (a person starts again), rather than being invalid
  constructor(message: string, expired = false) {
    super(message);
    this.name = "AuthorizeError";
    this.expired = expired;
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

type CodeData = { account: string; approvedBy?: string; clientId: string; redirectUri: string; codeChallenge: string; scope: string; resource: string };

export type TokenResponse = { access_token: string; token_type: "Bearer"; expires_in: number; refresh_token: string; scope: string };

export type OAuthOptions = {
  store: AuthStore;
  issuer: string; // e.g. https://mcp.allotr.xyz (no trailing /)
  resource: string; // e.g. https://mcp.allotr.xyz/mcp
  scopes?: string[]; // default ["mcp", "offline_access"]
  // offline_access (OIDC): means "give a refresh token too". We always issue a refresh token; still, ChatGPT
  // wants to see it in the discovery document and some clients add it to the request → if it weren't listed we'd reject with invalid_scope.
  fetchClientMetadata?: CimdFetcher; // CIMD disabled if omitted
  now?: () => number;
  accessTtl?: number;
  refreshTtl?: number;
  /** Seconds after the approval at which a connection ends for good; refreshing doesn't extend it. */
  connectionMaxAge?: number;
  /** Seconds after a refresh token's first use during which reusing it issues a new pair instead of revoking the grant. */
  refreshGrace?: number;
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

// Callbacks with an app's own scheme, accepted only as these exact values. Cursor registers three callbacks in one request
// (this one, an https one and a loopback one) and its iOS app uses this one; refusing it refused the whole registration.
// Source: Cursor's team, forum.cursor.com/t/171867 and /t/178416 (2026-09 and 2026-11). PKCE is required for every client.
const APP_REDIRECTS = new Set(["cursor://anysphere.cursor-mcp/oauth/callback"]);

// Registration is open to anyone and every client is a row that is kept for weeks, so its size is bounded
const MAX_REDIRECT_LENGTH = 1_000, MAX_REDIRECTS_LENGTH = 4_000;
const MAX_STATE_LENGTH = 4_096;
const MAX_CLIENT_ID_LENGTH = 1_000;
const UNNAMED = "Unnamed app";

/** A redirect URI accepted at registration: https, http loopback or a known app callback; no fragment (#). */
export function validRedirectUri(uri: string): boolean {
  if (APP_REDIRECTS.has(uri)) return true;
  try {
    const u = new URL(uri);
    return !u.hash && !u.username && !u.password && (u.protocol === "https:" || isLoopback(u));
  } catch {
    return false;
  }
}

/** Does the incoming redirect URI match the registered one (exact, except the port on loopback)? */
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

const MAX_GRACE_REISSUES = 3; // new pairs for one already-rotated refresh token within the grace window

export class OAuthServer {
  readonly #o: Required<Omit<OAuthOptions, "fetchClientMetadata">> & { fetchClientMetadata?: CimdFetcher };
  readonly #graceUses = new Map<string, number>(); // refresh token hash → grace reissues

  constructor(o: OAuthOptions) {
    this.#o = {
      scopes: ["mcp", "offline_access"], now: () => Math.floor(Date.now() / 1000), accessTtl: 3600, refreshTtl: 30 * 86400, connectionMaxAge: 180 * 86400, refreshGrace: 30, codeTtl: 60, requestTtl: 600,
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

  /** RFC 8414 authorization server metadata. */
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

  /** RFC 9728 protected resource metadata. */
  resourceMetadata() {
    return {
      resource: this.#o.resource,
      authorization_servers: [this.#o.issuer],
      scopes_supported: this.#o.scopes,
      bearer_methods_supported: ["header"],
      resource_name: "Allotr",
    };
  }

  // ── Client registration ──────────────────────────────────────────────

  /** DCR (RFC 7591). If a confidential client asks, the secret is returned once and its hash stored. */
  register(body: unknown) {
    const b = (body ?? {}) as Record<string, unknown>;
    const uris = b.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every((x) => typeof x === "string" && validRedirectUri(x)))
      throw new OAuthError("invalid_redirect_uri", "redirect_uris: must be https or http loopback URLs, or a known app callback (at most 10)");
    if (uris.some((x: string) => x.length > MAX_REDIRECT_LENGTH) || uris.join("").length > MAX_REDIRECTS_LENGTH)
      throw new OAuthError("invalid_redirect_uri", `redirect_uris: at most ${MAX_REDIRECT_LENGTH} characters each and ${MAX_REDIRECTS_LENGTH} together`);
    const method = (b.token_endpoint_auth_method ?? "none") as string;
    if (!["none", "client_secret_basic", "client_secret_post"].includes(method))
      throw new OAuthError("invalid_client_metadata", "token_endpoint_auth_method not supported");
    const grants = (b.grant_types ?? ["authorization_code", "refresh_token"]) as unknown;
    if (!Array.isArray(grants) || grants.some((g) => g !== "authorization_code" && g !== "refresh_token"))
      throw new OAuthError("invalid_client_metadata", "grant_types can only be authorization_code and refresh_token");
    const name = appName(b.client_name) || UNNAMED;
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

  /** Finds the client: a DCR registration or a CIMD document (cached). */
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
      if (cached && now - cached.refreshedAt < 86400) return cached; // document temporarily unreachable: cached for up to a day
      throw new AuthorizeError(`couldn't verify the client: ${(e as Error).message}`);
    }
  }

  // ── Authorization request ────────────────────────────────────────────

  /** Validates the /authorize parameters and saves the pending request. */
  async startAuthorization(q: URLSearchParams): Promise<AuthRequest> {
    const clientId = q.get("client_id") ?? "";
    const redirectUri = q.get("redirect_uri") ?? "";
    const client = clientId && clientId.length <= MAX_CLIENT_ID_LENGTH ? await this.client(clientId) : undefined;
    if (!client) throw new AuthorizeError("unknown client (client_id)");
    const match = redirectUri ? client.redirectUris.find((r) => redirectMatches(r, redirectUri)) : client.redirectUris.length === 1 ? client.redirectUris[0] : undefined;
    if (!match) throw new AuthorizeError("redirect_uri isn't registered for this client");
    const target = redirectUri || match;
    const state = q.get("state") ?? undefined;
    const fail = (code: string, desc: string) => new AuthorizeError(`${desc} (${code})`);

    if (state !== undefined && state.length > MAX_STATE_LENGTH) throw fail("invalid_request", `state is longer than ${MAX_STATE_LENGTH} characters`);
    if (q.get("response_type") !== "code") throw fail("unsupported_response_type", "only response_type=code");
    const challenge = q.get("code_challenge") ?? "";
    if (q.get("code_challenge_method") !== "S256" || !CHALLENGE_RE.test(challenge)) throw fail("invalid_request", "PKCE is required: code_challenge + code_challenge_method=S256");
    const scope = this.#scope(q.get("scope"));
    if (!scope) throw fail("invalid_scope", `supported scopes: ${this.#o.scopes.join(" ")}`);
    const resource = q.get("resource");
    if (resource && !this.#sameResource(resource)) throw fail("invalid_target", "resource isn't this MCP server");

    const now = this.#o.now();
    const req: AuthRequest = {
      id: randomToken(), clientId: client.id, clientName: appName(client.name) || UNNAMED, redirectUri: target, codeChallenge: challenge, scope,
      resource: this.#o.resource, createdAt: now, ...(state !== undefined ? { state } : {}),
    };
    this.#o.store.putRequest(req.id, req, now + this.#o.requestTtl);
    return req;
  }

  request(id: string): AuthRequest | undefined {
    // The same table holds other short-lived rows under prefixed keys ("device:…", "google:…"); an authorization request id is
    // a random token without ":", so a prefixed key from the URL never reads (or reveals) one of those rows.
    if (id.includes(":")) return undefined;
    return this.#o.store.getRequest<AuthRequest>(id, this.#o.now());
  }

  /**
   * The user (signed in and approved with a wallet, `approvedBy`) granted access: a code is generated, the client's redirect URI
   * returned.
   */
  approve(requestId: string, account: string, approvedBy?: string): string {
    const req = this.request(requestId);
    if (!req) throw new AuthorizeError("the authorization request expired; reconnect from the app", true);
    this.#o.store.deleteRequest(requestId);
    const code = randomToken();
    const data: CodeData = { account, ...(approvedBy ? { approvedBy } : {}), clientId: req.clientId, redirectUri: req.redirectUri, codeChallenge: req.codeChallenge, scope: req.scope, resource: req.resource };
    this.#o.store.putCode(sha256(code), data, this.#o.now() + this.#o.codeTtl);
    const u = new URL(req.redirectUri);
    u.searchParams.set("code", code);
    if (req.state !== undefined) u.searchParams.set("state", req.state);
    u.searchParams.set("iss", this.#o.issuer);
    return u.toString();
  }

  /** The user denied. */
  deny(requestId: string): string {
    const req = this.request(requestId);
    if (!req) throw new AuthorizeError("the authorization request expired", true);
    this.#o.store.deleteRequest(requestId);
    return this.errorRedirect(req.redirectUri, "access_denied", "the user denied", req.state);
  }

  errorRedirect(redirectUri: string, code: string, description: string, state?: string): string {
    const u = new URL(redirectUri);
    u.searchParams.set("error", code);
    u.searchParams.set("error_description", description);
    if (state !== undefined) u.searchParams.set("state", state);
    u.searchParams.set("iss", this.#o.issuer);
    return u.toString();
  }

  // ── Token endpoint ────────────────────────────────────────────────────────

  async token(form: URLSearchParams, authorization?: string | null): Promise<TokenResponse> {
    const client = await this.#authenticate(form, authorization);
    const grant = form.get("grant_type");
    const resource = form.get("resource");
    if (resource && !this.#sameResource(resource)) throw new OAuthError("invalid_target", "resource isn't this MCP server");
    const now = this.#o.now();

    if (grant === "authorization_code") {
      const code = form.get("code") ?? "";
      const data = code ? this.#o.store.takeCode<CodeData>(sha256(code), now) : undefined;
      if (!data) throw new OAuthError("invalid_grant", "code invalid, used or expired");
      if (data.clientId !== client.id) throw new OAuthError("invalid_grant", "the code wasn't issued to this client");
      // OAuth 2.1 drops redirect_uri from the token request (PKCE binds the code to the client that started the flow), and a
      // client with one registered address may never have sent it; when it is sent it must be the one the code was issued for.
      const sentRedirect = form.get("redirect_uri");
      if (sentRedirect !== null && sentRedirect !== data.redirectUri) throw new OAuthError("invalid_grant", "redirect_uri must match the one in the authorization request");
      const verifier = form.get("code_verifier") ?? "";
      if (!VERIFIER_RE.test(verifier) || !sameSecret(createHash("sha256").update(verifier).digest("base64url"), data.codeChallenge))
        throw new OAuthError("invalid_grant", "PKCE verification failed");
      this.#o.store.touchClient(client.id, now);
      const family = randomToken(16);
      this.#o.store.saveConnection({ family, account: data.account, startedAt: now, ...(data.approvedBy ? { approvedBy: data.approvedBy } : {}) });
      return this.#issue(data.account, client.id, data.scope, data.resource, family, now);
    }

    if (grant === "refresh_token") {
      const raw = form.get("refresh_token") ?? "";
      const hash = sha256(raw);
      const t = raw ? this.#o.store.token(hash) : undefined;
      if (!t || t.kind !== "refresh" || t.clientId !== client.id) throw new OAuthError("invalid_grant", "invalid refresh token");
      if (t.revoked || t.expiresAt < now) throw new OAuthError("invalid_grant", "refresh token revoked or expired");
      // A connection made before this was recorded counts from its first refresh since then
      const startedAt = this.#o.store.connection(t.family)?.startedAt ?? (this.#o.store.saveConnection({ family: t.family, account: t.account, startedAt: now }), now);
      if (now >= startedAt + this.#o.connectionMaxAge) throw new OAuthError("invalid_grant", "the connection reached its longest lifetime; connect again");
      if (!this.#o.store.markUsed(hash, now)) {
        // Within the grace window a lost response is retried, a few times at most (not a stream of token pairs)
        const uses = (this.#graceUses.get(hash) ?? 0) + 1;
        if (t.usedAt !== undefined && now - t.usedAt <= this.#o.refreshGrace && uses <= MAX_GRACE_REISSUES) {
          this.#graceUses.set(hash, uses);
          capMap(this.#graceUses, MAX_LIMITER_KEYS);
          const scope = form.get("scope") ? this.#narrow(t.scope, form.get("scope")!) : t.scope;
          return this.#issue(t.account, client.id, scope, t.resource, t.family, startedAt);
        }
        // A rotated (old) token came back: it may have been stolen → revoke all tokens of this grant.
        this.#o.store.revokeFamily(t.family);
        throw new OAuthError("invalid_grant", "refresh token already used; the connection was revoked for safety");
      }
      const scope = form.get("scope") ? this.#narrow(t.scope, form.get("scope")!) : t.scope;
      this.#o.store.touchClient(client.id, now);
      return this.#issue(t.account, client.id, scope, t.resource, t.family, startedAt);
    }

    throw new OAuthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
  }

  /** RFC 7009: token revocation. Returns success for unknown tokens too (to avoid leaking information). */
  async revoke(form: URLSearchParams, authorization?: string | null): Promise<void> {
    const client = await this.#authenticate(form, authorization);
    const raw = form.get("token") ?? "";
    const t = raw ? this.#o.store.token(sha256(raw)) : undefined;
    if (!t || t.clientId !== client.id) return;
    if (t.kind === "refresh") this.#o.store.revokeFamily(t.family);
    else this.#o.store.revokeToken(t.hash);
  }

  /** For the MCP endpoint: is the access token valid and is its audience this server? */
  verifyAccess(raw: string): { account: string; clientId: string; scope: string } | undefined {
    const t = raw ? this.#o.store.token(sha256(raw)) : undefined;
    if (!t || t.kind !== "access" || t.revoked || t.expiresAt < this.#o.now() || !this.#sameResource(t.resource)) return undefined;
    return { account: t.account, clientId: t.clientId, scope: t.scope };
  }

  /**
   * The user's connected apps (panel). When AI tools reconnect or sign in again they register themselves as a NEW client
   * via DCR; the old registration's token stays valid until it expires. So the same tool shows up several times.
   * `group` = name + redirect URIs (port excluded on loopback): entries of the same group are most likely the same tool
   * and the panel shows them on one row. `source`: a local app if the redirect URI is loopback, otherwise the host of its https URI
   * (Cursor registers an app callback, an https one and a loopback one together).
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
      const source = local ? "local" : ((uris.find((u) => u.protocol === "https:") ?? uris[0])?.host ?? "");
      const norm = uris.map((u) => (isLoopback(u) ? `${u.protocol}//loopback${u.pathname}` : u.href)).sort().join(" ");
      const name = appName(client?.name) || c.clientId;
      return { ...c, name, source, group: `${name}\n${norm}` };
    });
  }
  disconnect(account: string, clientId: string) {
    this.#o.store.revokeClientTokens(account, clientId);
  }
  /**
   * A wallet was removed from the account: what it connected is disconnected. Connections whose approving wallet isn't known (made
   * before it was recorded) go too. The ones another linked wallet approved stay. Returns the number of connections ended.
   */
  disconnectWallet(account: string, wallet: string): number {
    return this.#o.store.revokeApprovedBy(account, wallet);
  }
  /** Keeps the most recently used of each group and disconnects the others; returns the number disconnected. */
  pruneDuplicates(account: string): number {
    const seen = new Set<string>();
    let n = 0;
    for (const c of this.connectedClients(account)) { // most recently used first
      if (!seen.has(c.group)) seen.add(c.group);
      else (this.disconnect(account, c.clientId), n++);
    }
    return n;
  }

  // ── helpers ──────────────────────────────────────────────────────────

  #issue(account: string, clientId: string, scope: string, resource: string, family: string, startedAt: number): TokenResponse {
    const now = this.#o.now();
    const left = startedAt + this.#o.connectionMaxAge - now;
    const accessTtl = Math.min(this.#o.accessTtl, left), refreshTtl = Math.min(this.#o.refreshTtl, left);
    const access = randomToken(), refresh = randomToken();
    const base = { account, clientId, scope, resource, family, createdAt: now, revoked: false };
    this.#o.store.putToken({ ...base, hash: sha256(access), kind: "access", expiresAt: now + accessTtl });
    this.#o.store.putToken({ ...base, hash: sha256(refresh), kind: "refresh", expiresAt: now + refreshTtl });
    return { access_token: access, token_type: "Bearer", expires_in: accessTtl, refresh_token: refresh, scope };
  }

  async #authenticate(form: URLSearchParams, authorization?: string | null): Promise<OAuthClient> {
    let id = form.get("client_id") ?? "";
    let secret: string | undefined = form.get("client_secret") ?? undefined;
    let viaBasic = false;
    if (authorization?.startsWith("Basic ")) {
      const dec = Buffer.from(authorization.slice(6), "base64").toString("utf8");
      const i = dec.indexOf(":");
      if (i < 0) throw new OAuthError("invalid_client", "malformed Basic credentials", 401);
      try {
        id = decodeURIComponent(dec.slice(0, i));
        secret = decodeURIComponent(dec.slice(i + 1));
      } catch {
        throw new OAuthError("invalid_client", "malformed Basic credentials", 401); // a stray "%"
      }
      viaBasic = true;
    }
    const client = id ? await this.client(id).catch(() => undefined) : undefined;
    if (!client) throw new OAuthError("invalid_client", "unknown client", 401);
    if (client.authMethod === "none") {
      if (secret) throw new OAuthError("invalid_client", "a public client must not send a secret", 401);
      return client;
    }
    if (!secret || !client.secretHash || !safeEqualHex(sha256(secret), client.secretHash)) throw new OAuthError("invalid_client", "wrong client secret", 401);
    if ((client.authMethod === "client_secret_basic") !== viaBasic) throw new OAuthError("invalid_client", `this client must use ${client.authMethod}`, 401);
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
    if (!parts.length || parts.some((s) => !g.has(s))) throw new OAuthError("invalid_scope", "scope can't be widened on refresh");
    return parts.join(" ");
  }

  #sameResource(r: string): boolean {
    // Ours is short: a far longer one can't be it and isn't looked at any further.
    if (r.length > 2048) return false;
    const norm = (s: string) => s.replace(/\/+$/, "");
    return norm(r) === norm(this.#o.resource);
  }
}
