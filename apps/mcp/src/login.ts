// Sign-in: a one-time code to the email, a browser session and the email sender (Resend, or the console in development).
//
// Email code:
//   - 6 digits, valid 10 min, at most 5 wrong attempts (then a new code must be requested); stored hashed (salted with the email).
//   - Send limit: 5 codes per email per hour, at least 30 s between two codes. (The per-IP limit is in the HTTP layer.)
//   - Deleted once verified; the account is opened if missing (accounts.signInWithEmail).
// Browser session: random 32 bytes, plain in the cookie, hashed in the database; a separate CSRF token per session. Sliding:
// 30 days from the last use (extended at most once a day), never more than 90 days after sign-in, so a stolen cookie can't
// be kept alive forever by using it.
// The session is ONLY for the sign-in/consent page and the panel; every step that moves money also requires a wallet signature.

import { randomInt, timingSafeEqual } from "node:crypto";
import type { AuthStore, EmailCodeRecord } from "./oauth-store.ts";
import { randomToken, sha256 } from "./oauth.ts";
import { ApiError } from "@allotrxyz/shared";
import type { PageLang } from "./auth-pages.ts";
import { confirmEmailCodeEmail, deleteAccountCodeEmail, signInCodeEmail } from "./emails.ts";

export class LoginError extends ApiError {}

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  /** HTML version (src/emails.ts); clients that can't show it fall back to `text`. */
  html?: string;
}

export interface Mailer {
  send(m: MailMessage): Promise<void>;
}

/** Development: writes the email to the console instead of sending it. */
export class ConsoleMailer implements Mailer {
  readonly #log: (line: string) => void;
  constructor(log: (line: string) => void = console.log) {
    this.#log = log;
  }
  async send(m: MailMessage) {
    this.#log(`[email → ${m.to}] ${m.subject}\n${m.text}`);
  }
}

/** Sending via Resend (https://resend.com). The API key is only in the environment (RESEND_API_KEY). */
export class ResendMailer implements Mailer {
  readonly #key: string;
  readonly #from: string;
  readonly #replyTo: string | undefined;
  readonly #fetch: typeof fetch;
  readonly #log: (line: string) => void;
  /** `replyTo`: where replies go (e.g. hello@), since `from` is a no-reply address. */
  constructor(o: { apiKey: string; from: string; replyTo?: string; fetch?: typeof fetch; log?: (line: string) => void }) {
    this.#key = o.apiKey;
    this.#from = o.from;
    this.#replyTo = o.replyTo || undefined;
    this.#fetch = o.fetch ?? fetch;
    this.#log = o.log ?? (() => {});
  }
  async send(m: MailMessage) {
    const r = await this.#fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${this.#key}`, "content-type": "application/json" },
      body: JSON.stringify({
        from: this.#from, to: [m.to], subject: m.subject, text: m.text,
        ...(m.html ? { html: m.html } : {}),
        ...(this.#replyTo ? { reply_to: this.#replyTo } : {}),
      }),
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

/** What an email code is for: signing in (or opening an account), or confirming an address for one signed-in account. */
export type CodePurpose = { kind: "sign-in" } | { kind: "confirm"; account: string } | { kind: "delete"; account: string };
const SIGN_IN: CodePurpose = { kind: "sign-in" };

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

  // The code is bound to what it was sent for: a sign-in code can't confirm an address on an account, and a confirmation code
  // (sent from a signed-in panel) can't sign in or open an account, nor confirm the address for another account.
  #hash(email: string, code: string, purpose: CodePurpose) {
    return sha256(`${purpose.kind}:${purpose.kind === "sign-in" ? "" : purpose.account}:${email}:${code}`);
  }

  /**
   * Generates and sends the code (the email in `lang`: the sign-in page's language). `purpose` "confirm": the code confirms an
   * address being added to an account (same limits and checks, another email text).
   */
  async start(rawEmail: string, lang: PageLang = "en", purpose: CodePurpose = SIGN_IN): Promise<void> {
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
      email, codeHash: this.#hash(email, code, purpose), expiresAt: now + this.#o.ttl, attempts: 0, sentWindowStart: windowStart, sentCount: count + 1,
      failWindowStart: prev?.failWindowStart ?? 0, failCount: prev?.failCount ?? 0,
    });
    const minutes = Math.round(this.#o.ttl / 60);
    const mail = purpose.kind === "confirm" ? confirmEmailCodeEmail(lang, code, minutes) : purpose.kind === "delete" ? deleteAccountCodeEmail(lang, code, minutes) : signInCodeEmail(lang, code, minutes);
    await this.#mailer.send({ to: email, ...mail });
  }

  #locked(r: EmailCodeRecord, now: number): boolean {
    return !!r.failWindowStart && now - r.failWindowStart < 86400 && (r.failCount ?? 0) >= this.#o.maxFails;
  }

  /** Verifies the code; returns the normalized email if correct. */
  verify(rawEmail: string, code: string, purpose: CodePurpose = SIGN_IN): string {
    const email = normalizeEmail(rawEmail);
    const r = this.#store.emailCode(email);
    const now = this.#now();
    if (r && this.#locked(r, now)) throw new LoginError("email_locked", {}, 429);
    if (!r || r.expiresAt < now || r.codeHash === "") throw new LoginError("code_invalid");
    if (r.attempts >= this.#o.maxAttempts) throw new LoginError("code_locked", {}, 429);
    this.#store.saveEmailCode({ ...r, attempts: r.attempts + 1 });
    const given = this.#hash(email, String(code).trim(), purpose);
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
  readonly #maxAge: number;
  constructor(o: { store: AuthStore; now?: () => number; ttlSeconds?: number; maxAgeSeconds?: number }) {
    this.#store = o.store;
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.#ttl = o.ttlSeconds ?? 30 * 86400;
    this.#maxAge = o.maxAgeSeconds ?? 90 * 86400;
  }
  get ttl() {
    return this.#ttl;
  }
  create(account: string): { token: string; csrf: string } {
    const token = randomToken(), csrf = randomToken(16);
    const now = this.#now();
    this.#store.putSession(sha256(token), account, csrf, now, now + Math.min(this.#ttl, this.#maxAge));
    return { token, csrf };
  }
  get(token: string | undefined): { account: string; csrf: string } | undefined {
    const s = token ? this.#store.session(sha256(token), this.#now()) : undefined;
    return s && { account: s.account, csrf: s.csrf };
  }
  /**
   * Extends a live session to `ttl` from now (capped at `maxAge` after sign-in) when it was last extended over a day ago.
   * Returns the cookie lifetime to set, or undefined when nothing changed (no session, or extended recently).
   */
  renew(token: string | undefined): number | undefined {
    if (!token) return undefined;
    const now = this.#now();
    const hash = sha256(token);
    const s = this.#store.session(hash, now);
    if (!s) return undefined;
    const target = Math.min(now + this.#ttl, s.createdAt + this.#maxAge);
    if (target - s.expiresAt < 86400) return undefined;
    this.#store.extendSession(hash, target);
    return target - now;
  }
  destroy(token: string | undefined) {
    if (token) this.#store.deleteSession(sha256(token));
  }
  /** Signs the account out of every browser (this one included). */
  destroyAll(account: string): number {
    return this.#store.deleteAccountSessions(account);
  }
  /**
   * The row key that marks a browser as known for an account (only a hash is stored). `forgetDevices` moves the account to a
   * new generation: every browser counts as new again (the first generation keeps the original key, so no one is re-notified).
   */
  deviceKey(account: string, device: string): string {
    const gen = this.#store.getRequest<{ n: number }>(`device-gen:${account}`, this.#now())?.n ?? 0;
    return `device:${sha256(gen ? `${account}:${gen}:${device}` : `${account}:${device}`)}`;
  }
  /** After "sign out everywhere" or an email change: a browser seen before (an attacker's included) is no longer "known". */
  forgetDevices(account: string): void {
    const key = `device-gen:${account}`;
    const n = (this.#store.getRequest<{ n: number }>(key, this.#now())?.n ?? 0) + 1;
    this.#store.deleteRequest(key);
    this.#store.putRequest(key, { n }, this.#now() + 400 * 86400);
  }
  /** Signs the account out of every other browser (the one holding `token` stays signed in). */
  destroyOthers(account: string, token: string): number {
    return this.#store.deleteOtherSessions(account, sha256(token));
  }
}
