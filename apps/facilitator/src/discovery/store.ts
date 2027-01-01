// The discovery index's tables (SQLite, in the facilitator ledger's file; its own connection and its own schema version).
//
//   fac_discovery        one row per paid route (resource URL + method) seen in a settled payment through this facilitator
//   fac_discovery_calls  settled calls per route, per day and payer (for the "last 30 days" numbers)
//   fac_discovery_prefs  per account: hide every route of the account
//
// A row is `pending` until the route itself has been probed (it must answer 402 with a payTo of the account), `listed`
// after that, `failed` when the probe fails (a route that was never listed: at once; a listed one: after a few tries).
// Public = `listed`, not hidden, and paid within the last `PUBLIC_DAYS` days.

import { DatabaseSync } from "node:sqlite";
import { BLOCKS_SCHEMA, NOT_BLOCKED } from "../billing/blocks.ts";

export const DISCOVERY_SCHEMA_VERSION = 1;
/** A listed route leaves the public list this long after its last settled payment (and is no longer probed). */
export const PUBLIC_DAYS = 30;
const KEEP_FAILED = 50; // failed rows kept per account (the seller sees why a route wasn't listed)

export type DiscoveryState = "pending" | "listed" | "failed";

/** What the probe read from the route's own 402 response. */
export type Listing = {
  payTo: string;
  amount: string; // µUSDC
  maxTimeoutSeconds?: number;
  extra?: { name?: string; version?: string; paymentFlow?: "upfront" };
  description?: string;
  mimeType?: string;
  serviceName?: string;
  tags?: string[];
  iconUrl?: string;
  info: unknown;
  schema: unknown;
};

export type DiscoveryRow = {
  id: number;
  account: string;
  /** Catalog key: origin + path, no query. For a dynamic route the path is the seller's route template (`/users/:id`). */
  resource: string;
  /** True when `resource` ends in a route template. */
  template: boolean;
  /** The concrete URL the probe calls (origin + path of the paid request). */
  probeUrl: string;
  method: "GET" | "POST";
  state: DiscoveryState;
  hidden: boolean;
  listing?: Listing;
  firstSeen: number;
  lastPaid: number;
  lastProbe?: number;
  nextProbe: number;
  probeFails: number;
  probeError?: string;
  updatedAt: number;
};

export type Quality = { calls: number; payers: number; lastCalledAt?: number };

type Raw = {
  id: number; account: string; resource: string; origin: string; template: number; probe_url: string; method: string; state: string; hidden: number;
  pay_to: string | null; amount: string | null; max_timeout: number | null; extra: string | null; description: string | null;
  mime_type: string | null; service_name: string | null; tags: string | null; icon_url: string | null; info: string | null;
  schema: string | null; first_seen: number; last_paid: number; last_probe: number | null; next_probe: number;
  probe_fails: number; probe_error: string | null; updated_at: number;
};

const parse = <T>(s: string | null): T | undefined => {
  if (s == null) return undefined;
  try {
    return JSON.parse(s) as T;
  } catch {
    return undefined;
  }
};

function toRow(r: Raw): DiscoveryRow {
  const listing: Listing | undefined = r.pay_to && r.amount && r.info && r.schema
    ? {
        payTo: r.pay_to, amount: r.amount,
        ...(r.max_timeout != null ? { maxTimeoutSeconds: r.max_timeout } : {}),
        ...(r.extra ? { extra: parse<NonNullable<Listing["extra"]>>(r.extra) ?? {} } : {}),
        ...(r.description ? { description: r.description } : {}),
        ...(r.mime_type ? { mimeType: r.mime_type } : {}),
        ...(r.service_name ? { serviceName: r.service_name } : {}),
        ...(r.tags ? { tags: parse<string[]>(r.tags) ?? [] } : {}),
        ...(r.icon_url ? { iconUrl: r.icon_url } : {}),
        info: parse(r.info), schema: parse(r.schema),
      }
    : undefined;
  return {
    id: r.id, account: r.account, resource: r.resource, template: !!r.template, probeUrl: r.probe_url, method: r.method === "POST" ? "POST" : "GET",
    state: r.state === "listed" ? "listed" : r.state === "failed" ? "failed" : "pending", hidden: !!r.hidden,
    ...(listing ? { listing } : {}),
    firstSeen: r.first_seen, lastPaid: r.last_paid, ...(r.last_probe != null ? { lastProbe: r.last_probe } : {}),
    nextProbe: r.next_probe, probeFails: r.probe_fails, ...(r.probe_error ? { probeError: r.probe_error } : {}), updatedAt: r.updated_at,
  };
}

export type ListFilter = { payTo?: string; limit: number; offset: number };

export class DiscoveryStore {
  #db: DatabaseSync;
  #now: () => number;

  readonly #payer: (address: string) => string; // what stands for a payer in the counts (payer-mark.ts)
  constructor(path: string, opts: { now?: () => number; payer?: (address: string) => string } = {}) {
    this.#payer = opts.payer ?? ((a) => a.toLowerCase());
    this.#now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.#db = new DatabaseSync(path);
    try {
      this.#init();
    } catch (e) {
      this.#db.close(); // a refused database must not stay open (on Windows an open file can't be deleted or replaced)
      throw e;
    }
  }

  #init() {
    this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.#db.exec("CREATE TABLE IF NOT EXISTS fac_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    this.#db.exec(BLOCKS_SCHEMA);
    const row = this.#db.prepare("SELECT value FROM fac_meta WHERE key = 'discovery_schema_version'").get() as { value: string } | undefined;
    const version = row ? Number(row.value) : 0;
    if (version > DISCOVERY_SCHEMA_VERSION)
      throw new Error(`discovery index schema version ${version}, this code knows at most ${DISCOVERY_SCHEMA_VERSION} (old code, new database)`);
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS fac_discovery (
        id INTEGER PRIMARY KEY,
        account TEXT NOT NULL,
        resource TEXT NOT NULL,
        origin TEXT NOT NULL,
        template INTEGER NOT NULL DEFAULT 0,
        probe_url TEXT NOT NULL,
        method TEXT NOT NULL,
        state TEXT NOT NULL,
        hidden INTEGER NOT NULL DEFAULT 0,
        pay_to TEXT, amount TEXT, max_timeout INTEGER, extra TEXT,
        description TEXT, mime_type TEXT, service_name TEXT, tags TEXT, icon_url TEXT,
        info TEXT, schema TEXT,
        search TEXT NOT NULL DEFAULT '',
        first_seen INTEGER NOT NULL,
        last_paid INTEGER NOT NULL,
        last_probe INTEGER,
        next_probe INTEGER NOT NULL,
        probe_fails INTEGER NOT NULL DEFAULT 0,
        probe_error TEXT,
        updated_at INTEGER NOT NULL,
        UNIQUE (resource, method)
      );
      CREATE INDEX IF NOT EXISTS fac_discovery_account ON fac_discovery(account);
      CREATE INDEX IF NOT EXISTS fac_discovery_templates ON fac_discovery(origin, method) WHERE template = 1;
      CREATE INDEX IF NOT EXISTS fac_discovery_due ON fac_discovery(next_probe);
      CREATE INDEX IF NOT EXISTS fac_discovery_listed ON fac_discovery(state, hidden, last_paid);
      CREATE TABLE IF NOT EXISTS fac_discovery_calls (
        resource_id INTEGER NOT NULL,
        day INTEGER NOT NULL,
        payer TEXT NOT NULL,
        calls INTEGER NOT NULL,
        last_at INTEGER NOT NULL,
        PRIMARY KEY (resource_id, day, payer)
      );
      CREATE TABLE IF NOT EXISTS fac_discovery_prefs (account TEXT PRIMARY KEY, hidden INTEGER NOT NULL DEFAULT 0);
    `);
    this.#db.prepare("INSERT INTO fac_meta (key, value) VALUES ('discovery_schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(String(DISCOVERY_SCHEMA_VERSION));
  }

  close() {
    this.#db.close();
  }

  get(id: number): DiscoveryRow | undefined {
    const r = this.#db.prepare("SELECT * FROM fac_discovery WHERE id = ?").get(id) as Raw | undefined;
    return r ? toRow(r) : undefined;
  }

  find(resource: string, method: string): DiscoveryRow | undefined {
    const r = this.#db.prepare("SELECT * FROM fac_discovery WHERE resource = ? AND method = ?").get(resource, method) as Raw | undefined;
    return r ? toRow(r) : undefined;
  }

  /** Routes of the account that count toward its limit (failed ones don't). */
  countForAccount(account: string): number {
    return (this.#db.prepare("SELECT COUNT(*) AS n FROM fac_discovery WHERE account = ? AND state != 'failed'").get(account) as { n: number }).n;
  }

  /** Listed dynamic routes (route templates) on an origin, to recognise another concrete path of the same route. */
  templates(origin: string, method: string): { id: number; account: string; resource: string }[] {
    return this.#db.prepare("SELECT id, account, resource FROM fac_discovery WHERE origin = ? AND method = ? AND template = 1 AND state = 'listed'")
      .all(origin, method) as { id: number; account: string; resource: string }[];
  }

  /** A settled payment for a row that is already listed: only its last-paid time moves. */
  touch(id: number) {
    this.#db.prepare("UPDATE fac_discovery SET last_paid = ? WHERE id = ?").run(this.#now(), id);
  }

  /**
   * A settled payment for a route. A new route (or one that failed its probe) is queued for a probe right away; a known
   * one only gets its last-paid time. A route LISTED for another account is left alone (`taken`): a payment through
   * someone else's key must not be able to take a seller's listing down; an unlisted one moves to the paying account.
   */
  seen(o: { account: string; resource: string; origin: string; probeUrl: string; method: "GET" | "POST" }): { id: number; queued: boolean } | "taken" {
    const t = this.#now();
    const cur = this.#db.prepare("SELECT id, account, state, last_paid FROM fac_discovery WHERE resource = ? AND method = ?").get(o.resource, o.method) as
      | { id: number; account: string; state: string; last_paid: number }
      | undefined;
    if (!cur) {
      // Old failed rows of the account make room (the newest stay, so the seller can read why).
      this.#db.prepare(
        `DELETE FROM fac_discovery WHERE account = ? AND state = 'failed' AND id NOT IN
           (SELECT id FROM fac_discovery WHERE account = ? AND state = 'failed' ORDER BY updated_at DESC, id DESC LIMIT ?)`,
      ).run(o.account, o.account, KEEP_FAILED - 1);
      const r = this.#db.prepare(
        "INSERT INTO fac_discovery (account, resource, origin, probe_url, method, state, first_seen, last_paid, next_probe, updated_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)",
      ).run(o.account, o.resource, o.origin, o.probeUrl, o.method, t, t, t, t);
      return { id: Number(r.lastInsertRowid), queued: true };
    }
    if (cur.account !== o.account) {
      if (cur.state === "listed" && cur.last_paid >= t - PUBLIC_DAYS * 86_400) return "taken";
      this.#db.prepare("DELETE FROM fac_discovery_calls WHERE resource_id = ?").run(cur.id);
      this.#db.prepare(
        `UPDATE fac_discovery SET account = ?, probe_url = ?, template = 0, state = 'pending', hidden = 0, pay_to = NULL, amount = NULL, info = NULL, schema = NULL,
           search = '', first_seen = ?, last_paid = ?, last_probe = NULL, next_probe = ?, probe_fails = 0, probe_error = NULL, updated_at = ? WHERE id = ?`,
      ).run(o.account, o.probeUrl, t, t, t, t, cur.id);
      return { id: cur.id, queued: true };
    }
    if (cur.state === "failed") {
      this.#db.prepare("UPDATE fac_discovery SET probe_url = ?, state = 'pending', last_paid = ?, next_probe = ?, probe_fails = 0, updated_at = ? WHERE id = ?")
        .run(o.probeUrl, t, t, t, cur.id);
      return { id: cur.id, queued: true };
    }
    // Back after a long silence: look at the route again now instead of trusting what was read a month ago.
    const stale = cur.last_paid < t - PUBLIC_DAYS * 86_400;
    this.#db.prepare(`UPDATE fac_discovery SET last_paid = ?${stale ? ", next_probe = ?" : ""} WHERE id = ?`).run(...(stale ? [t, t, cur.id] : [t, cur.id]));
    return { id: cur.id, queued: stale };
  }

  /**
   * A listed route held by an account that has nothing to show for its payTo goes to the account whose payTo it is, also when the
   * holder hid it: an address on the holder's allowlist is only what the holder wrote there, the 402 is what the route itself says.
   * The listing stays (it comes from the route's own 402); the counted calls were the holder's and go.
   */
  reclaim(id: number, account: string): boolean {
    const r = this.#db.prepare("SELECT account, pay_to FROM fac_discovery WHERE id = ? AND state = 'listed'").get(id) as { account: string; pay_to: string | null } | undefined;
    if (!r?.pay_to || r.account === account || this.#ownsPayTo(r.account, r.pay_to) || !this.#ownsPayTo(account, r.pay_to)) return false;
    this.#db.prepare("DELETE FROM fac_discovery_calls WHERE resource_id = ?").run(id);
    this.#db.prepare("UPDATE fac_discovery SET account = ?, hidden = 0, next_probe = ? WHERE id = ?").run(account, this.#now(), id);
    return true;
  }

  /** Is this address proven to be the account's: a wallet linked to it, or a payTo it signed for in the seller directory? */
  #ownsPayTo(account: string, payTo: string): boolean {
    const has = (table: string) => !!this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    const a = payTo.toLowerCase(); // (a facilitator on its own has neither table)
    return (has("wallets") && !!this.#db.prepare("SELECT 1 FROM wallets WHERE address = ? AND account = ?").get(a, account))
      || (has("seller_pay_to") && !!this.#db.prepare(
        "SELECT 1 FROM seller_pay_to p JOIN seller_domains d ON d.domain = p.domain WHERE lower(p.pay_to) = ? AND d.account = ?").get(a, account));
  }

  /** Counts a settled call (per day and payer). */
  addCall(id: number, payer: string) {
    const t = this.#now();
    this.#db.prepare(
      `INSERT INTO fac_discovery_calls (resource_id, day, payer, calls, last_at) VALUES (?, ?, ?, 1, ?)
       ON CONFLICT(resource_id, day, payer) DO UPDATE SET calls = calls + 1, last_at = excluded.last_at`,
    ).run(id, Math.floor(t / 86_400), this.#payer(payer), t);
  }

  /** Rows whose probe is due, oldest first; `pending` ones before re-checks. */
  due(limit: number): DiscoveryRow[] {
    const rows = this.#db.prepare(
      "SELECT * FROM fac_discovery WHERE next_probe <= ? AND state != 'failed' AND last_paid >= ? ORDER BY (state = 'pending') DESC, next_probe LIMIT ?",
    ).all(this.#now(), this.#now() - PUBLIC_DAYS * 86_400, limit) as Raw[];
    return rows.map(toRow);
  }

  /** The probe passed: the row is listed with what the route's own 402 says. */
  setListed(id: number, l: Listing, search: string, nextProbe: number, key?: { resource: string; template: boolean }) {
    const t = this.#now();
    if (key) this.#db.prepare("UPDATE fac_discovery SET resource = ?, template = ? WHERE id = ?").run(key.resource, key.template ? 1 : 0, id);
    this.#db.prepare(
      `UPDATE fac_discovery SET state = 'listed', pay_to = ?, amount = ?, max_timeout = ?, extra = ?, description = ?, mime_type = ?, service_name = ?,
         tags = ?, icon_url = ?, info = ?, schema = ?, search = ?, last_probe = ?, next_probe = ?, probe_fails = 0, probe_error = NULL, updated_at = ?
       WHERE id = ? AND state != 'failed'`, // failed = taken down while the probe was running (takeDown)
    ).run(
      l.payTo, l.amount, l.maxTimeoutSeconds ?? null, l.extra ? JSON.stringify(l.extra) : null, l.description ?? null, l.mimeType ?? null,
      l.serviceName ?? null, l.tags?.length ? JSON.stringify(l.tags) : null, l.iconUrl ?? null, JSON.stringify(l.info), JSON.stringify(l.schema),
      search, t, nextProbe, t, id,
    );
  }

  /** The probe failed. `giveUp`: the row leaves the listing until another payment queues it again. */
  setProbeFailed(id: number, error: string, nextProbe: number, giveUp: boolean) {
    const t = this.#now();
    this.#db.prepare(
      `UPDATE fac_discovery SET state = CASE WHEN ? THEN 'failed' ELSE state END, last_probe = ?, next_probe = ?, probe_fails = probe_fails + 1,
         probe_error = ?, updated_at = ? WHERE id = ?`,
    ).run(giveUp ? 1 : 0, t, nextProbe, error.slice(0, 200), t, id);
  }

  /** Another concrete path of a route that is already listed by its template: its calls move there and the row goes. */
  mergeInto(from: number, to: number) {
    this.#db.exec("BEGIN");
    try {
      this.#db.prepare(
        `INSERT INTO fac_discovery_calls (resource_id, day, payer, calls, last_at)
           SELECT ?, day, payer, calls, last_at FROM fac_discovery_calls WHERE resource_id = ?
         ON CONFLICT(resource_id, day, payer) DO UPDATE SET calls = calls + excluded.calls, last_at = MAX(last_at, excluded.last_at)`,
      ).run(to, from);
      this.#db.prepare("DELETE FROM fac_discovery_calls WHERE resource_id = ?").run(from);
      this.#db.prepare("UPDATE fac_discovery SET last_paid = MAX(last_paid, (SELECT last_paid FROM fac_discovery WHERE id = ?)) WHERE id = ?").run(from, to);
      this.#db.prepare("DELETE FROM fac_discovery WHERE id = ?").run(from);
      this.#db.exec("COMMIT");
    } catch (e) {
      this.#db.exec("ROLLBACK");
      throw e;
    }
  }

  // ----- public listing

  #public = `d.state = 'listed' AND d.hidden = 0 AND d.last_paid >= ? AND NOT EXISTS (SELECT 1 FROM fac_discovery_prefs p WHERE p.account = d.account AND p.hidden = 1) AND ${NOT_BLOCKED}`;
  #fresh = () => this.#now() - PUBLIC_DAYS * 86_400;

  list(f: ListFilter): { rows: DiscoveryRow[]; total: number } {
    const where = `${this.#public}${f.payTo ? " AND lower(d.pay_to) = ?" : ""}`;
    const args = [this.#fresh(), ...(f.payTo ? [f.payTo.toLowerCase()] : [])];
    const total = (this.#db.prepare(`SELECT COUNT(*) AS n FROM fac_discovery d WHERE ${where}`).get(...args) as { n: number }).n;
    const rows = this.#db.prepare(`SELECT d.* FROM fac_discovery d WHERE ${where} ORDER BY d.last_paid DESC, d.id LIMIT ? OFFSET ?`)
      .all(...args, f.limit, f.offset) as Raw[];
    return { rows: rows.map(toRow), total };
  }

  /** Public rows whose search text contains every token (already lowercased). At most `cap` rows, newest payments first. */
  match(tokens: string[], payTo: string | undefined, cap: number): { row: DiscoveryRow; search: string }[] {
    const esc = (t: string) => `%${t.replace(/[\\%_]/g, "\\$&")}%`;
    const where = [this.#public, ...tokens.map(() => "d.search LIKE ? ESCAPE '\\'"), ...(payTo ? ["lower(d.pay_to) = ?"] : [])].join(" AND ");
    const rows = this.#db.prepare(`SELECT d.*, d.search AS search_text FROM fac_discovery d WHERE ${where} ORDER BY d.last_paid DESC, d.id LIMIT ?`)
      .all(this.#fresh(), ...tokens.map(esc), ...(payTo ? [payTo.toLowerCase()] : []), cap) as (Raw & { search_text: string })[];
    return rows.map((r) => ({ row: toRow(r), search: r.search_text }));
  }

  /** Calls and distinct payers of the given rows since `sinceDay` (a day number: unix seconds / 86400). */
  quality(ids: number[], sinceDay: number): Map<number, Quality> {
    const out = new Map<number, Quality>();
    if (!ids.length) return out;
    const rows = this.#db.prepare(
      `SELECT resource_id AS id, SUM(calls) AS calls, COUNT(DISTINCT payer) AS payers, MAX(last_at) AS last_at
       FROM fac_discovery_calls WHERE day >= ? AND resource_id IN (${ids.map(() => "?").join(",")}) GROUP BY resource_id`,
    ).all(sinceDay, ...ids) as { id: number; calls: number; payers: number; last_at: number }[];
    for (const r of rows) out.set(r.id, { calls: Number(r.calls), payers: Number(r.payers), lastCalledAt: Number(r.last_at) });
    return out;
  }

  /** Daily cleanup: call counts older than `beforeDay`, and rows that were never listed and failed more than 30 days ago. */
  prune(beforeDay: number) {
    this.#db.prepare("DELETE FROM fac_discovery_calls WHERE day < ?").run(beforeDay);
    this.#db.prepare("DELETE FROM fac_discovery WHERE state = 'failed' AND updated_at < ?").run(this.#now() - 30 * 86_400);
    this.#db.prepare("DELETE FROM fac_discovery_calls WHERE resource_id NOT IN (SELECT id FROM fac_discovery)").run();
  }

  // ----- the seller's own view (panel)

  listForAccount(account: string, limit = 200): DiscoveryRow[] {
    return (this.#db.prepare("SELECT * FROM fac_discovery WHERE account = ? ORDER BY last_paid DESC, id LIMIT ?").all(account, limit) as Raw[]).map(toRow);
  }

  setHidden(account: string, id: number, hidden: boolean): boolean {
    return Number(this.#db.prepare("UPDATE fac_discovery SET hidden = ?, updated_at = ? WHERE id = ? AND account = ?").run(hidden ? 1 : 0, this.#now(), id, account).changes) > 0;
  }

  /** Asks for a fresh probe of one of the account's rows (e.g. after the seller fixed the route). */
  requeue(account: string, id: number): boolean {
    const t = this.#now();
    return Number(
      this.#db.prepare("UPDATE fac_discovery SET state = CASE WHEN state = 'failed' THEN 'pending' ELSE state END, next_probe = ?, probe_fails = 0, updated_at = ? WHERE id = ? AND account = ?")
        .run(t, t, id, account).changes,
    ) > 0;
  }

  /**
   * Selling without code (panel service): an API that is off sale leaves the public list at once instead of at the next daily
   * probe. The rows stay; `bringBack` has them probed again soon, and a new payment would too.
   */
  takeDown(account: string, origin: string) {
    this.#db.prepare("UPDATE fac_discovery SET state = 'failed', probe_error = 'the route answered 503 instead of 402', updated_at = ? WHERE account = ? AND origin = ? AND state != 'failed'")
      .run(this.#now(), account, origin);
  }
  /** Rows that were listed before (they have a payTo from the probe). */
  bringBack(account: string, origin: string, inSeconds: number) {
    const t = this.#now();
    this.#db.prepare("UPDATE fac_discovery SET state = 'pending', next_probe = ?, probe_fails = 0, updated_at = ? WHERE account = ? AND origin = ? AND state = 'failed' AND pay_to IS NOT NULL").run(t + inSeconds, t, account, origin);
  }

  accountHidden(account: string): boolean {
    return !!(this.#db.prepare("SELECT hidden FROM fac_discovery_prefs WHERE account = ?").get(account) as { hidden: number } | undefined)?.hidden;
  }

  setAccountHidden(account: string, hidden: boolean) {
    this.#db.prepare("INSERT INTO fac_discovery_prefs (account, hidden) VALUES (?, ?) ON CONFLICT(account) DO UPDATE SET hidden = excluded.hidden").run(account, hidden ? 1 : 0);
  }

  /** Removes everything of an account (account deletion). */
  deleteAccount(account: string) {
    this.#db.exec("BEGIN");
    try {
      this.#db.prepare("DELETE FROM fac_discovery_calls WHERE resource_id IN (SELECT id FROM fac_discovery WHERE account = ?)").run(account);
      this.#db.prepare("DELETE FROM fac_discovery WHERE account = ?").run(account);
      this.#db.prepare("DELETE FROM fac_discovery_prefs WHERE account = ?").run(account);
      this.#db.exec("COMMIT");
    } catch (e) {
      this.#db.exec("ROLLBACK");
      throw e;
    }
  }
}
