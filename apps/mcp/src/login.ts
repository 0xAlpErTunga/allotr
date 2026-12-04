// Sign-in: a one-time code to the email, a browser session and the email sender (Resend, or the console in development).
//
// Email code (docs/design/hosted-mcp.md, decision 2a):
//   - 6 digits, valid 10 min, at most 5 wrong attempts (then a new code must be requested); stored hashed (salted with the email).
//   - Send limit: 5 codes per email per hour, at least 30 s between two codes. (The per-IP limit is in the HTTP layer.)
//   - Deleted once verified; the account is opened if missing (accounts.signInWithEmail).
// Browser session: random 32 bytes, plain in the cookie, hashed in the database; 7 days; a separate CSRF token per session.
// The session is ONLY for the sign-in/consent page and the panel; every step that moves money also requires a wallet signature.

import { randomInt, timingSafeEqual } from "node:crypto";
import type { AuthStore, EmailCodeRecord } from "./oauth-store.ts";
import { randomToken, sha256 } from "./oauth.ts";
import { ApiError } from "@allotrxyz/shared";

export class LoginError extends ApiError {}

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
      throw new LoginError("email_send_failed", { status: r.status }, 502);
    }
  }
}

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,253}\.[^\s@]{2,}$/;
export const normalizeEmail = (e: string) => e.trim().toLowerCase();

export class EmailLogin {
  readonly #store: AuthStore;
  readonly #mailer: Mailer;
  readonly #now: () => number;
  readonly #o: { ttl: number; maxAttempts: number; perHour: number; minGap: number; maxFails: number };

  constructor(o: { store: AuthStore; mailer: Mailer; now?: () => number; ttlSeconds?: number; maxAttempts?: number; sendsPerHour?: number; minGapSeconds?: number; maxFailsPerDay?: number }) {
    this.#store = o.store;
    this.#mailer = o.mailer;
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    // maxFailsPerDay: wrong codes per address in 24 h across codes. Per code 5 attempts × 5 codes an hour would otherwise allow
    // ~600 guesses a day at a 6-digit code; 15 a day keeps a sustained guess at ~0.0015 % a day.
    this.#o = { ttl: o.ttlSeconds ?? 600, maxAttempts: o.maxAttempts ?? 5, perHour: o.sendsPerHour ?? 5, minGap: o.minGapSeconds ?? 30, maxFails: o.maxFailsPerDay ?? 15 };
  }

  #hash(email: string, code: string) {
    return sha256(`${email}:${code}`);
  }

  /** Generates and sends the code. */
  async start(rawEmail: string): Promise<void> {
    const email = normalizeEmail(rawEmail);
    if (!EMAIL_RE.test(email) || email.length > 254) throw new LoginError("email_invalid");
    const now = this.#now();
    const prev = this.#store.emailCode(email);
    if (prev && this.#locked(prev, now)) throw new LoginError("email_locked", {}, 429); // no new codes (nor emails) while locked
    let windowStart = now, count = 0;
    if (prev && now - prev.sentWindowStart < 3600) {
      windowStart = prev.sentWindowStart;
      count = prev.sentCount;
      if (count >= this.#o.perHour) throw new LoginError("email_too_many", {}, 429);
      if (now - (prev.expiresAt - this.#o.ttl) < this.#o.minGap) throw new LoginError("email_wait", {}, 429);
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    this.#store.saveEmailCode({
      email, codeHash: this.#hash(email, code), expiresAt: now + this.#o.ttl, attempts: 0, sentWindowStart: windowStart, sentCount: count + 1,
      failWindowStart: prev?.failWindowStart ?? 0, failCount: prev?.failCount ?? 0,
    });
    await this.#mailer.send({
      to: email,
      subject: `Your Allotr sign-in code: ${code}`,
      text: `Your Allotr sign-in code: ${code}\n\nThe code is valid for ${Math.round(this.#o.ttl / 60)} minutes. If you didn't request this, ignore this email; nobody can access your account without the code.`,
    });
  }

  #locked(r: EmailCodeRecord, now: number): boolean {
    return !!r.failWindowStart && now - r.failWindowStart < 86400 && (r.failCount ?? 0) >= this.#o.maxFails;
  }

  /** Verifies the code; returns the normalized email if correct. */
  verify(rawEmail: string, code: string): string {
    const email = normalizeEmail(rawEmail);
    const r = this.#store.emailCode(email);
    const now = this.#now();
    if (r && this.#locked(r, now)) throw new LoginError("email_locked", {}, 429);
    if (!r || r.expiresAt < now || r.codeHash === "") throw new LoginError("code_invalid");
    if (r.attempts >= this.#o.maxAttempts) throw new LoginError("code_locked", {}, 429);
    this.#store.saveEmailCode({ ...r, attempts: r.attempts + 1 });
    const given = this.#hash(email, String(code).trim());
    const ok = /^\d{6}$/.test(String(code).trim()) && timingSafeEqual(Buffer.from(given, "hex"), Buffer.from(r.codeHash, "hex"));
    if (!ok) {
      // Counted per address over 24 h as well, so new codes don't reset the guessing budget
      const fresh = !r.failWindowStart || now - r.failWindowStart >= 86400;
      const fails = (fresh ? 0 : r.failCount ?? 0) + 1;
      this.#store.saveEmailCode({ ...r, attempts: r.attempts + 1, failWindowStart: fresh ? now : r.failWindowStart!, failCount: fails });
      if (fails >= this.#o.maxFails) throw new LoginError("email_locked", {}, 429);
      throw new LoginError(r.attempts + 1 >= this.#o.maxAttempts ? "code_wrong_last" : "code_wrong");
    }
    // The code is used: the hash is cleared (the send counter window is kept so the limit isn't bypassed).
    this.#store.saveEmailCode({ ...r, codeHash: "", attempts: this.#o.maxAttempts, failCount: 0 }); // a correct code clears the wrong-code count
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
