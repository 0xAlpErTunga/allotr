// Selling without code, the panel service's side: what sellers have published, the proof that the API's address is theirs, the
// review by an admin, and the list the sell proxy (apps/sell-proxy) works from. HTTP and wallet signatures: sell-panel.ts.
//
// The seller's API key passes through here once: it is checked with a test call and sealed for the proxy. This service holds
// only the sealing (public) key, so nothing it stores, and nobody who holds a panel session, can read a key back. Each sealed
// copy opens only for the same account, API, host, endpoint and place in the request (seal.ts): moving a key to another
// address needs the key itself.
//
// An API is sold while all of this is true: approved by an admin, not paused by the seller, and its address still proven.
// Publishing a change (other than a price) sends it back to the admin. Whatever ends one of the three takes effect in the
// facilitator at once, because the API's own facilitator key is revoked with it (`#settle`): a proxy that can't read the new list
// gets no payment verified, so it doesn't call the seller's API either. The routes leave our public catalog in the same step.

import { suggestRules, type AnswerRule } from "@allotrxyz/sell-proxy/rules";
import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Address, Hex } from "viem";
import { ApiError, capMap, isUnlistable, normalizeHost } from "@allotrxyz/shared";
import type { BillingStore, SellFeePolicy } from "@allotrxyz/facilitator-app/billing";
import {
  isListingRestricted, isTinyPrice, listingDigest, MAX_PARAMS, minPrice, readListing, readParams, readPlace, readPrice, readUpstreamPath, type Listing, type SecretPlace, type SellParam, type SellRoute,
} from "@allotrxyz/sell-proxy/listing";
import { containsSecret, readSecret } from "@allotrxyz/sell-proxy/leak";
import { isUrgent } from "@allotrxyz/sell-proxy/scan";
import { facilitatorKeyContext, seal, secretContext, type SealPublicKey } from "@allotrxyz/sell-proxy/seal";
import type { TryAnswer, TryRequest } from "@allotrxyz/sell-proxy/try";
import { exampleCall, methodOf } from "@allotrxyz/sell-proxy/inputs";
import { callUpstream, type UpstreamFetch } from "@allotrxyz/sell-proxy/upstream";
import { alikeText, type Alike } from "./lookalike-watch.ts";
import type { NotifyAdmins } from "./admin-mail.ts";
import { fetchWellKnown, normalizeDomain, RECHECK_SECONDS, SUSPEND_AFTER_FAILURES, type SellerEntry } from "./directory.ts";
import { onSharedHosting } from "./market.ts";

export type Proof = "file" | "dns";
export type Review = "pending" | "approved" | "stopped";
/** What the seller and the admin should know about an endpoint: its API answers without the key, or its test answer mentions what we don't sell. */
export type RouteWarning = "open" | "restricted_answer";

export type SellApi = {
  id: string; account: string; listing: Listing; proof: Proof; provenAt: number; checkedAt: number; failCount: number;
  checkAt: number; goneAt: number | null; // when the address is looked at next; since when it answers without the proof (not suspended for that yet)
  suspended: "proof" | "restricted" | null; review: Review; reviewNote: string | null; reviewedAt: number | null; paused: boolean;
  keyId: string | null; keySealed: string | null; secrets: Record<string, string>; warnings: Record<string, RouteWarning[]>;
  problem: string | null; problemAt: number | null; createdAt: number; publishedAt: number;
};
export type SellState = "live" | "paused" | "pending" | "stopped" | "suspended";
export const stateOf = (a: SellApi): SellState =>
  a.review === "stopped" ? "stopped" : a.suspended ? "suspended" : a.review === "pending" ? "pending" : a.paused ? "paused" : "live";

export type UsageRow = { account: string; api: string; day: string; paidCalls: number; paidSum: string; unpaidAnswers: number };
/** A sold answer of this endpoint contained this word from our list of what can't be sold (the proxy's scan.ts). The answer itself is nowhere. */
export type Flag = { path: string; word: string; firstAt: number; lastAt: number };
/** What an admin's page showed when they decided. */
export type SeenFlag = Pick<Flag, "path" | "word" | "lastAt">;
export type MonthRow = { month: string; calls: number; sum: string; unpaid: number };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sell_apis (
  id TEXT PRIMARY KEY, account TEXT NOT NULL UNIQUE, host TEXT NOT NULL, listing TEXT NOT NULL, proof TEXT NOT NULL,
  proven_at INTEGER NOT NULL, checked_at INTEGER NOT NULL, fail_count INTEGER NOT NULL DEFAULT 0, check_at INTEGER NOT NULL, gone_at INTEGER, suspended TEXT,
  review TEXT NOT NULL, review_note TEXT, reviewed_at INTEGER, paused INTEGER NOT NULL DEFAULT 0,
  key_id TEXT, key_sealed TEXT, secrets TEXT NOT NULL, warnings TEXT NOT NULL DEFAULT '{}', signed TEXT NOT NULL,
  problem TEXT, problem_at INTEGER, created_at INTEGER NOT NULL, published_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sell_apis_host ON sell_apis (host);
CREATE INDEX IF NOT EXISTS sell_apis_check ON sell_apis (check_at);
CREATE TABLE IF NOT EXISTS sell_hosts (account TEXT NOT NULL, host TEXT NOT NULL, proof TEXT NOT NULL, proven_at INTEGER NOT NULL, PRIMARY KEY (account, host));
CREATE TABLE IF NOT EXISTS sell_slugs (slug TEXT PRIMARY KEY, account TEXT);
CREATE TABLE IF NOT EXISTS sell_past (kind TEXT NOT NULL, hash TEXT NOT NULL, stopped_at INTEGER, intro_at INTEGER, kept_at INTEGER NOT NULL, PRIMARY KEY (kind, hash));
CREATE TABLE IF NOT EXISTS sell_flags (api TEXT NOT NULL, path TEXT NOT NULL, word TEXT NOT NULL, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, PRIMARY KEY (api, path, word));
CREATE TABLE IF NOT EXISTS sell_holds (api TEXT PRIMARY KEY, held_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sell_usage (
  account TEXT NOT NULL, api TEXT NOT NULL, day TEXT NOT NULL, instance TEXT NOT NULL,
  paid_calls INTEGER NOT NULL, paid_sum INTEGER NOT NULL, unpaid_answers INTEGER NOT NULL, PRIMARY KEY (account, api, day, instance)
);
`;

type Row = {
  id: string; account: string; listing: string; proof: string; proven_at: number; checked_at: number; fail_count: number; check_at: number; gone_at: number | null; suspended: string | null; review: string;
  review_note: string | null; reviewed_at: number | null; paused: number; key_id: string | null; key_sealed: string | null; secrets: string; warnings: string;
  problem: string | null; problem_at: number | null; created_at: number; published_at: number;
};

/** Tables in the panel's database. A row is read, changed and written in one go (no await in between: see SellService). */
export class SellStore {
  readonly #db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.#db = db;
    db.exec(SCHEMA);
    db.exec("INSERT OR IGNORE INTO sell_slugs (slug, account) SELECT json_extract(listing, '$.slug'), account FROM sell_apis WHERE review = 'approved'"); // an older version may have approved one without taking its name
  }

  #read(r: Row | undefined): SellApi | undefined {
    return r && {
      id: r.id, account: r.account, listing: JSON.parse(r.listing) as Listing, proof: r.proof as Proof, provenAt: r.proven_at, checkedAt: r.checked_at, failCount: r.fail_count, checkAt: r.check_at, goneAt: r.gone_at,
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
  due(now: number, limit: number): SellApi[] {
    return (this.#db.prepare("SELECT * FROM sell_apis WHERE check_at <= ? AND review != 'stopped' ORDER BY check_at LIMIT ?").all(now, limit) as Row[]).map((r) => this.#read(r)!);
  }
  /** `signed`: what the seller last signed for this listing (message and signature), kept as the record of their statement. */
  put(a: SellApi, signed?: string) {
    this.#db.prepare(
      `INSERT INTO sell_apis (id, account, host, listing, proof, proven_at, checked_at, fail_count, check_at, gone_at, suspended, review, review_note, reviewed_at, paused, key_id, key_sealed, secrets, warnings, signed, problem, problem_at, created_at, published_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET host = excluded.host, listing = excluded.listing, proof = excluded.proof, proven_at = excluded.proven_at, checked_at = excluded.checked_at,
         fail_count = excluded.fail_count, check_at = excluded.check_at, gone_at = excluded.gone_at, suspended = excluded.suspended, review = excluded.review, review_note = excluded.review_note, reviewed_at = excluded.reviewed_at,
         paused = excluded.paused, key_id = excluded.key_id, key_sealed = excluded.key_sealed, secrets = excluded.secrets, warnings = excluded.warnings,
         signed = CASE WHEN excluded.signed = '' THEN signed ELSE excluded.signed END, problem = excluded.problem, problem_at = excluded.problem_at, published_at = excluded.published_at`,
    ).run(a.id, a.account, a.listing.host, JSON.stringify(a.listing), a.proof, a.provenAt, a.checkedAt, a.failCount, a.checkAt, a.goneAt, a.suspended, a.review, a.reviewNote, a.reviewedAt, a.paused ? 1 : 0,
      a.keyId, a.keySealed, JSON.stringify(a.secrets), JSON.stringify(a.warnings), signed ?? "", a.problem, a.problemAt, a.createdAt, a.publishedAt);
  }
  remove(id: string) {
    this.#db.prepare("DELETE FROM sell_apis WHERE id = ?").run(id);
    this.#db.prepare("DELETE FROM sell_flags WHERE api = ?").run(id);
  }
  /** Since when an admin has it on hold; null when a decision was made since, or never. */
  heldAt(id: string): number | null {
    return (this.#db.prepare("SELECT held_at FROM sell_holds WHERE api = ?").get(id) as { held_at: number } | undefined)?.held_at ?? null;
  }
  setHeld(id: string, at: number | null) {
    if (at === null) this.#db.prepare("DELETE FROM sell_holds WHERE api = ?").run(id);
    else this.#db.prepare("INSERT OR REPLACE INTO sell_holds (api, held_at) VALUES (?, ?)").run(id, at);
  }

  flags(api: string): Flag[] {
    return (this.#db.prepare("SELECT path, word, first_at, last_at FROM sell_flags WHERE api = ? ORDER BY last_at DESC, path, word").all(api) as { path: string; word: string; first_at: number; last_at: number }[])
      .map((r) => ({ path: r.path, word: r.word, firstAt: r.first_at, lastAt: r.last_at }));
  }
  /** True when this endpoint and word weren't known yet. */
  addFlag(api: string, path: string, word: string, at: number, now: number): boolean {
    if (this.#db.prepare("UPDATE sell_flags SET last_at = MAX(last_at, ?) WHERE api = ? AND path = ? AND word = ?").run(at, api, path, word).changes) return false;
    this.#db.prepare("INSERT INTO sell_flags (api, path, word, first_at, last_at) VALUES (?, ?, ?, ?, ?)").run(api, path, word, now, at);
    return true;
  }

  /** An admin looked at these and approved. A word sold again since they saw it stays; one that comes up later is new again. */
  clearFlags(api: string, seen: SeenFlag[]): string[] {
    const q = this.#db.prepare("DELETE FROM sell_flags WHERE api = ? AND path = ? AND word = ? AND last_at <= ?");
    return seen.filter((f) => q.run(api, f.path, f.word, f.lastAt).changes).map((f) => `${f.path}: "${f.word}"`);
  }

  keepPast(l: Pick<Listing, "host" | "payTo">, p: Past, now: number) {
    keepPast(this.#db, l, p, now);
  }
  /** What is known of this host or this payment address from before (a deleted listing or account). */
  past(l: Pick<Listing, "host" | "payTo">): Past | null {
    const rows = (["host", "pay_to"] as const).flatMap((kind) =>
      this.#db.prepare("SELECT stopped_at, intro_at FROM sell_past WHERE kind = ? AND hash = ?").all(kind, pastHash(kind, kind === "host" ? l.host : l.payTo)) as { stopped_at: number | null; intro_at: number | null }[]);
    const latest = (k: "stopped_at" | "intro_at") => rows.reduce<number | null>((m, r) => (r[k] !== null && (m === null || r[k]! > m) ? r[k] : m), null);
    return rows.length ? { stoppedAt: latest("stopped_at"), introAt: latest("intro_at") } : null;
  }
  prunePast(before: number) {
    this.#db.prepare("DELETE FROM sell_past WHERE kept_at < ?").run(before);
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

  /**
   * An address name belongs for good to the account that was approved with it: buyers keep it, so nobody else may take it over later. Until
   * then nobody has bought there: the name is only held by the listing that waits, and free again when that is deleted or turned down.
   */
  slugOf(account: string): string | undefined {
    return (this.#db.prepare("SELECT slug FROM sell_slugs WHERE account = ?").get(account) as { slug: string } | undefined)?.slug;
  }
  slugOwner(slug: string): string | undefined {
    return (this.#db.prepare("SELECT account FROM sell_slugs WHERE slug = ?").get(slug) as { account: string | null } | undefined)?.account ?? undefined;
  }
  slugTaken(slug: string, account: string): boolean {
    const r = this.#db.prepare("SELECT account FROM sell_slugs WHERE slug = ?").get(slug) as { account: string | null } | undefined;
    if (r) return r.account !== account;
    return !!this.#db.prepare("SELECT 1 FROM sell_apis WHERE account != ? AND review != 'stopped' AND json_extract(listing, '$.slug') = ?").get(account, slug);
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

/**
 * What stays known of an API after its listing or its account is deleted, so that neither an admin's stop nor the introductory rate
 * starts over with a new account: for the API's host and for its payment address, each as a hash, when an admin stopped it (or put it on
 * hold, if that was never decided) and when its introductory rate began. Nothing says whose it was. Kept for `KEEP_PAST_DAYS` after the last deletion.
 */
export type Past = { stoppedAt: number | null; introAt: number | null };
export const KEEP_PAST_DAYS = 730;
const pastHash = (kind: "host" | "pay_to", v: string) => createHash("sha256").update(`allotr sell past|${kind}|${v.toLowerCase()}`).digest("hex");
function keepPast(db: DatabaseSync, l: Pick<Listing, "host" | "payTo">, p: Past, now: number) {
  if (p.stoppedAt === null && p.introAt === null) return; // nothing worth keeping
  for (const [kind, v] of [["host", l.host], ["pay_to", l.payTo]] as const)
    db.prepare(
      `INSERT INTO sell_past (kind, hash, stopped_at, intro_at, kept_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT DO UPDATE SET stopped_at = COALESCE(excluded.stopped_at, stopped_at), intro_at = COALESCE(intro_at, excluded.intro_at), kept_at = excluded.kept_at`,
    ).run(kind, pastHash(kind, v), p.stoppedAt, p.introAt, now);
}

/** Account deletion (sqlite.ts, in its transaction, before the share's terms go): the listing and the keys go, the address name of an approved API stays taken, the counters stay anonymous, and `Past`. */
export function deleteSellAccount(db: DatabaseSync, account: string, tomb: string, now: number) {
  const a = db.prepare("SELECT listing, review, reviewed_at, (SELECT held_at FROM sell_holds WHERE api = id) AS held_at FROM sell_apis WHERE account = ?").get(account) as
    { listing: string; review: string; reviewed_at: number | null; held_at: number | null } | undefined;
  if (a) {
    const has = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fac_sell_terms'").get();
    const t = has ? (db.prepare("SELECT first_sale_at FROM fac_sell_terms WHERE account = ? AND intro = 1").get(account) as { first_sale_at: number | null } | undefined) : undefined;
    keepPast(db, JSON.parse(a.listing) as Listing, { stoppedAt: a.review === "stopped" ? (a.reviewed_at ?? now) : a.held_at, introAt: t?.first_sale_at ?? null }, now);
  }
  db.prepare("DELETE FROM sell_flags WHERE api IN (SELECT id FROM sell_apis WHERE account = ?)").run(account);
  db.prepare("DELETE FROM sell_holds WHERE api IN (SELECT id FROM sell_apis WHERE account = ?)").run(account);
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
  largestSaleShare?: (account: string) => Promise<bigint>; // what the fee grant can pay for one sale right now (the facilitator's credit check)
  catalog?: { takeDown(account: string, origin: string): void; bringBack(account: string, origin: string, inSeconds: number): void }; // our public catalog (the facilitator's discovery index)
  /** Prices below 0.01 USDC, payable through Circle Gateway too (SELL_GATEWAY=1). `isSmartWallet`: can't bring money back from there. */
  gateway?: { isSmartWallet: (a: Address) => Promise<boolean> };
  ownHosts: string[]; // our own domains, and everything under them
  localHost?: string; // SELL_LOCAL_UPSTREAM's host: needs no proof (local runs only)
  now?: () => number;
  log?: (line: string) => void;
  notifyAdmins?: NotifyAdmins;
  cameBack?: (s: { account: string; host: string; payTo: string }) => void; // a closed seller who tried it again here
  alikes?: () => (a: { host: string; account: string; address: string }) => Alike | undefined; // the known seller an address name resembles (lookalike-watch.ts)
  tryOut?: (r: TryRequest) => Promise<TryAnswer>; // the proxy calls an endpoint with its stored key, for an admin (the proxy's try.ts)
  notifySeller?: (account: string, subject: string, paragraphs: string[]) => void;
};

export type TestAnswer = { status: "ok"; sample: string; open: boolean; rules: AnswerRule[] }; // rules: what this answer keeps, proposed to the seller
const SAMPLE = 2_000;
// Test calls run in the panel service itself, for accounts nobody has approved yet: few at a time and a minute, over all accounts. Approved
// sellers have places of their own: one who has to replace a key that got out doesn't wait behind strangers with slow APIs.
type Turns = { atOnce: number; perMinute: number; running: number; of: Map<string, number>; waiting: { account: string; go: () => void }[]; runningOf: Set<string>; window: { start: number; count: number } }; // of: account → running and waiting
const turns = (atOnce: number, perMinute: number): Turns => ({ atOnce, perMinute, running: 0, of: new Map(), waiting: [], runningOf: new Set(), window: { start: 0, count: 0 } });
const TESTS_WAITING = 10;
const TESTS_PER_ACCOUNT = 2; // one running, one waiting

// How long until the address is looked at again. A page without the proof can be a deploy or a maintenance page, so it gets a second
// look before anything stops; an API that is off sale is looked at often, because every hour of it costs its seller sales.
const LOOK_AGAIN_SECONDS = 600;
const ASK_AGAIN_SECONDS = 86_400;
const ASKS_A_DAY = 40; // emails about new listings, over all accounts: sign-in codes go out through the same service
const FLAGS_KEPT = 50; // per API
const FLAG_MAIL_SECONDS = 86_400; // at most one email a day per API
const URGENT_MAIL_SECONDS = 6 * 3600; // sexual abuse of children: again while it goes on and nobody has put the sales on hold
const SUSPENDED_RECHECK_SECONDS = 3600;

/** What the seller has to look at when a test call fails: the key, the inputs, the address, or something else. */
const testError = (status: number | undefined) =>
  status === 401 || status === 403 ? "sell_test_key" : status === 400 || status === 422 ? "sell_test_input" : status === 404 ? "sell_test_missing" : "sell_test_status";

/** The proof couldn't be looked up (as opposed to: we looked, and it isn't there). Only this gets more tries. */
class ProofUnreachable extends ApiError {}
/** The host names someone else: a clear answer, no second look needed. */
class ProofElsewhere extends ApiError {}
/** The host answered and what it said isn't our file. A refusal to talk to us (401, 403, 429) or a broken server says nothing about the owner. */
const isGone = (e: unknown): boolean => {
  if (!(e instanceof ApiError) || e instanceof ProofUnreachable) return false;
  if (e.code === "file_unreachable") return /too large/i.test(String(e.params.detail)); // it answered with a whole page
  const status = e.code === "file_http" ? Number(e.params.status) : 0;
  return !(status >= 500 || [401, 403, 408, 425, 429].includes(status));
};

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
  readonly #turns = { newcomers: turns(2, 60), sellers: turns(1, 30) };
  #round: Promise<void> | undefined;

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

  /** The account's address name; `kept`: theirs for good (an approval), otherwise only while the listing is there. */
  nameOf(account: string): { slug: string; kept: boolean } | undefined {
    const slug = this.store.slugOf(account), waiting = this.store.get(account)?.listing.slug;
    return slug ? { slug, kept: true } : waiting ? { slug: waiting, kept: false } : undefined;
  }
  /** An API that was turned down before it was ever approved keeps its row, not its name: someone else may be selling under it. */
  #hasName(a: SellApi): boolean {
    const owner = this.store.slugOwner(a.listing.slug);
    return owner ? owner === a.account : a.review !== "stopped";
  }
  get gateway(): boolean {
    return !!this.#o.gateway;
  }
  /** The lowest price, in µUSDC. */
  get minPrice(): bigint {
    return minPrice(!!this.#o.gateway);
  }
  /** What a buyer pays through Circle waits there for the payTo wallet's signature, which a contract can't give: it would be stuck. */
  async checkTiny(payTo: Address, prices: string[]): Promise<void> {
    if (this.#o.gateway && prices.some(isTinyPrice) && (await this.#o.gateway.isSmartWallet(payTo))) throw new ApiError("sell_price_wallet", { address: payTo });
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
      if (f.account !== account) throw new ProofElsewhere("sell_proof_missing", { host });
      return;
    }
    // On shared hosting the DNS belongs to the hosting company, not to its customer
    if (onSharedHosting(host)) throw new ApiError("sell_proof_shared", { host });
    const { name, value } = SellService.dnsRecord(host, account);
    const records = await this.#o.resolveTxt(name).catch((e: { code?: string }) => {
      if (e.code === "ENOTFOUND" || e.code === "ENODATA") return [] as string[][]; // the name server says: no such record
      throw new ProofUnreachable("sell_proof_missing", { host });
    });
    const said = records.map((parts) => parts.join("").trim());
    if (said.includes(value)) return;
    throw new (said.some((s) => s.startsWith("allotr-account=")) ? ProofElsewhere : ApiError)("sell_proof_missing", { host });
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
    if (a && a.listing.host === host && a.suspended !== "restricted") {
      const was = stateOf(a);
      Object.assign(a, { proof: how, provenAt: this.#now(), checkedAt: this.#now(), failCount: 0, checkAt: this.#now() + RECHECK_SECONDS, goneAt: null, suspended: null });
      this.#settle(a, was);
      this.store.put(a);
    }
    return { host, how };
  }

  #provenHow(account: string, host: string): Proof {
    const p = this.store.proven(account).find((x) => x.host === host);
    if (!p) throw new ApiError("sell_not_proven", { host });
    return p.proof;
  }

  /** Holds a test back until one of the few places is free. An account has one at a time and one waiting, so it can't take the places of the others. */
  async #tested<T>(account: string, work: () => Promise<T>): Promise<T> {
    const now = this.#now();
    const t = this.store.get(account)?.review === "approved" ? this.#turns.sellers : this.#turns.newcomers;
    if (now - t.window.start >= 60) t.window = { start: now, count: 0 };
    const mine = t.of.get(account) ?? 0;
    const full = t.running >= t.atOnce || t.runningOf.has(account);
    if (mine >= TESTS_PER_ACCOUNT || t.window.count >= t.perMinute || (full && t.waiting.length >= TESTS_WAITING)) throw new ApiError("rate_limited", {}, 429);
    t.window.count++;
    t.of.set(account, mine + 1);
    const enter = () => void (t.running++, t.runningOf.add(account));
    if (full) await new Promise<void>((r) => t.waiting.push({ account, go: () => (enter(), r()) })); // whoever leaves lets the next one in, in one step
    else enter();
    try {
      return await work();
    } finally {
      t.running--;
      t.runningOf.delete(account);
      const left = t.of.get(account)! - 1;
      if (left) t.of.set(account, left);
      else t.of.delete(account);
      for (let i = 0; i < t.waiting.length && t.running < t.atOnce; )
        if (t.runningOf.has(t.waiting[i]!.account)) i++;
        else t.waiting.splice(i, 1)[0]!.go();
    }
  }

  /** One call as the proxy would make it, with the example inputs. Throws what's wrong in the seller's words. */
  #call(account: string, host: string, r: Pick<SellRoute, "method" | "path" | "upstreamPath" | "params" | "rules">, place: SecretPlace, secret: string): Promise<TestAnswer> {
    return this.#tested(account, () => this.#callNow(host, r, place, secret));
  }
  async #callNow(host: string, r: Pick<SellRoute, "method" | "path" | "upstreamPath" | "params" | "rules">, place: SecretPlace, secret: string): Promise<TestAnswer> {
    const path = r.path || r.upstreamPath;
    const now = Math.floor(Date.now() / 1000); // the API's clock, not a test's
    const asked = exampleCall(r);
    const a = await callUpstream(this.#o.upstream, { host, path: r.upstreamPath, ...asked, place, secret, ...(r.rules ? { rules: r.rules } : {}), now });
    if (a.kind === "client_error") throw new ApiError(testError(a.status), { path, status: a.status });
    if (a.kind === "failed") {
      if (a.why === "timeout") throw new ApiError("sell_test_timeout", { path });
      if (a.why === "unreachable") throw new ApiError("sell_test_unreachable", { path });
      if (a.why === "too_large") throw new ApiError("sell_test_large", { path });
      if (a.why === "not_json") throw new ApiError("sell_test_json", { path });
      if (a.why === "secret_in_answer") throw new ApiError("sell_test_leak", { path });
      if (a.why === "empty") throw new ApiError("sell_test_empty", { path });
      if (a.why === "error_only") throw new ApiError("sell_test_error_only", { path });
      if (a.rule) throw new ApiError("sell_test_rules", { path, field: a.rule.at });
      throw new ApiError(testError(a.upstreamStatus), { path, status: a.upstreamStatus ?? 0 });
    }
    // The same call with a wrong key: an API that answers anyway can be used by everyone who learns its address
    const without = await callUpstream(this.#o.upstream, { host, path: r.upstreamPath, ...asked, place, secret: `allotr-test-${randomBytes(12).toString("hex")}` });
    const answer = JSON.parse(new TextDecoder().decode(a.body)) as unknown; // callUpstream lets nothing but JSON through
    return { status: "ok", rules: suggestRules([{ inputs: asked.query, answer }], now), sample: new TextDecoder().decode(a.body.subarray(0, SAMPLE * 2)).slice(0, SAMPLE), open: without.kind === "ok" || (without.kind === "failed" && without.why === "secret_in_answer") };
  }

  /** The "Test call" button: only for an address the account has proven, with a key that isn't kept. */
  async test(account: string, b: Record<string, unknown>): Promise<TestAnswer> {
    const host = this.readHost(b.host);
    this.#provenHow(account, host);
    const place = readPlace(b.place);
    const secret = readSecret(b.secret);
    const upstreamPath = readUpstreamPath(b.upstreamPath);
    const params = Array.isArray(b.params) ? (b.params as Partial<SellParam>[]).slice(0, MAX_PARAMS) : [];
    if (b.method === "POST") {
      const inputs = readParams(params.filter((p) => p?.name).map((p) => ({ name: p.name, example: p.example, type: p.type, fixed: p.fixed })), place, true);
      this.#noKeyIn(inputs, secret);
      return this.#call(account, host, { method: "POST", path: "", upstreamPath, params: inputs }, place, secret);
    }
    return this.#call(account, host, {
      path: "", upstreamPath,
      params: params.map((p) => ({ name: String(p?.name ?? "").slice(0, 40), description: "", required: false, example: String(p?.example ?? "").slice(0, 256) })).filter((p) => p.name),
    }, place, secret);
  }

  /**
   * Everything about a new or changed listing that can be checked before the seller signs. `needsSecret`: a stored key can't be
   * reused for what changed, because its sealed copies are bound to the old address, endpoint, method or place.
   */
  prepare(account: string, raw: unknown): { listing: Listing; cur: SellApi | undefined; needsSecret: boolean; digest: Hex } {
    const listing = readListing(raw, this.readHost((raw as { host?: unknown } | null)?.host), this.minPrice);
    const cur = this.store.get(account);
    if (cur?.review === "stopped") throw new ApiError("sell_stopped", {}, 403);
    this.#provenHow(account, listing.host);
    if (this.store.hostTaken(listing.host, account)) throw new ApiError("sell_host_taken", { host: listing.host }, 409);
    const mine = this.nameOf(account)?.slug;
    if (mine && mine !== listing.slug) throw new ApiError("sell_slug_fixed", { slug: mine });
    if (this.store.slugTaken(listing.slug, account)) throw new ApiError("sell_slug_taken", { slug: listing.slug }, 409);
    if (!this.billing.isPayToAllowed(account, listing.payTo)) throw new ApiError("sell_pay_to", { address: listing.payTo });
    // An admin closed Allotr to them (billing/blocks.ts). Site and address are proven theirs by now
    if (this.billing.blocks.blocked({ host: listing.host, payTo: listing.payTo, account })) {
      this.#o.cameBack?.({ account, host: listing.host, payTo: listing.payTo });
      throw new ApiError("seller_refused", {}, 403);
    }
    const key = (l: Listing, r: SellRoute) => JSON.stringify([l.host, l.place.in, l.place.name, l.place.scheme ?? "", r.path, r.upstreamPath, methodOf(r)]);
    const kept = new Set(cur ? cur.listing.routes.filter((r) => cur.secrets[r.path]).map((r) => key(cur.listing, r)) : []);
    return { listing, cur, needsSecret: listing.routes.some((r) => !kept.has(key(listing, r))), digest: listingDigest(listing) };
  }

  #seal(a: { account: string; id: string; listing: Listing }, secret: string): Record<string, string> {
    return Object.fromEntries(a.listing.routes.map((r) => [
      r.path, seal(secret, this.#o.sealKey, secretContext({ account: a.account, api: a.id, host: a.listing.host, place: a.listing.place, path: r.path, upstreamPath: r.upstreamPath, method: r.method })),
    ]));
  }
  /** The key belongs in its own field, where it is sealed. In an input, a fixed value or a text it would be stored readable, and buyers could see most of those. */
  #noKeyIn(written: unknown, secret: string) {
    if (containsSecret(new TextEncoder().encode(JSON.stringify(written)), secret)) throw new ApiError("sell_key_in_listing");
  }
  async #testAll(account: string, l: Listing, secret: string): Promise<Record<string, RouteWarning[]>> {
    const out: Record<string, RouteWarning[]> = {};
    this.#noKeyIn(l, secret);
    for (const r of l.routes) {
      const a = await this.#call(account, l.host, r, l.place, secret); // one after the other: each answer can be 1 MB
      const w: RouteWarning[] = [...(a.open ? ["open" as const] : []), ...(isUnlistable({ description: a.sample }) ? ["restricted_answer" as const] : [])];
      if (w.length) out[r.path] = w;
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
   * Brings the facilitator key and our public catalog in line with whether the API is on sale. Called with every change, before the row is written.
   */
  #settle(a: SellApi, was?: SellState) {
    const origin = new URL(this.addressOf(a.listing.slug)).origin;
    if (stateOf(a) === "live") {
      this.#ensureKey(a);
      if (was !== "live") this.#o.catalog?.bringBack(a.account, origin, 30); // the proxy reads its new list within seconds
    } else {
      this.#dropKey(a);
      this.#o.catalog?.takeDown(a.account, origin);
    }
  }
  /** What the past of a changed or deleted listing leaves behind (`Past`). */
  #keepPast(a: SellApi) {
    const t = this.billing.sellTerms(a.account);
    this.store.keepPast(a.listing, { stoppedAt: a.review === "stopped" ? (a.reviewedAt ?? this.#now()) : this.store.heldAt(a.id), introAt: (t?.intro && t.firstSaleAt) || null }, this.#now());
  }

  /**
   * Publishes a listing. `use` marks the seller's signature as used and is called after the slow checks, right before writing,
   * with no await in between: a failed test call doesn't cost the seller another signature.
   */
  async publish(account: string, raw: unknown, rawSecret: unknown, use: () => void, signed: string): Promise<SellApi> {
    const before = this.prepare(account, raw);
    const secret = rawSecret === undefined || rawSecret === "" ? undefined : readSecret(rawSecret);
    if (before.needsSecret && !secret) throw new ApiError("sell_secret_needed");
    await this.checkTiny(before.listing.payTo, before.listing.routes.map((r) => r.price));
    const how = this.#provenHow(account, before.listing.host);
    await this.#proof(account, before.listing.host, how); // still theirs today
    const warnings = secret ? await this.#testAll(account, before.listing, secret) : undefined;

    // From here on nothing waits: the state is read again and written in one step
    const { listing, cur, needsSecret } = this.prepare(account, raw);
    if (needsSecret && !secret) throw new ApiError("sell_secret_needed");
    use();
    const now = this.#now();
    // The admin saw these words and this address; a new price is the seller's own business
    const samePrices = cur && listingDigest({ ...listing, routes: listing.routes.map((r) => ({ ...r, price: cur.listing.routes.find((x) => x.path === r.path)?.price ?? r.price })) });
    const unchanged = !!cur && samePrices === listingDigest(cur.listing) && Object.keys(warnings ?? {}).length === 0;
    const a: SellApi = {
      id: cur?.id ?? `api_${randomBytes(8).toString("hex")}`, account, listing, proof: how, provenAt: now, checkedAt: now, failCount: 0, checkAt: now + RECHECK_SECONDS, goneAt: null, suspended: null,
      review: unchanged ? cur!.review : "pending", reviewNote: null, reviewedAt: cur?.reviewedAt ?? null, paused: cur?.paused ?? false,
      keyId: cur?.keyId ?? null, keySealed: cur?.keySealed ?? null, secrets: {}, warnings: {},
      problem: null, problemAt: null, createdAt: cur?.createdAt ?? now, publishedAt: now,
    };
    const paths = new Set(listing.routes.map((r) => r.path));
    const only = <T>(m: Record<string, T>) => Object.fromEntries(Object.entries(m).filter(([p]) => paths.has(p)));
    a.secrets = secret ? this.#seal(a, secret) : only(cur!.secrets);
    a.warnings = warnings ?? only(cur!.warnings);
    if (cur && (cur.listing.host !== listing.host || cur.listing.payTo !== listing.payTo)) this.#keepPast(cur); // moving on to another address is no fresh start either
    this.#settle(a, cur && stateOf(cur));
    if (a.review === "approved") this.store.takeSlug(listing.slug, account);
    this.store.put(a, signed);
    this.#log(`sell: ${a.id} (${listing.slug}, ${listing.host}) published ← account ${account}, ${a.review}`);
    if (a.review === "pending" && cur?.review !== "pending") this.#askAdmins(a, `published ${listing.routes.length} endpoint(s) for selling without code`);
    return a;
  }
  /** One email about an account until an admin has decided on it or a day has passed: deleting and publishing again isn't news. The Admin page lists every one. */
  #askAdmins(a: SellApi, what: string, newKey = false) {
    const now = this.#now(), day = Math.floor(now / 86_400);
    if (now < (this.#asked.get(a.account) ?? 0) + ASK_AGAIN_SECONDS) return;
    if (this.#askedToday.day !== day) this.#askedToday = { day, count: 0 };
    if (++this.#askedToday.count > ASKS_A_DAY) return;
    this.#asked.set(a.account, now);
    capMap(this.#asked, 10_000);
    const last = this.#askedToday.count === ASKS_A_DAY ? " This is the last email of this kind today: the Admin page has the others." : "";
    const past = this.store.past(a.listing);
    const address = new URL(this.addressOf(a.listing.slug)).hostname;
    const turkish = `Sen Yönetim sayfasında onaylamadan satış başlamaz.${past?.stoppedAt ? " Bu adresten yapılan satışlar daha önce durdurulmuştu." : ""}${last ? " Bugün bu türden son e-posta bu, ötekiler Yönetim sayfasında." : ""}`;
    const like = this.alikes()(a);
    if (like) {
      const t = alikeText(address, like);
      this.#o.notifyAdmins?.(t.subject, [
        `Kodsuz satış için onayını bekleyen bir API var, adresi tanınan birine benziyor: ${t.tr}`,
        `Kendine verdiği ad: ${a.listing.name}\nArkasındaki API: ${a.listing.host} (onun olduğu kanıtlandı)\nHesap: ${a.account}`,
        turkish,
        `${t.en} It ${what} and sells only after you approve it on the Admin page.`,
      ].join("\n\n"));
      return;
    }
    this.#o.notifyAdmins?.(`Kodsuz satış başvurusu: ${address}`, [
      newKey ? `Kodsuz satış yapan ${a.listing.name} API anahtarını değiştirdi. Deneme cevabında yeni bir şey çıktı, bu yüzden yeniden onayını bekliyor.` : `${a.listing.name}, API'sini kodsuz satmak istiyor ve onayını bekliyor.`,
      `Alıcıların çağıracağı adres: ${address}\nArkasındaki API: ${a.listing.host} (onun olduğu kanıtlandı)\nHesap: ${a.account}`,
      turkish,
      `In English: ${a.listing.name} (${a.listing.host}) ${what}. It sells only after you approve it in the panel's Admin page.${past?.stoppedAt ? " Sales from this address were stopped before." : ""}${last}`,
    ].join("\n\n"));
  }
  /** Whose address could a listing's be taken for? Who is known is read once, for as many listings as are asked about. */
  alikes(): (a: SellApi) => Alike | undefined {
    const alike = this.#o.alikes?.();
    return (a) => alike?.({ host: a.listing.host, account: a.account, address: new URL(this.addressOf(a.listing.slug)).hostname });
  }
  #entry(a: SellApi): SellerEntry {
    return {
      domain: new URL(this.addressOf(a.listing.slug)).hostname, account: a.account, serviceName: a.listing.name, description: a.listing.description, payTo: [a.listing.payTo],
      status: "verified", verifiedAt: a.reviewedAt ?? a.publishedAt, checkedAt: a.checkedAt, failCount: 0, suspendedReason: null,
    };
  }
  /** Closed by an admin (billing/blocks.ts): the account, the payment address, the address buyers call or the API behind it. */
  closed(a: SellApi): boolean {
    const b = this.billing.blocks;
    return !!(b.blocked({ host: new URL(this.addressOf(a.listing.slug)).hostname, payTo: a.listing.payTo, account: a.account }) ?? b.blocked({ host: a.listing.host }));
  }
  #onSale = (a: SellApi) => stateOf(a) === "live" && !this.closed(a);
  /** Those on sale, as entries of the verified seller directory (directory.ts, `withNoCode`). */
  listed(): SellerEntry[] {
    return this.store.all().filter(this.#onSale).map((a) => this.#entry(a));
  }
  listedAt(domain: string): SellerEntry | undefined {
    const ours = `.${new URL(this.base).hostname}`;
    if (!domain.endsWith(ours)) return undefined;
    const owner = this.store.slugOwner(domain.slice(0, -ours.length)), a = owner && this.store.get(owner);
    return a && this.#onSale(a) && new URL(this.addressOf(a.listing.slug)).hostname === domain ? this.#entry(a) : undefined;
  }
  /** Who sells at this address, whether it is the one buyers call or the API behind it. */
  sellersAt(host: string): string[] {
    return this.store.all().filter((a) => a.listing.host === host || new URL(this.addressOf(a.listing.slug)).hostname === host).map((a) => a.account);
  }
  /** Where buyers call the approved sellers. */
  addresses(): { address: string; account: string }[] {
    return this.store.all().filter((a) => a.review === "approved" && a.goneAt === null).map((a) => ({ address: new URL(this.addressOf(a.listing.slug)).hostname, account: a.account }));
  }
  readonly #asked = new Map<string, number>(); // account → when
  #askedToday = { day: 0, count: 0 };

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
    r.price = readPrice(price, this.minPrice);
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
    const warnings = await this.#testAll(account, a.listing, secret);
    const cur = this.#mine(account);
    // Published again or stopped while we were testing: the key was tested for something else
    if (cur.id !== a.id || cur.review === "stopped" || cur.publishedAt !== a.publishedAt || listingDigest(cur.listing) !== listingDigest(a.listing)) throw new ApiError("sell_state", {}, 409);
    use();
    const was = stateOf(cur);
    // Something the admin hasn't seen: another key can open another API behind the same address
    const news = Object.entries(warnings).some(([path, w]) => w.some((x) => !cur.warnings[path]?.includes(x)));
    const again = news && cur.review === "approved";
    // Reports about calls with the old key are still on their way (the proxy reads its list every few seconds)
    Object.assign(cur, { secrets: this.#seal(cur, secret), warnings, problem: null, problemAt: this.#now() + 15, ...(again ? { review: "pending", reviewNote: null } : {}) });
    this.#settle(cur, was);
    this.store.put(cur);
    this.#log(`sell: ${cur.id} has a new key, ${cur.review}`);
    if (again) this.#askAdmins(cur, "has a new key, and the test answer raised something new to look at", true);
    return cur;
  }

  /** The seller's own switch. Always possible, also for an API an admin stopped (it stays stopped). */
  setSelling(account: string, selling: boolean, use: () => void): SellApi {
    const a = this.#mine(account);
    if (selling && a.listing.routes.some((r) => !a.secrets[r.path])) throw new ApiError("sell_secret_needed");
    use();
    const was = stateOf(a);
    a.paused = !selling;
    this.#settle(a, was);
    this.store.put(a);
    this.#log(`sell: ${a.id} ${selling ? "resumed" : "paused"} by the seller`);
    return a;
  }

  /**
   * Removes the listing and its keys. The address name (once approved), the counters and the share's terms stay with the account. Of an API an
   * admin stopped or put on hold only the keys go: deleting and publishing again isn't a way around the stop, and what the admin wants to
   * look at (the listing, the seller's signed statement, the words found) stays until they have decided.
   */
  remove(account: string, use: () => void) {
    const a = this.#mine(account);
    use();
    const was = stateOf(a);
    a.paused = true;
    this.#settle(a, was);
    if (a.review === "stopped" || this.store.heldAt(a.id) !== null) this.store.put({ ...a, secrets: {} });
    else {
      this.#keepPast(a);
      this.store.remove(a.id);
    }
    this.#log(`sell: ${a.id} (${a.listing.slug}) deleted by the seller`);
  }

  /**
   * An admin's decision about the listing as it was shown to them (`digest`). `intro`: the lower share for the first months.
   * `seen`: the words found in sold answers that the page showed; an approval settles those, and only those.
   */
  review(id: string, digest: string, action: "approve" | "stop", intro: boolean, note: string, use: () => void, seen: SeenFlag[] = []): SellApi {
    const a = this.store.byId(id);
    if (!a || listingDigest(a.listing) !== digest) throw new ApiError("sell_state", {}, 409);
    if (action === "approve" && this.store.slugTaken(a.listing.slug, a.account)) throw new ApiError("sell_slug_taken", { slug: a.listing.slug }, 409);
    use();
    if (action === "approve") this.store.takeSlug(a.listing.slug, a.account);
    const was = a.review;
    const before = stateOf(a);
    a.review = action === "approve" ? "approved" : "stopped";
    a.reviewNote = note || null;
    a.reviewedAt = this.#now();
    this.#asked.delete(a.account);
    this.store.setHeld(a.id, null);
    if (action === "approve") this.billing.setSellIntro(a.account, intro); // counts only before the first sale
    this.#settle(a, before);
    this.store.put(a);
    const cleared = action === "approve" ? this.store.clearFlags(a.id, seen) : [];
    this.#log(`sell: ${a.id} (${a.listing.slug}) ${was} → ${a.review}${cleared.length ? `; looked at and cleared: ${cleared.join(", ")}` : ""}`);
    this.#o.notifySeller?.(a.account, action === "approve" ? `Allotr: ${a.listing.slug} is on sale` : `Allotr: sales of ${a.listing.slug} were stopped`, [
      action === "approve"
        ? `Your API is now sold at ${this.addressOf(a.listing.slug)}.${a.paused ? " You have paused it: turn selling on in the panel." : ""}`
        : `We stopped the sales of ${this.addressOf(a.listing.slug)}. Buyers aren't charged. If you think this is a mistake, answer this email.`,
      ...(note ? [`Note: ${note}`] : []),
    ]);
    return a;
  }

  /**
   * What an endpoint answers right now, for an admin: with the example inputs and the stored key, without a payment. Not while the
   * address isn't proven any more (the key must not go to whoever has it now), and not after a stop. `by`: who asked, for the log.
   */
  async tryOut(id: unknown, path: unknown, by: string): Promise<TryAnswer> {
    const a = typeof id === "string" ? this.store.byId(id) : undefined;
    const r = a?.listing.routes.find((x) => x.path === path);
    if (!a || !r || !a.secrets[r.path] || a.review === "stopped" || a.suspended === "proof" || a.goneAt !== null || !this.#o.tryOut) throw new ApiError("sell_state", {}, 409);
    this.#log(`sell: ${a.id}${r.path} tried by ${by}`);
    return this.#o.tryOut({
      account: a.account, api: a.id, host: a.listing.host, place: a.listing.place, path: r.path, upstreamPath: r.upstreamPath, secret: a.secrets[r.path]!,
      ...exampleCall(r),
    }).catch(() => ({ ok: false as const, why: "setup" }));
  }

  /** The API sold without code at this host, if it is one of ours. */
  soldAt(host: string): SellApi | undefined {
    const slug = this.#slugIn(host);
    return slug ? this.store.all().find((a) => a.goneAt === null && a.listing.slug === slug && this.#hasName(a)) : undefined;
  }
  #slugIn(host: string): string {
    const base = new URL(this.addressOf("x")).hostname.slice(1); // ".allotrapis.com"
    return host.endsWith(base) ? host.slice(0, -base.length) : "";
  }
  /**
   * Whose is a flagged address (reputation.ts)? A selling address belongs to one account for good once it was approved, also after the listing is deleted.
   * A payment address belongs to whoever sells to it with an approved listing: before that anyone could write any address in theirs.
   */
  ownersOf(kind: "host" | "payTo", value: string): string[] {
    if (kind === "host") {
      const account = this.store.slugOwner(this.#slugIn(value));
      return account ? [account] : [];
    }
    return this.store.all().filter((a) => a.review !== "pending" && a.listing.payTo.toLowerCase() === value.toLowerCase()).map((a) => a.account);
  }
  /** What of an account's could be flagged; the same rule as `ownersOf`. */
  flaggable(account: string): { kind: "host" | "payTo"; value: string }[] {
    const slug = this.store.slugOf(account), a = this.store.get(account);
    return [...(slug ? [{ kind: "host" as const, value: new URL(this.addressOf(slug)).hostname }] : []), ...(a && a.review !== "pending" ? [{ kind: "payTo" as const, value: a.listing.payTo }] : [])];
  }
  /** After a buyer's report: does the endpoint answer us, with its example inputs? "ok" or why not; the answer itself isn't kept. */
  async tryAt(url: string): Promise<string> {
    const u = new URL(url), a = this.soldAt(u.hostname);
    if (!a) return "gone";
    const r = await this.tryOut(a.id, u.pathname, "us after a buyer's report").catch(() => ({ ok: false as const, why: "gone" }));
    return r.ok ? "ok" : "status" in r && r.status ? `${r.why}:${r.status}` : r.why;
  }

  /**
   * An admin takes an API off sale to look at it, with the panel session alone: it has to work at once, from a phone without the wallet.
   * It can only stop sales. Selling again takes the signed approval. The seller sees "waiting for approval"; the
   * admins get an email that says whose account did it.
   */
  hold(id: unknown, admin: string) {
    const a = typeof id === "string" ? this.store.byId(id) : undefined;
    if (!a || a.review !== "approved") throw new ApiError("sell_state", {}, 409);
    const was = stateOf(a);
    a.review = "pending";
    a.reviewNote = null;
    this.#settle(a, was);
    this.store.put(a);
    this.store.setHeld(a.id, this.#now());
    this.#log(`sell: ${a.id} (${a.listing.slug}) put on hold by admin ${admin}`);
    this.#o.notifyAdmins?.(`Allotr: sales of ${a.listing.slug} are on hold`, `${a.listing.name} (${a.listing.host}) was taken off sale by the admin account ${admin}. If this wasn't one of you, sign that account out everywhere on its account page. To sell again, approve the listing on the Admin page.`, { alert: true });
  }

  /** Sexual abuse of children in a sold answer. Doesn't stop the sales by itself: a buyer could make an honest API repeat such words. */
  #urgent(a: SellApi, path: string, word: string) {
    const now = this.#now();
    if (a.review !== "approved" || now < (this.#urgentMailed.get(a.id) ?? 0) + URGENT_MAIL_SECONDS) return;
    this.#urgentMailed.set(a.id, now);
    this.#log(`sell: ${a.id} (${a.listing.slug}) URGENT: ${path} mentions "${word}"`);
    this.#o.notifyAdmins?.(`${a.listing.slug}, çocuk istismarı şüphesi`, [
      `${a.listing.name} (${a.listing.host}) servisinin sattığı bir cevapta "${word}" geçti (${path}). Haber ya da koruma amaçlı olabilir, ama hemen bakman gerekiyor. Satış sürüyor.`,
      `1. Yönetim sayfasını aç ve bu serviste "Satışı beklet"e bas. İmza gerekmez, satış hemen durur.`,
      "2. Gerçekten istismar içeriğiyse açma, indirme ve kimseye iletme. Türkiye'de ihbarweb.org.tr, diğer ülkelerde inhope.org üzerinden bildir. Bir çocuk tehlikedeyse polisi ara.",
      `In English: an answer sold by ${a.listing.slug} mentions "${word}". Put its sales on hold on the Admin page (no signature needed), don't copy or pass on any such content, and report it through your country's hotline (inhope.org).`,
    ].join("\n\n"), { urgent: true, phone: false }); // a buyer could make an honest API repeat such words at night
  }
  readonly #urgentMailed = new Map<string, number>(); // API id → when

  /** Words the proxy found in sold answers: kept for the admin page, and an email about new ones. Sales go on until an admin decides. */
  #takeFlags(id: string, list: unknown) {
    const a = this.store.byId(id);
    if (!a || !Array.isArray(list)) return;
    const now = this.#now();
    const known = this.store.flags(id);
    const mailed = known.some((f) => f.firstAt > now - FLAG_MAIL_SECONDS && !isUrgent(f.word));
    let room = FLAGS_KEPT - known.length;
    const fresh: string[] = [];
    for (const f of list.slice(0, FLAGS_KEPT) as { path?: unknown; word?: unknown; at?: unknown }[]) {
      const { path, word, at } = f ?? {};
      if (typeof word !== "string" || !/^[a-z0-9+() ]{2,40}$/.test(word) || !Number.isSafeInteger(at) || (at as number) < 0 || !a.listing.routes.some((r) => r.path === path)) continue;
      const before = known.find((k) => k.path === path && k.word === word);
      const urgent = isUrgent(word);
      if (room <= 0 && !before && !urgent) continue;
      if (this.store.addFlag(id, path as string, word, Math.min(at as number, now), now)) {
        room--;
        if (!urgent) fresh.push(`${path as string}: "${word}"`);
      }
      if (urgent && (!before || Math.min(at as number, now) > before.lastAt)) this.#urgent(a, path as string, word);
    }
    if (!fresh.length) return;
    this.#log(`sell: ${a.id} (${a.listing.slug}) sold answers mention ${fresh.join(", ")}`);
    if (!mailed)
      this.#o.notifyAdmins?.(`Allotr: look at what ${a.listing.slug} sells`, `Answers sold by ${a.listing.name} (${a.listing.host}) mention something that can't be sold here: ${fresh.join(", ")}. This can be harmless, such as a news text. Sales go on. In the panel's Admin page you can try the endpoint and stop the sales.`, { alert: true });
  }

  /**
   * Daily: is the address still theirs, and is it still something we sell? A domain that changed hands must not go on receiving the key:
   * one that names another account is off sale at once, one that answers without the proof when it still does ten minutes later. An
   * address that can't be reached gets three days. Off sale it is looked at every hour, and one success brings it back.
   */
  recheckDue(limit = 20): Promise<void> {
    return (this.#round ??= (async () => {
      this.store.prunePast(this.#now() - KEEP_PAST_DAYS * 86_400);
      for (const a of this.store.due(this.#now(), limit)) await this.recheck(a.id);
    })().finally(() => (this.#round = undefined)));
  }
  async recheck(id: string): Promise<void> {
    const start = this.store.byId(id);
    if (!start || this.#checking.has(id)) return;
    this.#checking.add(id);
    try {
      const answer = await this.#proof(start.account, start.listing.host, start.proof).then(() => "there" as const, (e: unknown) => (e instanceof ProofElsewhere ? ("elsewhere" as const) : isGone(e) ? ("gone" as const) : ("unreachable" as const)));
      const failed = answer !== "there";
      const now = this.#now();
      const a = this.store.byId(id);
      if (!a || a.checkedAt !== start.checkedAt || a.listing.host !== start.listing.host) return; // published again meanwhile
      const was = a.suspended;
      const before = stateOf(a);
      if (answer === "gone" && a.goneAt !== null && now < a.goneAt + LOOK_AGAIN_SECONDS) return; // still the same moment
      a.failCount = failed ? a.failCount + 1 : 0;
      const gone = answer === "elsewhere" || (answer === "gone" && a.goneAt !== null);
      a.goneAt = answer === "gone" ? (a.goneAt ?? now) : null;
      a.suspended = isListingRestricted(a.listing) ? "restricted" : failed && (was === "proof" || gone || a.failCount >= SUSPEND_AFTER_FAILURES) ? "proof" : null;
      if (!failed) a.provenAt = now;
      // Someone else proved and published this address while it was off sale here
      if (was === "proof" && !a.suspended && this.store.hostTaken(a.listing.host, a.account)) a.suspended = "proof";
      a.checkedAt = now;
      a.checkAt = now + (a.suspended ? SUSPENDED_RECHECK_SECONDS : a.goneAt !== null ? LOOK_AGAIN_SECONDS : RECHECK_SECONDS);
      this.#settle(a, before);
      this.store.put(a);
      if (a.suspended && !was) {
        this.#log(`sell: ${a.id} (${a.listing.slug}) off sale: ${a.suspended}`);
        this.#o.notifySeller?.(a.account, `Allotr: ${a.listing.slug} is off sale`, [
          a.suspended === "proof"
            ? `${gone ? `The proof that ${a.listing.host} is yours isn't there any more` : `The proof that ${a.listing.host} is yours couldn't be read for three days`}, so your API isn't sold at the moment. Put the file or the DNS record back; sales start again within an hour, or right away when you check it in the panel.`
            : "Your API's texts or address now fall under what can't be sold on Allotr (gambling, betting, prediction markets, adult content).",
        ]);
      } else if (!a.suspended && was) this.#log(`sell: ${a.id} (${a.listing.slug}) back on sale`);
    } finally {
      this.#checking.delete(id);
    }
  }

  /** What the proxy may sell. Everything secret in it is sealed. */
  feed(): { version: string; apis: FeedApi[] } {
    const apis: FeedApi[] = this.store.all().filter((a) => this.#hasName(a)).map((a) => {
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
      if (!a || typeof p?.why !== "string" || !/^[a-z_]{1,32}(?::(?:\d{3}|[A-Za-z0-9_$.[\]*-]{1,200}))?$/.test(p.why) || !count(p.at) || (p.at as number) <= Math.max(a.problemAt ?? 0, a.publishedAt)) continue;
      Object.assign(a, { problem: p.why, problemAt: p.at });
      this.store.put(a);
    }
    for (const [id, list] of Object.entries((b.flags ?? {}) as Record<string, unknown>)) this.#takeFlags(id, list);
    for (const line of Array.isArray(b.alerts) ? b.alerts.slice(0, 20) : []) if (typeof line === "string") console.error(`!!! sell proxy: ${line.replace(/^!+\s*/, "").slice(0, 300)}`);
  }

  /** The largest price a buyer can be charged right now; null when it isn't known (no fee grant, the chain can't be read). */
  async largestSale(account: string): Promise<bigint | null> {
    if (!this.#o.largestSaleShare || !this.billing.listFeeGrants(account).length) return null;
    const bps = BigInt(this.terms(account).bps);
    const share = await this.#o.largestSaleShare(account).catch(() => null);
    return share === null || bps === 0n ? null : (share * 10_000n) / bps;
  }

  /** What the seller pays per sale right now, for the panel. */
  terms(account: string) {
    const t = this.billing.sellTerms(account);
    return { bps: this.billing.sellRate(account, this.feePolicy), fullBps: this.feePolicy.bps, introBps: this.feePolicy.introBps, introDays: this.feePolicy.introDays, intro: t?.intro ?? false, firstSaleAt: t?.firstSaleAt ?? null, introUntil: t?.introUntil ?? null };
  }
}
