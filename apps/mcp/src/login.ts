// Giriş: e-postaya tek kullanımlık kod, tarayıcı oturumu ve e-posta gönderici (Resend ya da geliştirmede konsol).
//
// E-posta kodu (docs/design/hosted-mcp.md, karar 2a):
//   - 6 hane, 10 dk geçerli, en fazla 5 yanlış deneme (sonra yeni kod istenmeli); hash'li saklanır (e-postayla tuzlu).
//   - Gönderim sınırı: e-posta başına saatte 5 kod, iki kod arası en az 30 sn. (IP başına sınır HTTP katmanında.)
//   - Kod doğrulanınca silinir; hesap yoksa açılır (accounts.signInWithEmail).
// Tarayıcı oturumu: rastgele 32 bayt, çerezde düz, veritabanında hash; 7 gün; her oturuma ayrı CSRF jetonu.
// Oturum SADECE giriş/onay sayfası ve (ileride) panel içindir; para hareketi ettiren her adım ayrıca cüzdan imzası ister.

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

/** Geliştirme: e-postayı göndermek yerine konsola yazar. */
export class ConsoleMailer implements Mailer {
  readonly #log: (line: string) => void;
  constructor(log: (line: string) => void = console.log) {
    this.#log = log;
  }
  async send(m: { to: string; subject: string; text: string }) {
    this.#log(`[e-posta → ${m.to}] ${m.subject}\n${m.text}`);
  }
}

/** Resend (https://resend.com) ile gönderim. API anahtarı sadece ortamda (RESEND_API_KEY). */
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
      // Resend'in gerekçesi (ör. "domain is not verified") sadece sunucu günlüğüne; kullanıcıya genel mesaj.
      // Alıcı adresi günlüğe yazılmaz; gerekçe metnindeki olası adresler de maskelenir.
      const reason = await r.json().then((j: { message?: unknown; name?: unknown }) => `${j.name ?? ""}: ${j.message ?? ""}`).catch(() => "");
      this.#log(`Resend reddetti (HTTP ${r.status}) ${reason.replace(/[^\s@]+@[^\s@]+/g, "<adres>").slice(0, 300)}`);
      throw new LoginError(`e-posta gönderilemedi (HTTP ${r.status})`, 502);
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

  /** Kodu üretir ve gönderir. */
  async start(rawEmail: string): Promise<void> {
    const email = normalizeEmail(rawEmail);
    if (!EMAIL_RE.test(email) || email.length > 254) throw new LoginError("geçerli bir e-posta adresi gir");
    const now = this.#now();
    const prev = this.#store.emailCode(email);
    let windowStart = now, count = 0;
    if (prev && now - prev.sentWindowStart < 3600) {
      windowStart = prev.sentWindowStart;
      count = prev.sentCount;
      if (count >= this.#o.perHour) throw new LoginError("çok fazla kod istendi; bir saat sonra tekrar dene", 429);
      if (now - (prev.expiresAt - this.#o.ttl) < this.#o.minGap) throw new LoginError("yeni kod için biraz bekle", 429);
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    this.#store.saveEmailCode({ email, codeHash: this.#hash(email, code), expiresAt: now + this.#o.ttl, attempts: 0, sentWindowStart: windowStart, sentCount: count + 1 });
    await this.#mailer.send({
      to: email,
      subject: `Allotr giriş kodun: ${code}`,
      text: `Allotr'a giriş kodun: ${code}\n\nKod ${Math.round(this.#o.ttl / 60)} dakika geçerli. Bu isteği sen yapmadıysan bu e-postayı yok say; kod olmadan kimse hesabına giremez.`,
    });
  }

  /** Kodu doğrular; doğruysa normalize edilmiş e-postayı döner. */
  verify(rawEmail: string, code: string): string {
    const email = normalizeEmail(rawEmail);
    const r = this.#store.emailCode(email);
    const now = this.#now();
    if (!r || r.expiresAt < now || r.codeHash === "") throw new LoginError("kod geçersiz ya da süresi dolmuş; yeni kod iste");
    if (r.attempts >= this.#o.maxAttempts) throw new LoginError("çok fazla yanlış deneme; yeni kod iste", 429);
    this.#store.saveEmailCode({ ...r, attempts: r.attempts + 1 });
    const given = this.#hash(email, String(code).trim());
    const ok = /^\d{6}$/.test(String(code).trim()) && timingSafeEqual(Buffer.from(given, "hex"), Buffer.from(r.codeHash, "hex"));
    if (!ok) throw new LoginError(r.attempts + 1 >= this.#o.maxAttempts ? "kod yanlış; deneme hakkın bitti, yeni kod iste" : "kod yanlış");
    // Kod kullanıldı: hash boşaltılır (gönderim sayacı penceresi korunur ki sınır aşılmasın).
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
