// Sign-in: a one-time code to the email, a browser session and the email sender (Resend, or the console in development).
//
// Email code (docs/design/hosted-mcp.md, decision 2a):
//   - 6 digits, valid 10 min, at most 5 wrong attempts (then a new code must be requested); stored hashed (salted with the email).
//   - Send limit: 5 codes per email per hour, at least 30 s between two codes. (The per-IP limit is in the HTTP layer.)
//   - Deleted once verified; the account is opened if missing (accounts.signInWithEmail).
// Browser session: random 32 bytes, plain in the cookie, hashed in the database; 7 days; a separate CSRF token per session.
// The session is ONLY for the sign-in/consent page and the panel; every step that moves money also requires a wallet signature.

import { randomInt, timingSafeEqual } from "node:crypto";
import type { AuthStore } from "./oauth-store.ts";
import { randomToken, sha256 } from "./oauth.ts";

export class LoginError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "LoginError";
    this.status = status;
  }
}

export interface Mailer {
  send(m: { to: string; subject: string; text: string }): Promise<void>;
}

/** Development: writes the email to the console instead of sending it. */
export class ConsoleMailer implements Mailer {
  readonly #log: (line: string) => void;
  constructor(log: (line: string) => void = console.log) {
    this.#log = log;
  }
  async send(m: { to: string; subject: string; text: string }) {
    this.#log(`[e-posta → ${m.to}] ${m.subject}\n${m.text}`);
  }
}

/** Sending via Resend (https://resend.com). The API key is only in the environment (RESEND_API_KEY). */
export class ResendMailer implements Mailer {
  readonly #key: string;
  readonly #from: string;
  readonly #fetch: typeof fetch;
  readonly #log: (line: string) => void;
  constructor(o: { apiKey: string; from: string; fetch?: typeof fetch; log?: (line: string) => void }) {
    this.#key = o.apiKey;
    this.#from = o.from;
    this.#fetch = o.fetch ?? fetch;
    this.#log = o.log ?? (() => {});
  }
  async send(m: { to: string; subject: string; text: string }) {
    const r = await this.#fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${this.#key}`, "content-type": "application/json" },
      body: JSON.stringify({ from: this.#from, to: [m.to], subject: m.subject, text: m.text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) {
      // Resend's reason (e.g. "domain is not verified") goes only to the server log; the user gets a generic message.
      // The recipient address isn't logged; possible addresses in the reason text are masked too.
      const reason = await r.json().then((j: { message?: unknown; name?: unknown }) => `${j.name ?? ""}: ${j.message ?? ""}`).catch(() => "");
      this.#log(`Resend rejected (HTTP ${r.status}) ${reason.replace(/[^\s@]+@[^\s@]+/g, "<address>").slice(0, 300)}`);
      throw new LoginError(`couldn't send the email (HTTP ${r.status})`, 502);
    }
  }
}

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,253}\.[^\s@]{2,}$/;
export const normalizeEmail = (e: string) => e.trim().toLowerCase();

export class EmailLogin {
  readonly #store: AuthStore;
  readonly #mailer: Mailer;
  readonly #now: () => number;
  readonly #o: { ttl: number; maxAttempts: number; perHour: number; minGap: number };

  constructor(o: { store: AuthStore; mailer: Mailer; now?: () => number; ttlSeconds?: number; maxAttempts?: number; sendsPerHour?: number; minGapSeconds?: number }) {
    this.#store = o.store;
    this.#mailer = o.mailer;
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.#o = { ttl: o.ttlSeconds ?? 600, maxAttempts: o.maxAttempts ?? 5, perHour: o.sendsPerHour ?? 5, minGap: o.minGapSeconds ?? 30 };
  }

  #hash(email: string, code: string) {
    return sha256(`${email}:${code}`);
  }

  /** Generates and sends the code. */
  async start(rawEmail: string): Promise<void> {
    const email = normalizeEmail(rawEmail);
    if (!EMAIL_RE.test(email) || email.length > 254) throw new LoginError("enter a valid email address");
    const now = this.#now();
    const prev = this.#store.emailCode(email);
    let windowStart = now, count = 0;
    if (prev && now - prev.sentWindowStart < 3600) {
      windowStart = prev.sentWindowStart;
      count = prev.sentCount;
      if (count >= this.#o.perHour) throw new LoginError("too many codes requested; try again in an hour", 429);
      if (now - (prev.expiresAt - this.#o.ttl) < this.#o.minGap) throw new LoginError("wait a bit before requesting a new code", 429);
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    this.#store.saveEmailCode({ email, codeHash: this.#hash(email, code), expiresAt: now + this.#o.ttl, attempts: 0, sentWindowStart: windowStart, sentCount: count + 1 });
    await this.#mailer.send({
      to: email,
      subject: `Your Allotr sign-in code: ${code}`,
      text: `Your Allotr sign-in code: ${code}\n\nThe code is valid for ${Math.round(this.#o.ttl / 60)} minutes. If you didn't request this, ignore this email; nobody can access your account without the code.`,
    });
  }

  /** Verifies the code; returns the normalized email if correct. */
  verify(rawEmail: string, code: string): string {
    const email = normalizeEmail(rawEmail);
    const r = this.#store.emailCode(email);
    const now = this.#now();
    if (!r || r.expiresAt < now || r.codeHash === "") throw new LoginError("code invalid or expired; request a new one");
    if (r.attempts >= this.#o.maxAttempts) throw new LoginError("too many wrong attempts; request a new code", 429);
    this.#store.saveEmailCode({ ...r, attempts: r.attempts + 1 });
    const given = this.#hash(email, String(code).trim());
    const ok = /^\d{6}$/.test(String(code).trim()) && timingSafeEqual(Buffer.from(given, "hex"), Buffer.from(r.codeHash, "hex"));
    if (!ok) throw new LoginError(r.attempts + 1 >= this.#o.maxAttempts ? "wrong code; no attempts left, request a new code" : "wrong code");
    // The code is used: the hash is cleared (the send counter window is kept so the limit isn't bypassed).
    this.#store.saveEmailCode({ ...r, codeHash: "", attempts: this.#o.maxAttempts });
    return email;
  }
}

export class Sessions {
  readonly #store: AuthStore;
  readonly #now: () => number;
  readonly #ttl: number;
  constructor(o: { store: AuthStore; now?: () => number; ttlSeconds?: number }) {
    this.#store = o.store;
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.#ttl = o.ttlSeconds ?? 7 * 86400;
  }
  get ttl() {
    return this.#ttl;
  }
  create(account: string): { token: string; csrf: string } {
    const token = randomToken(), csrf = randomToken(16);
    const now = this.#now();
    this.#store.putSession(sha256(token), account, csrf, now, now + this.#ttl);
    return { token, csrf };
  }
  get(token: string | undefined): { account: string; csrf: string } | undefined {
    return token ? this.#store.session(sha256(token), this.#now()) : undefined;
  }
  destroy(token: string | undefined) {
    if (token) this.#store.deleteSession(sha256(token));
  }
}
