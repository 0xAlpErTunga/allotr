// Sign-in: a one-time code to the email, a browser session and the email sender (Resend, or the console in development).
//
// Email code:
//   - 6 digits, valid 10 min, at most 5 wrong attempts (then a new code must be requested); stored hashed (salted with the email).
//   - Bound to the browser that asked for it (a cookie set by the HTTP layer): the code is typed where it was requested.
//   - Send limits per inbox: 5 codes an hour to one network, at least 30 s apart, and 10 an hour to all of them together. A browser
//     that signed in to the account before has an allowance of its own, so others asking for codes don't keep its owner out.
//   - Send limits over all inboxes: 30 an hour to one network and 300 an hour together (MCP_MAIL_CODES_PER_HOUR); known browsers
//     aren't counted there. (The per-IP limit on requests is in the HTTP layer.)
//   - Deleted once verified; the account is opened if missing (accounts.signInWithEmail).
// Browser session: random 32 bytes, plain in the cookie, hashed in the database; a separate CSRF token per session. Sliding:
// 30 days from the last use (extended at most once a day), never more than 90 days after sign-in, so a stolen cookie can't
// be kept alive forever by using it.
// The session is ONLY for the sign-in/consent page and the panel; every step that moves money also requires a wallet signature.

import { randomInt, timingSafeEqual } from "node:crypto";
import type { AuthStore } from "./oauth-store.ts";
import { randomToken, sha256 } from "./oauth.ts";
import { ApiError, MAX_LIMITER_KEYS, capMap, limitKey, wideLimitKey } from "@allotrxyz/shared";
import type { PageLang } from "./auth-pages.ts";
import { confirmEmailCodeEmail, deleteAccountCodeEmail, signInCodeEmail } from "./emails.ts";

export class LoginError extends ApiError {}

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  /** HTML version (src/emails.ts); clients that can't show it fall back to `text`. */
  html?: string;
  /** Instead of the usual sender: "Name <address>". */
  from?: string;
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
        from: m.from ?? this.#from, to: [m.to], subject: m.subject, text: m.text,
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

/** Who asks for a code: the network it comes from, and whether this browser signed in to the address's account before. */
export type CodeAsker = { ip?: string; known?: boolean };

// A plain address: no display name, no list of addresses and no invisible characters. Letters outside ASCII are fine.
const NAME = String.raw`[^\s@<>()[\]\\,;:"\p{Cc}\p{Cf}]`;
const EMAIL_RE = new RegExp(`^${NAME}{1,64}@${NAME}{1,253}\\.${NAME}{2,}$`, "u");
export const normalizeEmail = (e: string) => e.trim().toLowerCase();

/** What the send limits count by: spellings that arrive in the same inbox ("name+tag", dots at Gmail) are one. */
export function inboxOf(email: string): string {
  const at = email.lastIndexOf("@");
  const domain = email.slice(at + 1).replace(/^googlemail\.com$/, "gmail.com");
  const name = email.slice(0, at).replace(/(?<=.)\+.*$/, "");
  return `${domain === "gmail.com" ? name.replaceAll(".", "") : name}@${domain}`;
}

export class EmailLogin {
  readonly #store: AuthStore;
  readonly #mailer: Mailer;
  readonly #now: () => number;
  readonly #o: { ttl: number; maxAttempts: number; perHour: number; minGap: number; maxFails: number; totalPerHour: number };
  readonly #log: (line: string) => void;
  readonly #asked = new Map<string, { start: number; n: number; last: number }>(); // inbox + who asked → codes in the running hour
  #hour = { start: 0, total: 0, perNet: new Map<string, number>() }; // all inboxes, without known browsers

  constructor(o: { store: AuthStore; mailer: Mailer; now?: () => number; ttlSeconds?: number; maxAttempts?: number; sendsPerHour?: number; minGapSeconds?: number; maxFailsPerDay?: number; totalPerHour?: number; log?: (line: string) => void }) {
    this.#store = o.store;
    this.#mailer = o.mailer;
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    // maxFailsPerDay: wrong codes in 24 h across codes. Per code 5 attempts × 5 codes an hour would otherwise allow
    // ~600 guesses a day at a 6-digit code.
    this.#o = { ttl: o.ttlSeconds ?? 600, maxAttempts: o.maxAttempts ?? 5, perHour: o.sendsPerHour ?? 5, minGap: o.minGapSeconds ?? 30, maxFails: o.maxFailsPerDay ?? 15, totalPerHour: o.totalPerHour ?? 300 };
    this.#log = o.log ?? (() => {});
  }

  // The code is bound to what it was sent for: a sign-in code can't confirm an address on an account, and a confirmation code
  // (sent from a signed-in panel) can't sign in or open an account, nor confirm the address for another account.
  #hash(email: string, code: string, purpose: CodePurpose) {
    return sha256(`${purpose.kind}:${purpose.kind === "sign-in" ? "" : purpose.account}:${email}:${code}`);
  }

  // A code belongs to the browser that asked for it (`browser`: the random id in that browser's cookie). Someone else typing
  // the same address gets a code of their own: they can't replace this browser's pending code, use up its attempts or lock it
  // out by guessing, and a code can only be tried from the browser it was requested in.
  #key(email: string, browser: string) {
    return sha256(`code-browser:${email}:${browser}`);
  }

  #locked(r: { failWindowStart?: number; failCount?: number }, now: number): boolean {
    return !!r.failWindowStart && now - r.failWindowStart < 86400 && (r.failCount ?? 0) >= this.#o.maxFails;
  }

  /**
   * All codes together: the mail service's quota and good name are shared by every user. One network gets a small part of the hour,
   * and less once half of it is used, so many people at once still get theirs.
   */
  #countAll(net: string, now: number) {
    if (now - this.#hour.start >= 3600) this.#hour = { start: now, total: 0, perNet: new Map() };
    const h = this.#hour, max = this.#o.totalPerHour;
    const mine = h.perNet.get(net) ?? 0;
    if (h.total >= max || mine >= (h.total >= max / 2 ? 5 : 30)) throw new LoginError("rate_limited", {}, 429);
    h.perNet.set(net, mine + 1);
    if (++h.total === max)
      this.#log(`!!! ${max} email codes were sent within an hour: no more until the hour is over, except to browsers that signed in before (MCP_MAIL_CODES_PER_HOUR)`);
  }

  /**
   * Generates and sends the code (the email in `lang`: the sign-in page's language) for the browser `browser`. `purpose`
   * "confirm": the code confirms an address being added to an account (same limits and checks, another email text).
   * How many codes an inbox is sent stays limited whoever asks: that protects the inbox.
   */
  async start(rawEmail: string, browser: string, lang: PageLang = "en", purpose: CodePurpose = SIGN_IN, asker: CodeAsker = {}): Promise<void> {
    const email = normalizeEmail(rawEmail);
    if (!EMAIL_RE.test(email) || email.length > 254) throw new LoginError("email_invalid");
    const now = this.#now();
    const key = this.#key(email, browser);
    const mine = this.#store.browserCode(key);
    if (mine && this.#locked(mine, now)) throw new LoginError("email_locked", {}, 429); // no new codes (nor emails) for this browser while locked
    const inbox = inboxOf(email);
    const who = `${inbox} ${asker.known ? "known" : limitKey(asker.ip ?? "")}`;
    const asked = this.#asked.get(who);
    const running = asked && now - asked.start < 3600 ? asked : { start: now, n: 0, last: 0 };
    if (running.n >= this.#o.perHour) throw new LoginError("email_too_many", {}, 429);
    if (now - running.last < this.#o.minGap) throw new LoginError("email_wait", {}, 429);
    const prev = this.#store.emailCode(inbox);
    const sent = prev && now - prev.sentWindowStart < 3600 ? { start: prev.sentWindowStart, n: prev.sentCount } : { start: now, n: 0 };
    if (!asker.known) {
      if (sent.n >= 2 * this.#o.perHour) throw new LoginError("email_too_many", {}, 429);
      sent.n++;
      this.#countAll(wideLimitKey(asker.ip ?? ""), now);
    }
    this.#asked.delete(who);
    this.#asked.set(who, { ...running, n: running.n + 1, last: now });
    capMap(this.#asked, MAX_LIMITER_KEYS);
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    // The address row keeps the send window and the address-wide wrong-code count; it holds no code (a code pending in a row
    // written before codes were bound to browsers is no longer accepted).
    this.#store.saveEmailCode({
      email: inbox, codeHash: "", expiresAt: now + this.#o.ttl, attempts: 0, sentWindowStart: sent.start, sentCount: sent.n,
      failWindowStart: prev?.failWindowStart ?? 0, failCount: prev?.failCount ?? 0,
    });
    this.#store.saveBrowserCode({
      key, codeHash: this.#hash(email, code, purpose), expiresAt: now + this.#o.ttl, attempts: 0,
      failWindowStart: mine?.failWindowStart ?? 0, failCount: mine?.failCount ?? 0,
    });
    const minutes = Math.round(this.#o.ttl / 60);
    const mail = purpose.kind === "confirm" ? confirmEmailCodeEmail(lang, code, minutes) : purpose.kind === "delete" ? deleteAccountCodeEmail(lang, code, minutes) : signInCodeEmail(lang, code, minutes);
    await this.#mailer.send({ to: email, ...mail });
  }

  /**
   * Verifies the code this browser asked for; returns the normalized email if correct. A browser that asked for none (no
   * cookie, or another browser's) gets the plain "invalid" answer and nothing is counted anywhere.
   * `check` runs once the code is known to be right and before it's used up: if it throws (e.g. no invite for a new account),
   * the code stays usable, and only someone holding the right code ever sees that error.
   */
  verify(rawEmail: string, code: string, browser: string | undefined, purpose: CodePurpose = SIGN_IN, check?: () => void): string {
    const email = normalizeEmail(rawEmail);
    const now = this.#now();
    const r = browser ? this.#store.browserCode(this.#key(email, browser)) : undefined;
    if (!r) throw new LoginError("code_invalid");
    if (this.#locked(r, now)) throw new LoginError("email_locked", {}, 429);
    if (r.expiresAt < now || r.codeHash === "") throw new LoginError("code_invalid");
    // Wrong codes are also counted per address across browsers. That count never locks the address (anyone could run it up);
    // past the daily limit every code for the address gets a single try instead, so a guesser who keeps changing browsers
    // is held to one guess per code sent while the owner, who types the code from the email, still gets in.
    const addr = this.#store.emailCode(inboxOf(email));
    const allowed = addr && this.#locked(addr, now) ? 1 : this.#o.maxAttempts;
    if (r.attempts >= allowed) throw new LoginError("code_locked", {}, 429);
    const given = this.#hash(email, String(code).trim(), purpose);
    const ok = /^\d{6}$/.test(String(code).trim()) && timingSafeEqual(Buffer.from(given, "hex"), Buffer.from(r.codeHash, "hex"));
    if (!ok) {
      // Counted over 24 h as well, so new codes don't reset the guessing budget
      const count = (x: { failWindowStart?: number; failCount?: number }) => {
        const fresh = !x.failWindowStart || now - x.failWindowStart >= 86400;
        return { failWindowStart: fresh ? now : x.failWindowStart!, failCount: (fresh ? 0 : x.failCount ?? 0) + 1 };
      };
      const mine = count(r);
      this.#store.saveBrowserCode({ ...r, attempts: r.attempts + 1, ...mine });
      if (addr) this.#store.saveEmailCode({ ...addr, ...count(addr) });
      if (mine.failCount >= this.#o.maxFails) throw new LoginError("email_locked", {}, 429);
      throw new LoginError(r.attempts + 1 >= allowed ? "code_wrong_last" : "code_wrong");
    }
    check?.();
    // The code is used: the hash is cleared, and a correct code clears this browser's wrong-code count.
    this.#store.saveBrowserCode({ ...r, codeHash: "", attempts: this.#o.maxAttempts, failCount: 0 });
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
  /** `prefix`: starts the token, for the HTTP layer to tell sessions by. */
  create(account: string, prefix = ""): { token: string; csrf: string } {
    const token = prefix + randomToken(), csrf = randomToken(16);
    const now = this.#now();
    this.#store.putSession(sha256(token), account, csrf, now, now + Math.min(this.#ttl, this.#maxAge));
    return { token, csrf };
  }
  /** `since`: when this browser signed in. */
  get(token: string | undefined): { account: string; csrf: string; since: number } | undefined {
    const s = token ? this.#store.session(sha256(token), this.#now()) : undefined;
    return s && { account: s.account, csrf: s.csrf, since: s.createdAt };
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
