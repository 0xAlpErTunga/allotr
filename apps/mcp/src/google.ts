// "Sign in with Google" (OpenID Connect). We're Google's client: authorization code + PKCE + state + nonce.
//
// Flow: /login/google → Google's consent page → /login/google/callback?code&state → the code is exchanged at Google's token endpoint
// for an identity token (id_token) → the token is verified with Google's public keys (JWKS):
//   RS256 signature, iss = accounts.google.com, aud = our client_id, not expired, nonce is ours.
// Account matching (not in accounts.ts or here; in the HTTP layer): first Google `sub`, then ONLY if email_verified=true
// the email. Linking to an existing account with an unverified email would be an account takeover hole.
// JWT verification with Node's built-in crypto module (JWK → KeyObject); no extra dependency.

import { createHash, createPublicKey, verify as cryptoVerify, type JsonWebKeyInput } from "node:crypto";

type JsonWebKey = JsonWebKeyInput["key"];
import { randomToken, sameSecret } from "./oauth.ts";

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

  /** New flow: the user is redirected to this URL; `flow` is stored on the server (needed in the callback). */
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

  /** Callback: exchanges the code for an identity token and verifies it. */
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
    if (!r.ok || !body.id_token) throw new GoogleError(`Google didn't accept the code${body.error ? ` (${body.error})` : ""}`);
    return this.verifyIdToken(body.id_token, flow.nonce);
  }

  async verifyIdToken(jwt: string, nonce: string): Promise<GoogleIdentity> {
    const parts = jwt.split(".");
    if (parts.length !== 3) throw new GoogleError("malformed identity token");
    const [h, p, s] = parts;
    const header = JSON.parse(Buffer.from(h, "base64url").toString("utf8")) as { alg?: string; kid?: string };
    if (header.alg !== "RS256") throw new GoogleError("unexpected signature algorithm");
    const jwk = await this.#key(header.kid);
    const ok = cryptoVerify("RSA-SHA256", Buffer.from(`${h}.${p}`), createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(s, "base64url"));
    if (!ok) throw new GoogleError("invalid identity token signature");
    const c = JSON.parse(Buffer.from(p, "base64url").toString("utf8")) as {
      iss?: string; aud?: string | string[]; exp?: number; iat?: number; nonce?: string; sub?: string; email?: string; email_verified?: boolean | string;
    };
    const now = this.#now();
    if (!c.iss || !ISSUERS.has(c.iss)) throw new GoogleError("the identity token wasn't issued by Google");
    if (Array.isArray(c.aud) ? !c.aud.includes(this.#clientId) : c.aud !== this.#clientId) throw new GoogleError("the identity token isn't for this app");
    if (typeof c.exp !== "number" || c.exp < now - 60) throw new GoogleError("the identity token has expired");
    if (!c.nonce || !sameSecret(String(c.nonce), nonce)) throw new GoogleError("nonce mismatch");
    if (!c.sub) throw new GoogleError("no user id in the identity token");
    return { sub: c.sub, ...(c.email ? { email: c.email.toLowerCase() } : {}), emailVerified: c.email_verified === true || c.email_verified === "true" };
  }

  async #key(kid: string | undefined): Promise<JsonWebKey> {
    const find = () => this.#jwks?.keys.find((k) => k.kid === kid);
    if (!this.#jwks || this.#jwks.until < this.#now() || !find()) {
      const r = await this.#fetch(JWKS_URL, { signal: AbortSignal.timeout(10_000) });
      if (!r.ok) throw new GoogleError("couldn't fetch Google's keys");
      const maxAge = Number(/max-age=(\d+)/.exec(r.headers.get("cache-control") ?? "")?.[1] ?? 3600);
      this.#jwks = { keys: ((await r.json()) as { keys: (JsonWebKey & { kid?: string })[] }).keys, until: this.#now() + Math.min(maxAge, 86400) };
    }
    const k = find();
    if (!k) throw new GoogleError("couldn't find the identity token's key");
    return k;
  }
}
