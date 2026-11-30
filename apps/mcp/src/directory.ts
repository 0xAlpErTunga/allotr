// Doğrulanmış satıcı dizini (docs/design/trusted-sellers.md, aşama T2).
//
// "Doğrulanmış" = kimlik kanıtlandı: alan adı (sitede /.well-known/allotr.json) ve payTo adresleri (her biri EIP-712
// `VerifySeller` imzası) aynı Allotr hesabına bağlandı. Kalite/dürüstlük DEĞİL (o itibar verisi, T4).
//
// Kurallar:
//   - Listeye giriş otomatik: doğrulamayı geçen girer, elle onay yok. Ücretsiz. Allotr hesabı şart.
//   - Bir alan adı tek hesaba bağlanır (başka hesap → 409). Alt alan adları ayrı girişlerdir.
//   - Günde bir allotr.json yeniden okunur; 3 ardışık başarısız denemede giriş askıya alınır. Dosya düzelince askı kalkar
//     (sadece dosyadan kaynaklanan askı; itibar askısı T4'te ayrı).
//   - Dosyadaki payTo listesi kayıtlı adresleri kapsamalı: satıcı dosyadan bir adresi silerse kontrol başarısız sayılır.
//
// Dosya biçimi (en fazla 16 KB, yönlendirme yok, SSRF korumalı fetch ile):
//   { "allotr": 1, "account": "<hesap kimliği>", "payTo": ["0x…"], "serviceName": "…", "description": "…" }

import { getAddress, isAddress, type Address, type Hex } from "viem";
import type { DatabaseSync } from "node:sqlite";
import type { PublicFlag, Reputation } from "./reputation.ts";

export const MAX_DOMAINS_PER_ACCOUNT = 10;
export const MAX_PAY_TO_PER_DOMAIN = 5;
export const RECHECK_SECONDS = 24 * 3600;
export const SUSPEND_AFTER_FAILURES = 3;
const MAX_FILE_BYTES = 16_000;

export const sellerTypes = {
  VerifySeller: [
    { name: "domain", type: "string" },
    { name: "account", type: "string" },
    { name: "payTo", type: "address" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

export type SellerStatus = "verified" | "suspended";
export type SellerEntry = {
  domain: string;
  account: string;
  serviceName: string;
  description: string;
  payTo: Address[];
  status: SellerStatus;
  verifiedAt: number;
  checkedAt: number;
  failCount: number;
  suspendedReason: string | null;
};
/** Herkese açık görünüm (hesap kimliği ve iç sayaçlar yok). */
export type PublicSeller = Pick<SellerEntry, "domain" | "serviceName" | "description" | "payTo" | "status" | "verifiedAt">;
export const publicView = (e: SellerEntry): PublicSeller => ({
  domain: e.domain, serviceName: e.serviceName, description: e.description, payTo: e.payTo, status: e.status, verifiedAt: e.verifiedAt,
});

export class DirectoryError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/** Alan adını normalleştirir (küçük harf, punycode); geçersizse hata. Port, yol, IP ve tek etiketli ad olmaz. */
export function normalizeDomain(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 253) throw new DirectoryError("alan adı gerekli (ör. api.ornek.com)");
  const s = raw.trim().toLowerCase().replace(/\.$/, "");
  if (/[/:@?#\s]/.test(s)) throw new DirectoryError("sadece alan adı yaz (https://, yol ve port olmadan)");
  let host: string;
  try {
    host = new URL(`https://${s}/`).hostname;
  } catch {
    throw new DirectoryError("geçerli bir alan adı değil");
  }
  if (/^[\d.]+$/.test(host) || host.startsWith("[")) throw new DirectoryError("IP adresi değil, alan adı gerekli");
  if (!host.includes(".") || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".test") || host.endsWith(".invalid"))
    throw new DirectoryError("herkese açık bir alan adı gerekli");
  return host;
}

export type WellKnown = { allotr: 1; account: string; payTo: Address[]; serviceName: string; description: string };

/** allotr.json'u okur ve biçimini doğrular; sorun varsa açıklayıcı hata. */
export async function fetchWellKnown(domain: string, fetchFn: (url: string, init?: RequestInit) => Promise<Response>): Promise<WellKnown> {
  const url = `https://${domain}/.well-known/allotr.json`;
  let res: Response;
  try {
    res = await fetchFn(url, { headers: { accept: "application/json" } });
  } catch (e) {
    throw new DirectoryError(`${url} okunamadı: ${(e as Error).message.slice(0, 160)}`);
  }
  if (res.status !== 200) throw new DirectoryError(`${url} → HTTP ${res.status} (yönlendirme izlenmez; dosya doğrudan bu adreste olmalı)`);
  const text = await res.text();
  if (text.length > MAX_FILE_BYTES) throw new DirectoryError(`${url} en fazla ${MAX_FILE_BYTES} bayt olmalı`);
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new DirectoryError(`${url} geçerli JSON değil`);
  }
  if (j.allotr !== 1) throw new DirectoryError(`${url}: "allotr": 1 alanı gerekli`);
  if (typeof j.account !== "string" || !j.account) throw new DirectoryError(`${url}: "account" (Allotr hesap kimliği) gerekli`);
  if (!Array.isArray(j.payTo) || !j.payTo.length || j.payTo.length > MAX_PAY_TO_PER_DOMAIN || !j.payTo.every((a) => typeof a === "string" && isAddress(a, { strict: false })))
    throw new DirectoryError(`${url}: "payTo" 1–${MAX_PAY_TO_PER_DOMAIN} adreslik bir dizi olmalı`);
  const str = (v: unknown, max: number, name: string) => {
    if (v == null) return "";
    if (typeof v !== "string" || v.length > max) throw new DirectoryError(`${url}: "${name}" en fazla ${max} karakterlik metin olmalı`);
    return v.trim();
  };
  return {
    allotr: 1,
    account: j.account,
    payTo: [...new Set((j.payTo as string[]).map((a) => getAddress(a)))],
    serviceName: str(j.serviceName, 80, "serviceName"),
    description: str(j.description, 400, "description"),
  };
}

// ── Depo (barındırılan hesap veritabanında; şema sqlite.ts v5) ─────────────

/** Arama için katlama: küçük harf, Türkçe İ/ı → i, aksanlar atılır ("İzmir" → "izmir", "Döviz" → "doviz"). */
export const foldText = (s: string) => s.replace(/İ/g, "i").replace(/I/g, "i").replace(/ı/g, "i").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const searchText = (e: Pick<SellerEntry, "domain" | "serviceName" | "description">) => foldText(`${e.domain} ${e.serviceName} ${e.description}`);

export const DIRECTORY_SCHEMA = `
CREATE TABLE IF NOT EXISTS seller_domains (
  domain TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  service_name TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  verified_at INTEGER NOT NULL,
  checked_at INTEGER NOT NULL,
  fail_count INTEGER NOT NULL DEFAULT 0,
  suspended_reason TEXT,
  search_text TEXT NOT NULL DEFAULT '' -- foldText(alan adı + hizmet adı + açıklama): SQLite lower() sadece ASCII
);
CREATE INDEX IF NOT EXISTS seller_domains_account ON seller_domains(account);
CREATE TABLE IF NOT EXISTS seller_pay_to (
  domain TEXT NOT NULL REFERENCES seller_domains(domain) ON DELETE CASCADE,
  pay_to TEXT NOT NULL,
  PRIMARY KEY (domain, pay_to)
);
CREATE INDEX IF NOT EXISTS seller_pay_to_addr ON seller_pay_to(pay_to);
`;

type Row = {
  domain: string; account: string; service_name: string; description: string; status: string;
  verified_at: number; checked_at: number; fail_count: number; suspended_reason: string | null;
};

export interface DirectoryStore {
  get(domain: string): SellerEntry | undefined;
  byAccount(account: string): SellerEntry[];
  /** Kaydı yazar (payTo kümesi yerine konur). Alan adı başka hesaptaysa false. */
  put(e: SellerEntry): boolean;
  remove(account: string, domain: string): boolean;
  /** Yeniden kontrol zamanı gelenler (checked_at ≤ before). */
  due(before: number, limit: number): SellerEntry[];
  search(o: { query?: string; limit: number; includeSuspended?: boolean }): SellerEntry[];
}

export function sqliteDirectoryStore(db: DatabaseSync, tx: <T>(fn: () => T) => T): DirectoryStore {
  db.exec(DIRECTORY_SCHEMA);
  const payToOf = db.prepare("SELECT pay_to FROM seller_pay_to WHERE domain = ? ORDER BY pay_to");
  const toEntry = (r: Row): SellerEntry => ({
    domain: r.domain, account: r.account, serviceName: r.service_name, description: r.description,
    payTo: (payToOf.all(r.domain) as { pay_to: string }[]).map((x) => getAddress(x.pay_to)),
    status: r.status as SellerStatus, verifiedAt: r.verified_at, checkedAt: r.checked_at, failCount: r.fail_count, suspendedReason: r.suspended_reason,
  });
  const getRow = db.prepare("SELECT * FROM seller_domains WHERE domain = ?");
  return {
    get: (domain) => {
      const r = getRow.get(domain) as Row | undefined;
      return r && toEntry(r);
    },
    byAccount: (account) => (db.prepare("SELECT * FROM seller_domains WHERE account = ? ORDER BY domain").all(account) as Row[]).map(toEntry),
    put: (e) =>
      tx(() => {
        const cur = getRow.get(e.domain) as Row | undefined;
        if (cur && cur.account !== e.account) return false;
        db.prepare(
          `INSERT INTO seller_domains (domain, account, service_name, description, status, verified_at, checked_at, fail_count, suspended_reason, search_text)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(domain) DO UPDATE SET service_name = excluded.service_name, description = excluded.description, status = excluded.status,
             verified_at = excluded.verified_at, checked_at = excluded.checked_at, fail_count = excluded.fail_count, suspended_reason = excluded.suspended_reason,
             search_text = excluded.search_text`,
        ).run(e.domain, e.account, e.serviceName, e.description, e.status, e.verifiedAt, e.checkedAt, e.failCount, e.suspendedReason, searchText(e));
        db.prepare("DELETE FROM seller_pay_to WHERE domain = ?").run(e.domain);
        const ins = db.prepare("INSERT INTO seller_pay_to (domain, pay_to) VALUES (?, ?)");
        for (const a of e.payTo) ins.run(e.domain, a.toLowerCase());
        return true;
      }),
    remove: (account, domain) => db.prepare("DELETE FROM seller_domains WHERE domain = ? AND account = ?").run(domain, account).changes > 0,
    due: (before, limit) => (db.prepare("SELECT * FROM seller_domains WHERE checked_at <= ? ORDER BY checked_at LIMIT ?").all(before, limit) as Row[]).map(toEntry),
    search: ({ query, limit, includeSuspended }) => {
      const where = [includeSuspended ? "1" : "status = 'verified'"];
      const args: (string | number)[] = [];
      if (query?.trim()) {
        where.push("search_text LIKE ? ESCAPE '\\'");
        args.push(`%${foldText(query.trim()).replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
      }
      args.push(limit);
      return (db.prepare(`SELECT * FROM seller_domains WHERE ${where.join(" AND ")} ORDER BY verified_at DESC LIMIT ?`).all(...args) as Row[]).map(toEntry);
    },
  };
}

/** Testler ve yerel kullanım için bellekte. */
export class MemoryDirectoryStore implements DirectoryStore {
  readonly #m = new Map<string, SellerEntry>();
  get = (d: string) => (this.#m.has(d) ? { ...this.#m.get(d)!, payTo: [...this.#m.get(d)!.payTo] } : undefined);
  byAccount = (a: string) => [...this.#m.values()].filter((e) => e.account === a).sort((x, y) => x.domain.localeCompare(y.domain)).map((e) => this.get(e.domain)!);
  put = (e: SellerEntry) => {
    const cur = this.#m.get(e.domain);
    if (cur && cur.account !== e.account) return false;
    this.#m.set(e.domain, { ...e, payTo: [...e.payTo] });
    return true;
  };
  remove = (a: string, d: string) => (this.#m.get(d)?.account === a ? this.#m.delete(d) : false);
  due = (before: number, limit: number) => [...this.#m.values()].filter((e) => e.checkedAt <= before).sort((x, y) => x.checkedAt - y.checkedAt).slice(0, limit).map((e) => this.get(e.domain)!);
  search = ({ query, limit, includeSuspended }: { query?: string; limit: number; includeSuspended?: boolean }) => {
    const q = query?.trim() ? foldText(query.trim()) : undefined;
    return [...this.#m.values()]
      .filter((e) => (includeSuspended || e.status === "verified") && (!q || searchText(e).includes(q)))
      .sort((x, y) => y.verifiedAt - x.verifiedAt)
      .slice(0, limit)
      .map((e) => this.get(e.domain)!);
  };
}

// ── Hizmet: başvuru, yeniden kontrol, arama ───────────────────────────────

export type PayToProof = { address: Address; deadline: bigint; signature: Hex };
export type SellerVerifier = (address: Address, message: { domain: string; account: string; payTo: Address; deadline: bigint }, signature: Hex) => Promise<boolean>;

export class SellerDirectory {
  readonly #store: DirectoryStore;
  readonly #fetch: (url: string, init?: RequestInit) => Promise<Response>;
  readonly #verify: SellerVerifier;
  readonly #now: () => number;
  readonly #notify: (e: SellerEntry, event: "suspended" | "restored") => void;

  constructor(o: {
    store: DirectoryStore;
    fetch: (url: string, init?: RequestInit) => Promise<Response>; // SSRF korumalı (createSafeFetch)
    verify: SellerVerifier; // EIP-712 VerifySeller (akıllı cüzdan için ERC-1271: viem publicClient.verifyTypedData)
    now?: () => number;
    notify?: (e: SellerEntry, event: "suspended" | "restored") => void;
  }) {
    this.#store = o.store;
    this.#fetch = o.fetch;
    this.#verify = o.verify;
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.#notify = o.notify ?? (() => {});
  }

  get store() {
    return this.#store;
  }

  /** Başvuru ya da güncelleme: dosya + her payTo'nun imzası. payTo kümesi verilenle değiştirilir. */
  async register(account: string, rawDomain: unknown, proofs: PayToProof[]): Promise<SellerEntry> {
    const domain = normalizeDomain(rawDomain);
    const now = this.#now();
    const cur = this.#store.get(domain);
    if (cur && cur.account !== account) throw new DirectoryError(`${domain} başka bir Allotr hesabına kayıtlı`, 409);
    if (!cur && this.#store.byAccount(account).length >= MAX_DOMAINS_PER_ACCOUNT) throw new DirectoryError(`hesap başına en fazla ${MAX_DOMAINS_PER_ACCOUNT} alan adı`);
    if (!proofs.length || proofs.length > MAX_PAY_TO_PER_DOMAIN) throw new DirectoryError(`1–${MAX_PAY_TO_PER_DOMAIN} payTo adresi gerekli`);
    const addrs = proofs.map((p) => getAddress(p.address));
    if (new Set(addrs).size !== addrs.length) throw new DirectoryError("aynı payTo adresi iki kez verilmiş");

    const file = await fetchWellKnown(domain, this.#fetch);
    if (file.account !== account) throw new DirectoryError(`allotr.json'daki "account" bu hesap değil (beklenen ${account})`);
    const missing = addrs.filter((a) => !file.payTo.includes(a));
    if (missing.length) throw new DirectoryError(`allotr.json'daki payTo listesinde yok: ${missing.join(", ")}`);

    for (const p of proofs) {
      if (p.deadline < BigInt(now) || p.deadline > BigInt(now + 3600)) throw new DirectoryError("imzanın süresi geçersiz (en fazla 1 saat)");
      const ok = await this.#verify(getAddress(p.address), { domain, account, payTo: getAddress(p.address), deadline: p.deadline }, p.signature).catch(() => false);
      if (!ok) throw new DirectoryError(`${getAddress(p.address)} imzası doğrulanamadı (imzayı bu adresin cüzdanı atmalı)`);
    }

    const entry: SellerEntry = {
      domain, account, serviceName: file.serviceName, description: file.description, payTo: addrs,
      status: "verified", verifiedAt: cur?.verifiedAt ?? now, checkedAt: now, failCount: 0, suspendedReason: null,
    };
    if (!this.#store.put(entry)) throw new DirectoryError(`${domain} başka bir Allotr hesabına kayıtlı`, 409);
    return entry;
  }

  remove(account: string, rawDomain: unknown): void {
    if (!this.#store.remove(account, normalizeDomain(rawDomain))) throw new DirectoryError("bu alan adı hesabında kayıtlı değil", 404);
  }

  /** Tek girişi yeniden kontrol eder (dosya hâlâ hesap + kayıtlı payTo'ları içeriyor mu). */
  async recheck(e: SellerEntry): Promise<SellerEntry> {
    const now = this.#now();
    let problem: string | null = null;
    try {
      const f = await fetchWellKnown(e.domain, this.#fetch);
      if (f.account !== e.account) problem = "allotr.json başka bir hesabı gösteriyor";
      else if (!e.payTo.every((a) => f.payTo.includes(a))) problem = "allotr.json kayıtlı payTo adreslerini içermiyor";
      else Object.assign(e, { serviceName: f.serviceName, description: f.description });
    } catch (err) {
      problem = (err as Error).message;
    }
    const before = e.status;
    if (problem) {
      e.failCount += 1;
      if (e.status === "verified" && e.failCount >= SUSPEND_AFTER_FAILURES) Object.assign(e, { status: "suspended", suspendedReason: `doğrulama: ${problem}`.slice(0, 300) });
    } else {
      e.failCount = 0;
      if (e.status === "suspended" && e.suspendedReason?.startsWith("doğrulama:")) Object.assign(e, { status: "verified", suspendedReason: null });
    }
    e.checkedAt = now;
    this.#store.put(e);
    if (before !== e.status) this.#notify(e, e.status === "suspended" ? "suspended" : "restored");
    return e;
  }

  /** Dakikalık işten çağrılır: zamanı gelenleri (en fazla `limit`) yeniden kontrol eder. */
  async recheckDue(limit = 20): Promise<SellerEntry[]> {
    const due = this.#store.due(this.#now() - RECHECK_SECONDS, limit);
    const out: SellerEntry[] = [];
    for (const e of due) out.push(await this.recheck(e));
    return out;
  }
}

// ── Okuma kaynağı: MCP araçları dizini bu arayüzle kullanır ────────────────

export interface DirectorySource {
  search(query: string | undefined, limit: number): Promise<PublicSeller[]>;
  /** Alan adının girişi (askıdakiler dahil); yoksa undefined. */
  lookup(domain: string): Promise<PublicSeller | undefined>;
  /** Ortak itibar: bu host ya da payTo bildirilmiş mi (T4)? Dizine kayıtlı olmayanlar için de. */
  flags(host: string, payTo?: string): Promise<PublicFlag[]>;
}

/** Barındırılan mod: aynı veritabanından. */
export const localDirectorySource = (store: DirectoryStore, reputation?: Pick<Reputation, "check">): DirectorySource => ({
  flags: async (host, payTo) => reputation?.check(host, payTo) ?? [],
  search: async (query, limit) => store.search({ query, limit }).map(publicView),
  lookup: async (domain) => {
    const e = store.get(domain.toLowerCase());
    return e && publicView(e);
  },
});

/**
 * Yerel (kendi bilgisayarında çalışan) MCP: barındırılan servisin `GET /directory`'sinden okur (karar 2026-11-29).
 * Alan adı sorguları 1 saat önbellekte; servise ulaşılamazsa son kopya kullanılır, hiç kopya yoksa hata (çağıran
 * doğrulanmış modda fail closed davranır).
 */
export function remoteDirectorySource(o: { url: string; fetch?: typeof fetch; ttlSeconds?: number; now?: () => number }): DirectorySource {
  const http = o.fetch ?? fetch;
  const ttl = o.ttlSeconds ?? 3600;
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const cache = new Map<string, { at: number; value: PublicSeller | undefined }>();
  const get = async (params: Record<string, string>) => {
    const u = new URL(o.url);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    const res = await http(u, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`dizin servisi HTTP ${res.status}`);
    return ((await res.json()) as { sellers: PublicSeller[] }).sellers;
  };
  const flagCache = new Map<string, { at: number; value: PublicFlag[] }>();
  return {
    search: (query, limit) => get({ ...(query ? { query } : {}), limit: String(limit) }),
    // Bildirimler daha sık değişebilir: 10 dk önbellek; ulaşılamazsa eski kopya, yoksa hata.
    flags: async (host, payTo) => {
      const key = `${host.toLowerCase()}|${payTo?.toLowerCase() ?? ""}`;
      const c = flagCache.get(key);
      if (c && now() - c.at < Math.min(ttl, 600)) return c.value;
      try {
        const u = new URL(o.url.replace(/\/+$/, "") + "/flags");
        u.searchParams.set("host", host.toLowerCase());
        if (payTo) u.searchParams.set("payTo", payTo);
        const res = await http(u, { signal: AbortSignal.timeout(10_000) });
        if (!res.ok) throw new Error(`dizin servisi HTTP ${res.status}`);
        const value = ((await res.json()) as { flags: PublicFlag[] }).flags;
        flagCache.set(key, { at: now(), value });
        return value;
      } catch (e) {
        if (c) return c.value;
        throw e;
      }
    },
    lookup: async (domain) => {
      const d = domain.toLowerCase();
      const c = cache.get(d);
      if (c && now() - c.at < ttl) return c.value;
      try {
        const value = (await get({ domain: d }))[0];
        cache.set(d, { at: now(), value });
        return value;
      } catch (e) {
        if (c) return c.value; // eski kopya
        throw e;
      }
    },
  };
}
