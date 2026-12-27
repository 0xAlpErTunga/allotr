// Selling without code, the panel service's side: what sellers have published, the proof that the API's address is theirs, the
// review by an admin, and the list the sell proxy (apps/sell-proxy) works from. HTTP and wallet signatures: sell-panel.ts.
//
// The seller's API key passes through here once: it is checked with a test call and sealed for the proxy. This service holds
// only the sealing (public) key, so nothing it stores, and nobody who holds a panel session, can read a key back. Each sealed
// copy opens only for the same account, API, host, endpoint and place in the request (seal.ts): moving a key to another
// address needs the key itself.
//
// An API is sold while all of this is true: approved by an admin, not paused by the seller, and its address still proven.
// Publishing a change (other than a price) sends it back to the admin; stopping takes effect in the facilitator at once,
// because the API's own facilitator key is revoked, not only through the proxy's list.

import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Address, Hex } from "viem";
import { ApiError, isUnlistable, normalizeHost } from "@allotrxyz/shared";
import type { BillingStore, SellFeePolicy } from "@allotrxyz/facilitator-app/billing";
import {
  isListingRestricted, listingDigest, readListing, readPlace, readPrice, readSecret, readUpstreamPath, type Listing, type SecretPlace, type SellRoute,
} from "@allotrxyz/sell-proxy/listing";
import { facilitatorKeyContext, seal, secretContext, type SealPublicKey } from "@allotrxyz/sell-proxy/seal";
import { callUpstream, type UpstreamFetch } from "@allotrxyz/sell-proxy/upstream";
import { fetchWellKnown, normalizeDomain, RECHECK_SECONDS, SUSPEND_AFTER_FAILURES } from "./directory.ts";
import { onSharedHosting } from "./market.ts";

export type Proof = "file" | "dns";
export type Review = "pending" | "approved" | "stopped";
/** What the seller and the admin should know about an endpoint: its API answers without the key, or its test answer mentions what we don't sell. */
export type RouteWarning = "open" | "restricted_answer";

export type SellApi = {
  id: string; account: string; listing: Listing; proof: Proof; provenAt: number; checkedAt: number; failCount: number;
  suspended: "proof" | "restricted" | null; review: Review; reviewNote: string | null; reviewedAt: number | null; paused: boolean;
  keyId: string | null; keySealed: string | null; secrets: Record<string, string>; warnings: Record<string, RouteWarning[]>;
  problem: string | null; problemAt: number | null; createdAt: number; publishedAt: number;
};
export type SellState = "live" | "paused" | "pending" | "stopped" | "suspended";
export const stateOf = (a: SellApi): SellState =>
  a.review === "stopped" ? "stopped" : a.suspended ? "suspended" : a.review === "pending" ? "pending" : a.paused ? "paused" : "live";

export type UsageRow = { account: string; api: string; day: string; paidCalls: number; paidSum: string; unpaidAnswers: number };
export type MonthRow = { month: string; calls: number; sum: string; unpaid: number };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sell_apis (
  id TEXT PRIMARY KEY, account TEXT NOT NULL UNIQUE, host TEXT NOT NULL, listing TEXT NOT NULL, proof TEXT NOT NULL,
  proven_at INTEGER NOT NULL, checked_at INTEGER NOT NULL, fail_count INTEGER NOT NULL DEFAULT 0, suspended TEXT,
  review TEXT NOT NULL, review_note TEXT, reviewed_at INTEGER, paused INTEGER NOT NULL DEFAULT 0,
  key_id TEXT, key_sealed TEXT, secrets TEXT NOT NULL, warnings TEXT NOT NULL DEFAULT '{}', signed TEXT NOT NULL,
  problem TEXT, problem_at INTEGER, created_at INTEGER NOT NULL, published_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sell_apis_host ON sell_apis (host);
CREATE INDEX IF NOT EXISTS sell_apis_checked ON sell_apis (checked_at);
CREATE TABLE IF NOT EXISTS sell_hosts (account TEXT NOT NULL, host TEXT NOT NULL, proof TEXT NOT NULL, proven_at INTEGER NOT NULL, PRIMARY KEY (account, host));
CREATE TABLE IF NOT EXISTS sell_slugs (slug TEXT PRIMARY KEY, account TEXT);
CREATE TABLE IF NOT EXISTS sell_usage (
  account TEXT NOT NULL, api TEXT NOT NULL, day TEXT NOT NULL, instance TEXT NOT NULL,
  paid_calls INTEGER NOT NULL, paid_sum INTEGER NOT NULL, unpaid_answers INTEGER NOT NULL, PRIMARY KEY (account, api, day, instance)
);
`;

type Row = {
  id: string; account: string; listing: string; proof: string; proven_at: number; checked_at: number; fail_count: number; suspended: string | null; review: string;
  review_note: string | null; reviewed_at: number | null; paused: number; key_id: string | null; key_sealed: string | null; secrets: string; warnings: string;
  problem: string | null; problem_at: number | null; created_at: number; published_at: number;
};

/** Tables in the panel's database. A row is read, changed and written in one go (no await in between: see SellService). */
export class SellStore {
  readonly #db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.#db = db;
    db.exec(SCHEMA);
  }

  #read(r: Row | undefined): SellApi | undefined {
    return r && {
      id: r.id, account: r.account, listing: JSON.parse(r.listing) as Listing, proof: r.proof as Proof, provenAt: r.proven_at, checkedAt: r.checked_at, failCount: r.fail_count,
      suspended: r.suspended as SellApi["suspended"], review: r.review as Review, reviewNote: r.review_note, reviewedAt: r.reviewed_at, paused: r.paused === 1,
      keyId: r.key_id, keySealed: r.key_sealed, secrets: JSON.parse(r.secrets) as Record<string, string>, warnings: JSON.parse(r.warnings) as Record<string, RouteWarning[]>,
      problem: r.problem, problemAt: r.problem_at, createdAt: r.created_at, publishedAt: r.published_at,
    };
  }
  get(account: string): SellApi | undefined {
    return this.#read(this.#db.prepare("SELECT * FROM sell_apis WHERE account = ?").get(account) as Row | undefined);
  }
  byId(id: string): SellApi | undefined {
    return this.#read(this.#db.prepare("SELECT * FROM sell_apis WHERE id = ?").get(id) as Row | undefined);
  }
  all(): SellApi[] {
    return (this.#db.prepare("SELECT * FROM sell_apis ORDER BY published_at DESC, id").all() as Row[]).map((r) => this.#read(r)!);
  }
  due(before: number, limit: number): SellApi[] {
    return (this.#db.prepare("SELECT * FROM sell_apis WHERE checked_at <= ? AND review != 'stopped' ORDER BY checked_at LIMIT ?").all(before, limit) as Row[]).map((r) => this.#read(r)!);
  }
  /** `signed`: what the seller last signed for this listing (message and signature), kept as the record of their statement. */
  put(a: SellApi, signed?: string) {
    this.#db.prepare(
      `INSERT INTO sell_apis (id, account, host, listing, proof, proven_at, checked_at, fail_count, suspended, review, review_note, reviewed_at, paused, key_id, key_sealed, secrets, warnings, signed, problem, problem_at, created_at, published_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET host = excluded.host, listing = excluded.listing, proof = excluded.proof, proven_at = excluded.proven_at, checked_at = excluded.checked_at,
         fail_count = excluded.fail_count, suspended = excluded.suspended, review = excluded.review, review_note = excluded.review_note, reviewed_at = excluded.reviewed_at,
         paused = excluded.paused, key_id = excluded.key_id, key_sealed = excluded.key_sealed, secrets = excluded.secrets, warnings = excluded.warnings,
         signed = CASE WHEN excluded.signed = '' THEN signed ELSE excluded.signed END, problem = excluded.problem, problem_at = excluded.problem_at, published_at = excluded.published_at`,
    ).run(a.id, a.account, a.listing.host, JSON.stringify(a.listing), a.proof, a.provenAt, a.checkedAt, a.failCount, a.suspended, a.review, a.reviewNote, a.reviewedAt, a.paused ? 1 : 0,
      a.keyId, a.keySealed, JSON.stringify(a.secrets), JSON.stringify(a.warnings), signed ?? "", a.problem, a.problemAt, a.createdAt, a.publishedAt);
  }
  remove(id: string) {
    this.#db.prepare("DELETE FROM sell_apis WHERE id = ?").run(id);
  }

  /** Who else sells from this host? */
  hostTaken(host: string, account: string): boolean {
    return !!this.#db.prepare("SELECT 1 FROM sell_apis WHERE host = ? AND account != ? AND suspended IS NOT 'proof'").get(host, account);
  }
  proven(account: string): { host: string; proof: Proof; provenAt: number }[] {
    return (this.#db.prepare("SELECT host, proof, proven_at FROM sell_hosts WHERE account = ? ORDER BY proven_at DESC").all(account) as { host: string; proof: string; proven_at: number }[])
      .map((r) => ({ host: r.host, proof: r.proof as Proof, provenAt: r.proven_at }));
  }
  /** The newest few are enough: a seller moves from one address to another, they don't collect them. */
  setProven(account: string, host: string, proof: Proof, at: number) {
    this.#db.prepare("INSERT INTO sell_hosts (account, host, proof, proven_at) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET proof = excluded.proof, proven_at = excluded.proven_at").run(account, host, proof, at);
    this.#db.prepare("DELETE FROM sell_hosts WHERE account = ? AND host NOT IN (SELECT host FROM sell_hosts WHERE account = ? ORDER BY proven_at DESC, rowid DESC LIMIT 3)").run(account, account);
  }

  /** An address name belongs to the account that used it first, for good: buyers keep it, so nobody else may take it over later. */
  slugOf(account: string): string | undefined {
    return (this.#db.prepare("SELECT slug FROM sell_slugs WHERE account = ?").get(account) as { slug: string } | undefined)?.slug;
  }
  slugTaken(slug: string, account: string): boolean {
    const r = this.#db.prepare("SELECT account FROM sell_slugs WHERE slug = ?").get(slug) as { account: string | null } | undefined;
    return !!r && r.account !== account;
  }
  takeSlug(slug: string, account: string) {
    this.#db.prepare("INSERT OR IGNORE INTO sell_slugs (slug, account) VALUES (?, ?)").run(slug, account);
  }

  /** Counters are running totals per proxy instance and day: the larger one wins, so a report can arrive twice or late. */
  addUsage(instance: string, rows: UsageRow[]) {
    const known = this.#db.prepare("SELECT 1 FROM accounts WHERE id = ?");
    const put = this.#db.prepare(
      `INSERT INTO sell_usage (account, api, day, instance, paid_calls, paid_sum, unpaid_answers) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT DO UPDATE SET paid_calls = MAX(paid_calls, excluded.paid_calls), paid_sum = MAX(paid_sum, excluded.paid_sum), unpaid_answers = MAX(unpaid_answers, excluded.unpaid_answers)`,
    );
    for (const r of rows) if (known.get(r.account)) put.run(r.account, r.api, r.day, instance, r.paidCalls, BigInt(r.paidSum), r.unpaidAnswers); // a deleted account's late rows are dropped
  }
  /** Paid calls and what they brought, per month (UTC), newest first. */
  months(account: string, limit = 12): MonthRow[] {
    return (this.#db.prepare(
      "SELECT substr(day, 1, 7) AS month, SUM(paid_calls) AS calls, SUM(paid_sum) AS sum, SUM(unpaid_answers) AS unpaid FROM sell_usage WHERE account = ? GROUP BY month ORDER BY month DESC LIMIT ?",
    ).all(account, limit) as { month: string; calls: number; sum: number; unpaid: number }[]).map((r) => ({ ...r, sum: String(r.sum) }));
  }
}

/** Account deletion (sqlite.ts, in its transaction): the listing and the keys go, the address name stays taken, the counters stay anonymous. */
export function deleteSellAccount(db: DatabaseSync, account: string, tomb: string) {
  db.prepare("DELETE FROM sell_apis WHERE account = ?").run(account);
  db.prepare("DELETE FROM sell_hosts WHERE account = ?").run(account);
  db.prepare("UPDATE sell_slugs SET account = NULL WHERE account = ?").run(account);
  db.prepare("UPDATE sell_usage SET account = ? WHERE account = ?").run(tomb, account);
}

/** A copy for the internal feed (config.ts in the proxy has the same shape). */
type FeedApi = { slug: string; state: "off" } | ({
  slug: string; state: "live"; id: string; account: string; name: string; description: string; host: string; payTo: Address; place: SecretPlace; facilitatorKey: string;
  routes: (SellRoute & { secret: string })[];
});

export type SellServiceOptions = {
  store: SellStore;
  billing: BillingStore; // the facilitator's ledger: the API's own key, allowed payment addresses, the share's terms
  feePolicy: SellFeePolicy;
  base: string; // https://sell.example → https://<name>.sell.example
  sealKey: SealPublicKey;
  upstream: UpstreamFetch; // for test calls
  fetchFile: (url: string, init?: RequestInit) => Promise<Response>; // for /.well-known/allotr.json
  resolveTxt: (name: string) => Promise<string[][]>;
  ownHosts: string[]; // our own domains, and everything under them
  localHost?: string; // SELL_LOCAL_UPSTREAM's host: needs no proof (local runs only)
  now?: () => number;
  log?: (line: string) => void;
  notifyAdmins?: (subject: string, text: string) => void;
  notifySeller?: (account: string, subject: string, paragraphs: string[]) => void;
};

export type TestAnswer = { status: "ok"; sample: string; open: boolean };
const SAMPLE = 2_000;

export class SellService {
  readonly store: SellStore;
  readonly billing: BillingStore;
  readonly feePolicy: SellFeePolicy;
  readonly base: string;
  readonly #o: SellServiceOptions;
  readonly #now: () => number;
  readonly #log: (line: string) => void;
  readonly #own: string[];
  readonly #checking = new Set<string>();

  constructor(o: SellServiceOptions) {
    this.#o = o;
    this.store = o.store;
    this.billing = o.billing;
    this.feePolicy = o.feePolicy;
    this.base = o.base.replace(/\/+$/, "");
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.#log = o.log ?? (() => {});
    this.#own = [...new Set([...o.ownHosts, new URL(this.base).hostname].map(normalizeHost).filter(Boolean))];
  }

  addressOf(slug: string): string {
    const u = new URL(this.base);
    return `${u.protocol}//${slug}.${u.host}`;
  }
  /** The TXT record a seller sets when they can't put a file on the API's host. */
  static dnsRecord(host: string, account: string) {
    return { name: `_allotr.${host}`, value: `allotr-account=${account}` };
  }

  /** The API's address in one spelling; our own hosts are refused (a loop, or a way to reach our services with our name). */
  readHost(v: unknown): string {
    const host = normalizeDomain(typeof v === "string" ? v.trim().replace(/^https:\/\//i, "").replace(/\/$/, "") : v);
    if (host !== this.#o.localHost && this.#own.some((o) => host === o || host.endsWith(`.${o}`))) throw new ApiError("sell_host_own", { host });
    return host;
  }

  /** Does the host name this account right now? Throws what's wrong. */
  async #proof(account: string, host: string, how: Proof): Promise<void> {
    if (host === this.#o.localHost) return;
    if (how === "file") {
      const f = await fetchWellKnown(host, this.#o.fetchFile);
      if (f.account !== account) throw new ApiError("sell_proof_missing", { host });
      return;
    }
    // On shared hosting the DNS belongs to the hosting company, not to its customer
    if (onSharedHosting(host)) throw new ApiError("sell_proof_shared", { host });
    const { name, value } = SellService.dnsRecord(host, account);
    const records = await this.#o.resolveTxt(name).catch(() => [] as string[][]);
    if (!records.some((parts) => parts.join("").trim() === value)) throw new ApiError("sell_proof_missing", { host });
  }

  async prove(account: string, rawHost: unknown, how: unknown) {
    const host = this.readHost(rawHost);
    if (how !== "file" && how !== "dns") throw new ApiError("bad_request", { detail: "how must be file or dns" });
    if (this.store.hostTaken(host, account)) throw new ApiError("sell_host_taken", { host }, 409);
    await this.#proof(account, host, how);
    this.store.setProven(account, host, how, this.#now());
    this.#log(`sell: ${host} proven by ${how} ← account ${account}`);
    // Checked by hand after the proof was missing: no need to wait for the daily round
    const a = this.store.get(account);
    if (a && a.listing.host === host && a.suspended !== "restricted") this.store.put({ ...a, proof: how, provenAt: this.#now(), checkedAt: this.#now(), failCount: 0, suspended: null });
    return { host, how };
  }

  #provenHow(account: string, host: string): Proof {
    const p = this.store.proven(account).find((x) => x.host === host);
    if (!p) throw new ApiError("sell_not_proven", { host });
    return p.proof;
  }

  /** One call as the proxy would make it, with the example inputs. Throws what's wrong in the seller's words. */
  async #call(host: string, r: Pick<SellRoute, "path" | "upstreamPath" | "params">, place: SecretPlace, secret: string): Promise<TestAnswer> {
    const path = r.path || r.upstreamPath;
    const query = r.params.filter((p) => p.example).map((p) => [p.name, p.example] as [string, string]);
    const a = await callUpstream(this.#o.upstream, { host, path: r.upstreamPath, query, place, secret });
    if (a.kind === "client_error") throw new ApiError("sell_test_status", { path, status: a.status });
    if (a.kind === "failed") {
      if (a.why === "timeout") throw new ApiError("sell_test_timeout", { path });
      if (a.why === "unreachable") throw new ApiError("sell_test_unreachable", { path });
      if (a.why === "too_large") throw new ApiError("sell_test_large", { path });
      if (a.why === "not_json") throw new ApiError("sell_test_json", { path });
      if (a.why === "secret_in_answer") throw new ApiError("sell_test_leak", { path });
      throw new ApiError("sell_test_status", { path, status: a.upstreamStatus ?? 0 });
    }
    // The same call with a wrong key: an API that answers anyway can be used by everyone who learns its address
    const without = await callUpstream(this.#o.upstream, { host, path: r.upstreamPath, query, place, secret: `allotr-test-${randomBytes(12).toString("hex")}` });
    return { status: "ok", sample: a.body.slice(0, SAMPLE), open: without.kind === "ok" };
  }

  /** The "Test call" button: only for an address the account has proven, with a key that isn't kept. */
  async test(account: string, b: Record<string, unknown>): Promise<TestAnswer> {
    const host = this.readHost(b.host);
    this.#provenHow(account, host);
    const place = readPlace(b.place);
    const secret = readSecret(b.secret);
    const params = Array.isArray(b.params) ? (b.params as { name?: unknown; example?: unknown }[]).slice(0, 10) : [];
    return this.#call(host, {
      path: "", upstreamPath: readUpstreamPath(b.upstreamPath),
      params: params.map((p) => ({ name: String(p?.name ?? "").slice(0, 40), description: "", required: false, example: String(p?.example ?? "").slice(0, 256) })).filter((p) => p.name),
    }, place, secret);
  }

  /**
   * Everything about a new or changed listing that can be checked before the seller signs. `needsSecret`: a stored key can't be
   * reused for what changed, because its sealed copies are bound to the old address, endpoint or place.
   */
  prepare(account: string, raw: unknown): { listing: Listing; cur: SellApi | undefined; needsSecret: boolean; digest: Hex } {
    const listing = readListing(raw, this.readHost((raw as { host?: unknown } | null)?.host));
    const cur = this.store.get(account);
    if (cur?.review === "stopped") throw new ApiError("sell_stopped", {}, 403);
    this.#provenHow(account, listing.host);
    if (this.store.hostTaken(listing.host, account)) throw new ApiError("sell_host_taken", { host: listing.host }, 409);
    const mine = this.store.slugOf(account);
    if (mine && mine !== listing.slug) throw new ApiError("sell_slug_fixed", { slug: mine });
    if (this.store.slugTaken(listing.slug, account)) throw new ApiError("sell_slug_taken", { slug: listing.slug }, 409);
    if (!this.billing.isPayToAllowed(account, listing.payTo)) throw new ApiError("sell_pay_to", { address: listing.payTo });
    const key = (l: Listing, r: SellRoute) => JSON.stringify([l.host, l.place.in, l.place.name, l.place.scheme ?? "", r.path, r.upstreamPath]);
    const kept = new Set(cur ? cur.listing.routes.filter((r) => cur.secrets[r.path]).map((r) => key(cur.listing, r)) : []);
    return { listing, cur, needsSecret: listing.routes.some((r) => !kept.has(key(listing, r))), digest: listingDigest(listing) };
  }

  #seal(a: { account: string; id: string; listing: Listing }, secret: string): Record<string, string> {
    return Object.fromEntries(a.listing.routes.map((r) => [
      r.path, seal(secret, this.#o.sealKey, secretContext({ account: a.account, api: a.id, host: a.listing.host, place: a.listing.place, path: r.path, upstreamPath: r.upstreamPath })),
    ]));
  }
  async #testAll(l: Listing, secret: string): Promise<Record<string, RouteWarning[]>> {
    const out: Record<string, RouteWarning[]> = {};
    for (const [i, a] of (await Promise.all(l.routes.map((r) => this.#call(l.host, r, l.place, secret)))).entries()) {
      const w: RouteWarning[] = [...(a.open ? ["open" as const] : []), ...(isUnlistable({ description: a.sample }) ? ["restricted_answer" as const] : [])];
      if (w.length) out[l.routes[i]!.path] = w;
    }
    return out;
  }
  /** The API's own facilitator key: its sales carry our share (billing/store.ts), and revoking it stops them at once. */
  #ensureKey(a: SellApi) {
    if (a.keyId && a.keySealed) return;
    const { key, secret } = this.billing.createKey(a.account, `Selling without code: ${a.listing.slug}`, { sell: true });
    a.keyId = key.id;
    a.keySealed = seal(secret, this.#o.sealKey, facilitatorKeyContext({ account: a.account, api: a.id }));
  }
  #dropKey(a: SellApi) {
    if (a.keyId) this.billing.revokeKey(a.account, a.keyId);
    a.keyId = a.keySealed = null;
  }

  /**
   * Publishes a listing. `use` marks the seller's signature as used and is called after the slow checks, right before writing,
   * with no await in between: a failed test call doesn't cost the seller another signature.
   */
  async publish(account: string, raw: unknown, rawSecret: unknown, use: () => void, signed: string): Promise<SellApi> {
    const before = this.prepare(account, raw);
    const secret = rawSecret === undefined || rawSecret === "" ? undefined : readSecret(rawSecret);
    if (before.needsSecret && !secret) throw new ApiError("sell_secret_needed");
    const how = this.#provenHow(account, before.listing.host);
    await this.#proof(account, before.listing.host, how); // still theirs today
    const warnings = secret ? await this.#testAll(before.listing, secret) : undefined;

    // From here on nothing waits: the state is read again and written in one step
    const { listing, cur, needsSecret } = this.prepare(account, raw);
    if (needsSecret && !secret) throw new ApiError("sell_secret_needed");
    use();
    const now = this.#now();
    // The admin saw these words and this address; a new price is the seller's own business
    const samePrices = cur && listingDigest({ ...listing, routes: listing.routes.map((r) => ({ ...r, price: cur.listing.routes.find((x) => x.path === r.path)?.price ?? r.price })) });
    const unchanged = !!cur && samePrices === listingDigest(cur.listing) && Object.keys(warnings ?? {}).length === 0;
    const a: SellApi = {
      id: cur?.id ?? `api_${randomBytes(8).toString("hex")}`, account, listing, proof: how, provenAt: now, checkedAt: now, failCount: 0, suspended: null,
      review: unchanged ? cur!.review : "pending", reviewNote: null, reviewedAt: cur?.reviewedAt ?? null, paused: cur?.paused ?? false,
      keyId: cur?.keyId ?? null, keySealed: cur?.keySealed ?? null, secrets: {}, warnings: {},
      problem: null, problemAt: null, createdAt: cur?.createdAt ?? now, publishedAt: now,
    };
    const paths = new Set(listing.routes.map((r) => r.path));
    const only = <T>(m: Record<string, T>) => Object.fromEntries(Object.entries(m).filter(([p]) => paths.has(p)));
    a.secrets = secret ? this.#seal(a, secret) : only(cur!.secrets);
    a.warnings = warnings ?? only(cur!.warnings);
    this.#ensureKey(a);
    this.store.takeSlug(listing.slug, account);
    this.store.put(a, signed);
    this.#log(`sell: ${a.id} (${listing.slug}, ${listing.host}) published ← account ${account}, ${a.review}`);
    if (a.review === "pending" && cur?.review !== "pending")
      this.#o.notifyAdmins?.(`Allotr: ${listing.slug} wants to sell its API`, `${listing.name} (${listing.host}) published ${listing.routes.length} endpoint(s) for selling without code. It sells only after you approve it in the panel's Admin page.`);
    return a;
  }

  #mine(account: string): SellApi {
    const a = this.store.get(account);
    if (!a) throw new ApiError("sell_state", {}, 409);
    return a;
  }

  /** A new price for one endpoint. Sales go on. */
  setPrice(account: string, path: unknown, price: unknown, use: () => void): SellApi {
    const a = this.#mine(account);
    if (a.review === "stopped") throw new ApiError("sell_stopped", {}, 403);
    const r = a.listing.routes.find((x) => x.path === path);
    if (!r) throw new ApiError("sell_state", {}, 409);
    r.price = readPrice(price);
    use();
    this.store.put(a);
    this.#log(`sell: ${a.id} ${r.path} now ${r.price} USDC`);
    return a;
  }

  /** A new key for the same address and endpoints. */
  async setSecret(account: string, rawSecret: unknown, use: () => void): Promise<SellApi> {
    const a = this.#mine(account);
    if (a.review === "stopped") throw new ApiError("sell_stopped", {}, 403);
    const secret = readSecret(rawSecret);
    const warnings = await this.#testAll(a.listing, secret);
    const cur = this.#mine(account);
    // Published again or stopped while we were testing: the key was tested for something else
    if (cur.id !== a.id || cur.review === "stopped" || cur.publishedAt !== a.publishedAt || listingDigest(cur.listing) !== listingDigest(a.listing)) throw new ApiError("sell_state", {}, 409);
    use();
    Object.assign(cur, { secrets: this.#seal(cur, secret), warnings, problem: null, problemAt: null });
    this.store.put(cur);
    this.#log(`sell: ${cur.id} has a new key`);
    return cur;
  }

  /** The seller's own switch. Always possible, also for an API an admin stopped (it stays stopped). */
  setSelling(account: string, selling: boolean, use: () => void): SellApi {
    const a = this.#mine(account);
    if (selling && a.listing.routes.some((r) => !a.secrets[r.path])) throw new ApiError("sell_secret_needed");
    use();
    a.paused = !selling;
    this.store.put(a);
    this.#log(`sell: ${a.id} ${selling ? "resumed" : "paused"} by the seller`);
    return a;
  }

  /**
   * Removes the listing and its keys. The address name, the counters and the share's terms stay with the account. Of an API an
   * admin stopped only the keys go: deleting and publishing again isn't a way around the stop.
   */
  remove(account: string, use: () => void) {
    const a = this.#mine(account);
    use();
    this.#dropKey(a);
    if (a.review === "stopped") this.store.put({ ...a, secrets: {}, paused: true, keyId: null, keySealed: null });
    else this.store.remove(a.id);
    this.#log(`sell: ${a.id} (${a.listing.slug}) deleted by the seller`);
  }

  /** An admin's decision about the listing as it was shown to them (`digest`). `intro`: the lower share for the first months. */
  review(id: string, digest: string, action: "approve" | "stop", intro: boolean, note: string, use: () => void): SellApi {
    const a = this.store.byId(id);
    if (!a || listingDigest(a.listing) !== digest) throw new ApiError("sell_state", {}, 409);
    use();
    const was = a.review;
    a.review = action === "approve" ? "approved" : "stopped";
    a.reviewNote = note || null;
    a.reviewedAt = this.#now();
    if (action === "approve") {
      this.#ensureKey(a);
      this.billing.setSellIntro(a.account, intro); // counts only before the first sale
    } else this.#dropKey(a);
    this.store.put(a);
    this.#log(`sell: ${a.id} (${a.listing.slug}) ${was} → ${a.review}`);
    this.#o.notifySeller?.(a.account, action === "approve" ? `Allotr: ${a.listing.slug} is on sale` : `Allotr: sales of ${a.listing.slug} were stopped`, [
      action === "approve"
        ? `Your API is now sold at ${this.addressOf(a.listing.slug)}.${a.paused ? " You have paused it: turn selling on in the panel." : ""}`
        : `We stopped the sales of ${this.addressOf(a.listing.slug)}. Buyers aren't charged. If you think this is a mistake, answer this email.`,
      ...(note ? [`Note: ${note}`] : []),
    ]);
    return a;
  }

  /** Daily: is the address still theirs, and is it still something we sell? Three failures in a row take it off sale; one success brings it back. */
  async recheckDue(limit = 20): Promise<void> {
    for (const a of this.store.due(this.#now() - RECHECK_SECONDS, limit)) await this.recheck(a.id);
  }
  async recheck(id: string): Promise<void> {
    const start = this.store.byId(id);
    if (!start || this.#checking.has(id)) return;
    this.#checking.add(id);
    try {
      const failed = await this.#proof(start.account, start.listing.host, start.proof).then(() => false, () => true);
      const a = this.store.byId(id);
      if (!a || a.checkedAt !== start.checkedAt || a.listing.host !== start.listing.host) return; // published again meanwhile
      const was = a.suspended;
      a.failCount = failed ? a.failCount + 1 : 0;
      a.suspended = isListingRestricted(a.listing) ? "restricted" : failed && (was === "proof" || a.failCount >= SUSPEND_AFTER_FAILURES) ? "proof" : null;
      if (!failed) a.provenAt = this.#now();
      // Someone else proved and published this address while it was off sale here
      if (was === "proof" && !a.suspended && this.store.hostTaken(a.listing.host, a.account)) a.suspended = "proof";
      a.checkedAt = this.#now();
      this.store.put(a);
      if (a.suspended && !was) {
        this.#log(`sell: ${a.id} (${a.listing.slug}) off sale: ${a.suspended}`);
        this.#o.notifySeller?.(a.account, `Allotr: ${a.listing.slug} is off sale`, [
          a.suspended === "proof"
            ? `The proof that ${a.listing.host} is yours couldn't be read for three days, so your API isn't sold at the moment. Put the file or the DNS record back; sales start again after the next daily check, or right away when you check it in the panel.`
            : "Your API's texts or address now fall under what can't be sold on Allotr (gambling, betting, prediction markets, adult content).",
        ]);
      } else if (!a.suspended && was) this.#log(`sell: ${a.id} (${a.listing.slug}) back on sale`);
    } finally {
      this.#checking.delete(id);
    }
  }

  /** What the proxy may sell. Everything secret in it is sealed. */
  feed(): { version: string; apis: FeedApi[] } {
    const apis: FeedApi[] = this.store.all().map((a) => {
      const l = a.listing;
      const complete = a.keySealed && l.routes.every((r) => a.secrets[r.path]);
      if (stateOf(a) !== "live" || !complete) return { slug: l.slug, state: "off" };
      return {
        slug: l.slug, state: "live", id: a.id, account: a.account, name: l.name, description: l.description, host: l.host, payTo: l.payTo, place: l.place,
        facilitatorKey: a.keySealed!, routes: l.routes.map((r) => ({ ...r, secret: a.secrets[r.path]! })),
      };
    });
    return { version: createHash("sha256").update(JSON.stringify(apis)).digest("hex").slice(0, 32), apis };
  }

  /** The proxy's report: counters, the last problem of each API. Checked field by field; a wrong row is skipped, not guessed at. */
  takeReport(b: Record<string, unknown>) {
    const instance = typeof b.instance === "string" && /^[\w-]{1,64}$/.test(b.instance) ? b.instance : undefined;
    if (!instance || !Array.isArray(b.rows)) throw new ApiError("bad_request", { detail: "instance and rows required" });
    const count = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
    const rows = (b.rows as Partial<UsageRow>[]).slice(0, 10_000).filter((r): r is UsageRow =>
      typeof r?.account === "string" && typeof r.api === "string" && /^api_[0-9a-f]{16}$/.test(r.api) && typeof r.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(r.day)
      && count(r.paidCalls) && count(r.unpaidAnswers) && typeof r.paidSum === "string" && /^\d{1,15}$/.test(r.paidSum));
    this.store.addUsage(instance, rows);
    for (const [id, p] of Object.entries((b.problems ?? {}) as Record<string, { why?: unknown; at?: unknown }>)) {
      const a = this.store.byId(id);
      if (!a || typeof p?.why !== "string" || !/^[a-z_]{1,32}(?::\d{3})?$/.test(p.why) || !count(p.at) || (p.at as number) <= Math.max(a.problemAt ?? 0, a.publishedAt)) continue;
      Object.assign(a, { problem: p.why, problemAt: p.at });
      this.store.put(a);
    }
    for (const line of Array.isArray(b.alerts) ? b.alerts.slice(0, 20) : []) if (typeof line === "string") console.error(`!!! sell proxy: ${line.replace(/^!+\s*/, "").slice(0, 300)}`);
  }

  /** What the seller pays per sale right now, for the panel. */
  terms(account: string) {
    const t = this.billing.sellTerms(account);
    return { bps: this.billing.sellRate(account, this.feePolicy), fullBps: this.feePolicy.bps, introBps: this.feePolicy.introBps, introDays: this.feePolicy.introDays, intro: t?.intro ?? false, firstSaleAt: t?.firstSaleAt ?? null, introUntil: t?.introUntil ?? null };
  }
}
