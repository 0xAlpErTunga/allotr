// Verified seller directory.
//
// "Verified" = identity proven: the domain (/.well-known/allotr.json on the site) and payTo addresses (each with an EIP-712
// `VerifySeller` signature) are linked to the same Allotr account. NOT quality/honesty (that's reputation data, T4).
//
// Rules:
//   - Listing is automatic: whoever passes verification gets in, no manual approval. Free. An Allotr account is required.
//   - A domain is linked to one account (another account → 409). Subdomains are separate entries.
//   - allotr.json is re-read once a day; after 3 consecutive failures the entry is suspended. The suspension lifts once the file is fixed
//     (only file-caused suspensions; reputation suspensions are separate in T4).
//   - The payTo list in the file must cover the registered addresses: if the seller removes an address from the file the check fails.
//
// File format (at most 16 KB, no redirects, fetched with SSRF protection):
//   { "allotr": 1, "account": "<account id>", "payTo": ["0x…"], "serviceName": "…", "description": "…" }

import { getAddress, isAddress, type Address, type Hex } from "viem";
import type { DatabaseSync } from "node:sqlite";
import type { PublicFlag, Reputation } from "./reputation.ts";
import { ApiError, isUnlistable, normalizeHost } from "@allotrxyz/shared";

export const MAX_DOMAINS_PER_ACCOUNT = 10;
export const MAX_PAY_TO_PER_DOMAIN = 5;
export const RECHECK_SECONDS = 24 * 3600;
const RECHECK_PARALLEL = 5; // seller sites fetched at once in the daily recheck (each fetch has its own timeout)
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
/** Public view (no account id or internal counters). */
export type PublicSeller = Pick<SellerEntry, "domain" | "serviceName" | "description" | "payTo" | "status" | "verifiedAt">;
export const publicView = (e: SellerEntry): PublicSeller => ({
  domain: e.domain, serviceName: e.serviceName, description: e.description, payTo: e.payTo, status: e.status, verifiedAt: e.verifiedAt,
});

export class DirectoryError extends ApiError {}

/** Normalizes a domain (lowercase, punycode); error if invalid. No port, path, IP or single-label name. */
export function normalizeDomain(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 253) throw new DirectoryError("domain_required");
  const s = normalizeHost(raw.trim()); // "example.com." and "example.com.." are the same site as "example.com"
  if (/[/:@?#\s]/.test(s)) throw new DirectoryError("domain_only");
  let host: string;
  try {
    host = new URL(`https://${s}/`).hostname;
  } catch {
    throw new DirectoryError("domain_invalid");
  }
  host = normalizeHost(host);
  if (/^[\d.]+$/.test(host) || host.startsWith("[")) throw new DirectoryError("domain_ip");
  if (!host.includes(".") || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".test") || host.endsWith(".invalid"))
    throw new DirectoryError("domain_private");
  return host;
}

export type WellKnown = { allotr: 1; account: string; payTo: Address[]; serviceName: string; description: string };

/** Reads allotr.json and validates its format; a descriptive error if something's wrong. */
export async function fetchWellKnown(domain: string, fetchFn: (url: string, init?: RequestInit) => Promise<Response>): Promise<WellKnown> {
  const url = `https://${domain}/.well-known/allotr.json`;
  let res: Response;
  try {
    res = await fetchFn(url, { headers: { accept: "application/json" } });
  } catch (e) {
    throw new DirectoryError("file_unreachable", { url, detail: (e as Error).message.slice(0, 160) });
  }
  if (res.status !== 200) throw new DirectoryError("file_http", { url, status: res.status });
  const text = await res.text();
  if (text.length > MAX_FILE_BYTES) throw new DirectoryError("file_too_big", { url, max: MAX_FILE_BYTES });
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new DirectoryError("file_json", { url });
  }
  // Valid JSON that isn't an object (null, a number, a list) is as unusable as text that doesn't parse
  if (typeof j !== "object" || j === null || Array.isArray(j)) throw new DirectoryError("file_json", { url });
  if (j.allotr !== 1) throw new DirectoryError("file_version", { url });
  if (typeof j.account !== "string" || !j.account) throw new DirectoryError("file_account_missing", { url });
  if (!Array.isArray(j.payTo) || !j.payTo.length || j.payTo.length > MAX_PAY_TO_PER_DOMAIN || !j.payTo.every((a) => typeof a === "string" && isAddress(a, { strict: false })))
    throw new DirectoryError("file_pay_to", { url, max: MAX_PAY_TO_PER_DOMAIN });
  const str = (v: unknown, max: number, name: string) => {
    if (v == null) return "";
    if (typeof v !== "string" || v.length > max) throw new DirectoryError("file_field", { url, name, max });
    return v.trim();
  };
  const serviceName = str(j.serviceName, 80, "serviceName");
  const description = str(j.description, 400, "description");
  if (isUnlistable({ url: domain, name: serviceName, description })) throw new DirectoryError("file_restricted");
  return {
    allotr: 1,
    account: j.account,
    payTo: [...new Set((j.payTo as string[]).map((a) => getAddress(a)))],
    serviceName,
    description,
  };
}

// ── Store (in the hosted account database; schema sqlite.ts v5) ─────────────

/** Folding for search: lowercase, Turkish dotted/dotless i → i, accents dropped ("İzmir" → "izmir", "Döviz" → "doviz"). */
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
  search_text TEXT NOT NULL DEFAULT '' -- foldText(domain + service name + description): SQLite lower() is ASCII only
);
CREATE INDEX IF NOT EXISTS seller_domains_account ON seller_domains(account);
CREATE INDEX IF NOT EXISTS seller_domains_checked ON seller_domains(checked_at);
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
  /** Writes the record (the payTo set is replaced). False if the domain belongs to another account. */
  put(e: SellerEntry): boolean;
  remove(account: string, domain: string): boolean;
  /** Those due for a recheck (checked_at ≤ before). */
  due(before: number, limit: number): SellerEntry[];
  /** `includeClosed`: those an admin closed too (seller-watch.ts leaves them out of every other list). */
  search(o: { query?: string; limit: number; includeSuspended?: boolean; includeClosed?: boolean }): SellerEntry[];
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

/** In memory, for tests and local use. */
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

// ── Service: application, recheck, search ─────────────────────────────────

export type PayToProof = { address: Address; deadline: bigint; signature: Hex };
export type SellerVerifier = (address: Address, message: { domain: string; account: string; payTo: Address; deadline: bigint }, signature: Hex) => Promise<boolean>;

export class SellerDirectory {
  readonly #store: DirectoryStore;
  readonly #fetch: (url: string, init?: RequestInit) => Promise<Response>;
  readonly #verify: SellerVerifier;
  readonly #now: () => number;
  readonly #notify: (e: SellerEntry, event: "suspended" | "restored") => void;
  readonly #inFlight = new Set<string>();
  readonly #added: ((e: SellerEntry) => void) | undefined;
  readonly #closed: ((e: { domain: string; account: string; payTo: readonly string[] }) => boolean) | undefined;

  constructor(o: {
    store: DirectoryStore;
    fetch: (url: string, init?: RequestInit) => Promise<Response>; // SSRF-protected (createSafeFetch)
    verify: SellerVerifier; // EIP-712 VerifySeller (ERC-1271 for smart wallets: viem publicClient.verifyTypedData)
    now?: () => number;
    notify?: (e: SellerEntry, event: "suspended" | "restored") => void;
    /** Allotr is closed to this seller: the site, one of the addresses or the account. */
    closed?: (e: { domain: string; account: string; payTo: readonly string[] }) => boolean;
    added?: (e: SellerEntry) => void; // a domain that wasn't listed, or is somebody else's now (lookalike-watch.ts)
  }) {
    this.#added = o.added;
    this.#closed = o.closed;
    this.#store = o.store;
    this.#fetch = o.fetch;
    this.#verify = o.verify;
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.#notify = o.notify ?? (() => {});
  }

  get store() {
    return this.#store;
  }

  /** Application or update: the file + each payTo's signature. The payTo set is replaced with the given one. */
  async register(account: string, rawDomain: unknown, proofs: PayToProof[]): Promise<SellerEntry> {
    const domain = normalizeDomain(rawDomain);
    const now = this.#now();
    let cur = this.#store.get(domain);
    // Somebody else's, unless their proof is gone (the daily check has suspended it) and the file proves this account below: a domain
    // changes hands. One an admin suspended stays as it is.
    const left = cur && cur.account !== account && cur.status === "suspended" && cur.suspendedReason?.startsWith("verification:") ? cur : undefined;
    if (left) cur = undefined;
    if (cur && cur.account !== account) throw new DirectoryError("domain_taken", { domain }, 409);
    if (!cur && this.#store.byAccount(account).length >= MAX_DOMAINS_PER_ACCOUNT) throw new DirectoryError("domains_max", { max: MAX_DOMAINS_PER_ACCOUNT });
    if (!proofs.length || proofs.length > MAX_PAY_TO_PER_DOMAIN) throw new DirectoryError("pay_to_count", { max: MAX_PAY_TO_PER_DOMAIN });
    const addrs = proofs.map((p) => getAddress(p.address));
    if (new Set(addrs).size !== addrs.length) throw new DirectoryError("pay_to_duplicate");

    const file = await fetchWellKnown(domain, this.#fetch);
    if (file.account !== account) throw new DirectoryError("file_account_mismatch", { account });
    const missing = addrs.filter((a) => !file.payTo.includes(a));
    if (missing.length) throw new DirectoryError("pay_to_missing", { list: missing.join(", ") });

    for (const p of proofs) {
      if (p.deadline < BigInt(now) || p.deadline > BigInt(now + 3600)) throw new DirectoryError("deadline_invalid");
      const ok = await this.#verify(getAddress(p.address), { domain, account, payTo: getAddress(p.address), deadline: p.deadline }, p.signature).catch(() => false);
      if (!ok) throw new DirectoryError("seller_signature", { address: getAddress(p.address) });
    }

    if (this.#closed?.({ domain, account, payTo: addrs })) throw new DirectoryError("seller_refused", {}, 403); // once all is proven: who only asks learns nothing
    const entry: SellerEntry = {
      domain, account, serviceName: file.serviceName, description: file.description, payTo: addrs,
      status: "verified", verifiedAt: cur?.verifiedAt ?? now, checkedAt: now, failCount: 0, suspendedReason: null,
    };
    if (left && this.#store.get(domain)?.status === "suspended") this.#store.remove(left.account, domain);
    if (!this.#store.put(entry)) throw new DirectoryError("domain_taken", { domain }, 409);
    if (!cur) this.#added?.(entry);
    return entry;
  }

  remove(account: string, rawDomain: unknown): void {
    if (!this.#store.remove(account, normalizeDomain(rawDomain))) throw new DirectoryError("domain_not_yours", {}, 404);
  }

  /**
   * Rechecks one entry (does the file still contain the account + registered payTos?).
   *
   * Race-safe: one recheck per domain at a time (the panel's button and the minute job can overlap), and the result is applied to
   * the entry as it is AFTER the fetch. If the entry was removed, moved to another account or written by someone else meanwhile
   * (a re-registration, another recheck) the result is dropped: it was computed against stale data.
   */
  async recheck(e: SellerEntry): Promise<SellerEntry> {
    if (this.#inFlight.has(e.domain)) return this.#store.get(e.domain) ?? e;
    this.#inFlight.add(e.domain);
    try {
      const start = this.#store.get(e.domain);
      if (!start) return e;
      let problem: string | null = null;
      let meta: { serviceName: string; description: string } | null = null;
      try {
        const f = await fetchWellKnown(start.domain, this.#fetch);
        if (f.account !== start.account) problem = "allotr.json points to another account";
        else if (!start.payTo.every((a) => f.payTo.includes(a))) problem = "allotr.json doesn't contain the registered payTo addresses";
        else meta = { serviceName: f.serviceName, description: f.description };
      } catch (err) {
        problem = (err as Error).message;
      }
      // No await from here on: reading and writing the entry happen in one synchronous step.
      const cur = this.#store.get(start.domain);
      if (!cur || cur.account !== start.account || cur.checkedAt !== start.checkedAt || cur.verifiedAt !== start.verifiedAt ||
          cur.payTo.join() !== start.payTo.join()) return cur ?? start;
      const before = cur.status;
      if (meta) Object.assign(cur, meta);
      if (problem) {
        cur.failCount += 1;
        if (cur.status === "verified" && cur.failCount >= SUSPEND_AFTER_FAILURES) Object.assign(cur, { status: "suspended", suspendedReason: `verification: ${problem}`.slice(0, 300) });
      } else {
        cur.failCount = 0;
        if (cur.status === "suspended" && cur.suspendedReason?.startsWith("verification:")) Object.assign(cur, { status: "verified", suspendedReason: null });
      }
      cur.checkedAt = this.#now();
      if (!this.#store.put(cur)) return cur;
      if (before !== cur.status) this.#notify(cur, cur.status === "suspended" ? "suspended" : "restored");
      return cur;
    } finally {
      this.#inFlight.delete(e.domain);
    }
  }

  /**
   * Called from the per-minute job: rechecks the due ones (at most `limit`), a few at a time. One round at a time: a call made
   * while a round is running joins it, so slow seller sites can't pile rounds up. The caller doesn't have to wait for it.
   */
  recheckDue(limit = 20): Promise<SellerEntry[]> {
    this.#recheckingDue ??= this.#recheckDueOnce(limit).finally(() => (this.#recheckingDue = undefined));
    return this.#recheckingDue;
  }
  #recheckingDue: Promise<SellerEntry[]> | undefined;

  async #recheckDueOnce(limit: number): Promise<SellerEntry[]> {
    const due = this.#store.due(this.#now() - RECHECK_SECONDS, limit);
    const out: SellerEntry[] = new Array(due.length);
    let next = 0;
    const worker = async () => {
      for (let i = next++; i < due.length; i = next++) out[i] = await this.recheck(due[i]!);
    };
    await Promise.all(Array.from({ length: Math.min(RECHECK_PARALLEL, due.length) }, worker));
    return out;
  }
}

/** What buyers ask the directory for. */
export type DirectoryLookup = Pick<DirectoryStore, "get" | "search">;

/**
 * The directory as buyers see it: sellers without code are in it while they are on sale. Their API's address and their payment address
 * were proven before, and an admin approved them (sell.ts). Nothing is written down for that: whoever is paused, stopped, suspended
 * or closed is out of it with the next question.
 */
export const withNoCode = (store: DirectoryLookup, sellers: { listed: () => SellerEntry[]; listedAt: (domain: string) => SellerEntry | undefined }): DirectoryLookup => ({
  get: (domain) => store.get(domain) ?? sellers.listedAt(domain),
  search: (o) => {
    const q = o.query?.trim() ? foldText(o.query.trim()) : undefined;
    return [...store.search(o), ...sellers.listed().filter((e) => !q || searchText(e).includes(q))].sort((x, y) => y.verifiedAt - x.verifiedAt).slice(0, o.limit);
  },
});

// ── Read source: MCP tools use the directory through this interface ────────

export interface DirectorySource {
  search(query: string | undefined, limit: number): Promise<PublicSeller[]>;
  /** The domain's entry (suspended ones included); undefined if missing. */
  lookup(domain: string): Promise<PublicSeller | undefined>;
  /** Shared reputation: is this host or payTo flagged (T4)? Also for those not in the directory. */
  flags(host: string, payTo?: string): Promise<PublicFlag[]>;
}

/** Hosted mode: from the same database. */
export const localDirectorySource = (store: DirectoryLookup, reputation?: Pick<Reputation, "check">): DirectorySource => ({
  flags: async (host, payTo) => reputation?.check(host, payTo) ?? [],
  search: async (query, limit) => store.search({ query, limit }).map(publicView),
  lookup: async (domain) => {
    const e = store.get(normalizeHost(domain));
    return e && publicView(e);
  },
});

/**
 * Local MCP (running on your own computer): reads from the hosted service's `GET /directory` (decision 2026-11-29).
 * Domain lookups are cached for 1 hour; if the service can't be reached the last copy is used, without any copy an error (the caller
 * fails closed in verified mode).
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
    if (!res.ok) throw new Error(`directory service HTTP ${res.status}`);
    return ((await res.json()) as { sellers: PublicSeller[] }).sellers;
  };
  const flagCache = new Map<string, { at: number; value: PublicFlag[] }>();
  return {
    search: (query, limit) => get({ ...(query ? { query } : {}), limit: String(limit) }),
    // Flags can change more often: 10 min cache; if unreachable the old copy, otherwise an error.
    flags: async (host, payTo) => {
      const h = normalizeHost(host);
      const key = `${h}|${payTo?.toLowerCase() ?? ""}`;
      const c = flagCache.get(key);
      if (c && now() - c.at < Math.min(ttl, 600)) return c.value;
      try {
        const u = new URL(o.url.replace(/\/+$/, "") + "/flags");
        u.searchParams.set("host", h);
        if (payTo) u.searchParams.set("payTo", payTo);
        const res = await http(u, { signal: AbortSignal.timeout(10_000) });
        if (!res.ok) throw new Error(`directory service HTTP ${res.status}`);
        const value = ((await res.json()) as { flags: PublicFlag[] }).flags;
        flagCache.set(key, { at: now(), value });
        return value;
      } catch (e) {
        if (c) return c.value;
        throw e;
      }
    },
    lookup: async (domain) => {
      const d = normalizeHost(domain);
      const c = cache.get(d);
      if (c && now() - c.at < ttl) return c.value;
      try {
        const value = (await get({ domain: d }))[0];
        cache.set(d, { at: now(), value });
        return value;
      } catch (e) {
        if (c) return c.value; // stale copy
        throw e;
      }
    },
  };
}
