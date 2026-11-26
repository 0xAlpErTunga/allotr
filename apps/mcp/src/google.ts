// "Google ile giriş" (OpenID Connect). Biz Google'ın istemcisiyiz: yetki kodu + PKCE + state + nonce.
//
// Akış: /login/google → Google'ın onay sayfası → /login/google/callback?code&state → kod, Google'ın jeton ucunda
// kimlik jetonuyla (id_token) değiştirilir → jeton Google'ın açık anahtarlarıyla (JWKS) doğrulanır:
//   imza RS256, iss = accounts.google.com, aud = bizim client_id, süresi geçmemiş, nonce bizim ürettiğimiz.
// Hesap eşleme (accounts.ts değil burada değil; HTTP katmanında): önce Google `sub`, sonra SADECE email_verified=true
// ise e-posta. Doğrulanmamış e-postayla var olan hesaba bağlanmak hesap ele geçirme açığı olurdu.
// JWT doğrulama Node'un yerleşik crypto modülüyle (JWK → KeyObject); ek bağımlılık yok.

import { createHash, createPublicKey, verify as cryptoVerify, type JsonWebKeyInput } from "node:crypto";

type JsonWebKey = JsonWebKeyInput["key"];
import { randomToken } from "./oauth.ts";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);

export class GoogleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GoogleError";
  }
}

export type GoogleIdentity = { sub: string; email?: string; emailVerified: boolean };
export type GoogleFlow = { state: string; nonce: string; verifier: string };

export class GoogleLogin {
  readonly #clientId: string;
  readonly #secret: string;
  readonly #redirectUri: string;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  #jwks: { keys: (JsonWebKey & { kid?: string })[]; until: number } | undefined;

  constructor(o: { clientId: string; clientSecret: string; redirectUri: string; fetch?: typeof fetch; now?: () => number }) {
    this.#clientId = o.clientId;
    this.#secret = o.clientSecret;
    this.#redirectUri = o.redirectUri;
    this.#fetch = o.fetch ?? fetch;
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
  }

  /** Yeni akış: kullanıcı bu adrese yönlendirilir; `flow` sunucuda saklanır (callback'te gerekir). */
  begin(): { url: string; flow: GoogleFlow } {
    const flow = { state: randomToken(), nonce: randomToken(), verifier: randomToken(48) };
    const u = new URL(AUTH_URL);
    u.search = new URLSearchParams({
      client_id: this.#clientId, redirect_uri: this.#redirectUri, response_type: "code", scope: "openid email",
      state: flow.state, nonce: flow.nonce, code_challenge: createHash("sha256").update(flow.verifier).digest("base64url"),
      code_challenge_method: "S256", prompt: "select_account",
    }).toString();
    return { url: u.toString(), flow };
  }

  /** Callback: kodu kimlik jetonuyla değiştirir ve doğrular. */
  async finish(code: string, flow: GoogleFlow): Promise<GoogleIdentity> {
    const r = await this.#fetch(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code, client_id: this.#clientId, client_secret: this.#secret, redirect_uri: this.#redirectUri,
        grant_type: "authorization_code", code_verifier: flow.verifier,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await r.json().catch(() => ({}))) as { id_token?: string; error?: string };
    if (!r.ok || !body.id_token) throw new GoogleError(`Google kodu kabul etmedi${body.error ? ` (${body.error})` : ""}`);
    return this.verifyIdToken(body.id_token, flow.nonce);
  }

  async verifyIdToken(jwt: string, nonce: string): Promise<GoogleIdentity> {
    const parts = jwt.split(".");
    if (parts.length !== 3) throw new GoogleError("kimlik jetonu biçimi hatalı");
    const [h, p, s] = parts;
    const header = JSON.parse(Buffer.from(h, "base64url").toString("utf8")) as { alg?: string; kid?: string };
    if (header.alg !== "RS256") throw new GoogleError("beklenmeyen imza algoritması");
    const jwk = await this.#key(header.kid);
    const ok = cryptoVerify("RSA-SHA256", Buffer.from(`${h}.${p}`), createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(s, "base64url"));
    if (!ok) throw new GoogleError("kimlik jetonunun imzası geçersiz");
    const c = JSON.parse(Buffer.from(p, "base64url").toString("utf8")) as {
      iss?: string; aud?: string | string[]; exp?: number; iat?: number; nonce?: string; sub?: string; email?: string; email_verified?: boolean | string;
    };
    const now = this.#now();
    if (!c.iss || !ISSUERS.has(c.iss)) throw new GoogleError("kimlik jetonunu Google vermemiş");
    if (Array.isArray(c.aud) ? !c.aud.includes(this.#clientId) : c.aud !== this.#clientId) throw new GoogleError("kimlik jetonu bu uygulama için değil");
    if (typeof c.exp !== "number" || c.exp < now - 60) throw new GoogleError("kimlik jetonunun süresi dolmuş");
    if (!c.nonce || c.nonce !== nonce) throw new GoogleError("nonce uyuşmuyor");
    if (!c.sub) throw new GoogleError("kimlik jetonunda kullanıcı kimliği yok");
    return { sub: c.sub, ...(c.email ? { email: c.email.toLowerCase() } : {}), emailVerified: c.email_verified === true || c.email_verified === "true" };
  }

  async #key(kid: string | undefined): Promise<JsonWebKey> {
    const find = () => this.#jwks?.keys.find((k) => k.kid === kid);
    if (!this.#jwks || this.#jwks.until < this.#now() || !find()) {
      const r = await this.#fetch(JWKS_URL, { signal: AbortSignal.timeout(10_000) });
      if (!r.ok) throw new GoogleError("Google anahtarları alınamadı");
      const maxAge = Number(/max-age=(\d+)/.exec(r.headers.get("cache-control") ?? "")?.[1] ?? 3600);
      this.#jwks = { keys: ((await r.json()) as { keys: (JsonWebKey & { kid?: string })[] }).keys, until: this.#now() + Math.min(maxAge, 86400) };
    }
    const k = find();
    if (!k) throw new GoogleError("kimlik jetonunun anahtarı bulunamadı");
    return k;
  }
}
