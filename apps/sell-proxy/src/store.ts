// The proxy's own small database: the last seller list, and what was sold.
//
// Sales are counted here at the moment a payment settles, per API and UTC day, and sent to the panel as running totals: a
// report that arrives twice, or late, changes nothing. `instance` is this database's own random name, so two proxies (or a
// proxy whose disk was lost) never overwrite each other's numbers.

import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { ConfigStore, Feed } from "./config.ts";
import type { MonthUsage } from "./plan.ts";

export type UsageRow = { account: string; api: string; day: string; paidCalls: number; paidSum: string; unpaidAnswers: number };
export type UsageReport = { instance: string; rows: UsageRow[] };

const dayOf = (now: number) => new Date(now * 1000).toISOString().slice(0, 10);
const REPORT_DAYS = 40; // the running month and the one before

/** A payment whose answer the buyer doesn't have yet. `sold`: it was settled and counted; `reported`: the log already said so. */
export type Owed = { payment: string; api: string; asked: string; at: number; sold: boolean; tx: string | null; reported: boolean };

export class ProxyStore implements ConfigStore {
  #db: DatabaseSync;
  readonly instance: string;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS usage (
        account TEXT NOT NULL, api TEXT NOT NULL, day TEXT NOT NULL,
        paid_calls INTEGER NOT NULL DEFAULT 0, paid_sum INTEGER NOT NULL DEFAULT 0, unpaid_answers INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (account, api, day));
      CREATE TABLE IF NOT EXISTS trials (id TEXT PRIMARY KEY, at INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS owed (
        payment TEXT PRIMARY KEY, api TEXT NOT NULL, asked TEXT NOT NULL, at INTEGER NOT NULL,
        sold INTEGER NOT NULL DEFAULT 0, tx TEXT, reported INTEGER NOT NULL DEFAULT 0, until INTEGER NOT NULL DEFAULT 0);`);
    if (!(this.#db.prepare("PRAGMA table_info(owed)").all() as { name: string }[]).some((c) => c.name === "until")) this.#db.exec("ALTER TABLE owed ADD COLUMN until INTEGER NOT NULL DEFAULT 0");
    this.instance = this.#get("instance") ?? this.#set("instance", randomUUID());
  }

  #get(key: string): string | undefined {
    return (this.#db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  }
  #set(key: string, value: string): string {
    this.#db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
    return value;
  }

  read() {
    const feed = this.#get("feed");
    return feed ? { feed: JSON.parse(feed) as Feed, confirmedAt: Number(this.#get("feed_at") ?? 0) } : undefined;
  }
  write(feed: Feed, at: number) {
    this.#set("feed", JSON.stringify(feed));
    this.confirm(at);
  }
  confirm(at: number) {
    this.#set("feed_at", String(at));
  }

  #add(account: string, api: string, now: number, calls: number, sum: bigint, unpaid: number) {
    this.#db.prepare(`INSERT INTO usage (account, api, day, paid_calls, paid_sum, unpaid_answers) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(account, api, day) DO UPDATE SET paid_calls = paid_calls + excluded.paid_calls, paid_sum = paid_sum + excluded.paid_sum,
      unpaid_answers = unpaid_answers + excluded.unpaid_answers`).run(account, api, dayOf(now), calls, sum, unpaid);
  }
  sold(account: string, api: string, now: number, amount: bigint) {
    this.#add(account, api, now, 1, amount, 0);
  }
  /** The seller's API was called but nobody was charged (it failed, or the payment didn't settle). */
  unpaid(account: string, api: string, now: number) {
    this.#add(account, api, now, 0, 0n, 1);
  }

  month(account: string, now: number): MonthUsage {
    const month = dayOf(now).slice(0, 7);
    const r = this.#db.prepare("SELECT COALESCE(SUM(paid_calls), 0) AS calls, COALESCE(SUM(paid_sum), 0) AS sum FROM usage WHERE account = ? AND day >= ? AND day <= ?")
      .get(account, `${month}-01`, `${month}-31`) as { calls: number; sum: number };
    return { month, calls: r.calls, sum: BigInt(r.sum) };
  }
  report(now: number): UsageReport {
    const rows = this.#db.prepare("SELECT account, api, day, paid_calls, paid_sum, unpaid_answers FROM usage WHERE day >= ? ORDER BY day")
      .all(dayOf(now - REPORT_DAYS * 86_400)) as { account: string; api: string; day: string; paid_calls: number; paid_sum: number; unpaid_answers: number }[];
    return { instance: this.instance, rows: rows.map((r) => ({ account: r.account, api: r.api, day: r.day, paidCalls: r.paid_calls, paidSum: String(r.paid_sum), unpaidAnswers: r.unpaid_answers })) };
  }
  // Between asking for a settlement and the answer being with the buyer, a payment stands here. If this process ends in between, the
  // next one knows from it that the same payment, sent again, has already paid for exactly this request (app.ts).
  owe(o: { payment: string; api: string; asked: string; at: number; until: number }) {
    this.#db.prepare("INSERT INTO owed (payment, api, asked, at, until) VALUES (?, ?, ?, ?, ?) ON CONFLICT(payment) DO NOTHING").run(o.payment, o.api, o.asked, o.at, o.until);
  }
  owed(payment: string): Owed | undefined {
    const r = this.#db.prepare("SELECT * FROM owed WHERE payment = ?").get(payment) as (Omit<Owed, "sold" | "reported"> & { sold: number; reported: number }) | undefined;
    return r && { ...r, sold: r.sold === 1, reported: r.reported === 1 };
  }
  owedSold(payment: string, tx: string) {
    this.#db.prepare("UPDATE owed SET sold = 1, tx = ? WHERE payment = ?").run(tx, payment);
  }
  owedReported(payment: string) {
    this.#db.prepare("UPDATE owed SET reported = 1 WHERE payment = ?").run(payment);
  }
  settledUp(payment: string) {
    this.#db.prepare("DELETE FROM owed WHERE payment = ?").run(payment);
  }
  /**
   * The ones older than `before` that nobody has been told about; each is returned once. They stay as long as their payment can be sent again
   * (`until`: a few minutes, for one through Circle Gateway a week), because then it still brings the answer.
   */
  overdue(before: number, now: number): Owed[] {
    const old = (this.#db.prepare("SELECT payment FROM owed WHERE at < ? AND (reported = 0 OR until < ?) ORDER BY at").all(before, now) as { payment: string }[]).map((r) => this.owed(r.payment)!);
    for (const { payment } of old) this.owedReported(payment);
    this.#db.prepare("DELETE FROM owed WHERE at < ? AND until < ?").run(before, now);
    return old.filter((o) => !o.reported);
  }

  /** How far the watching of an endpoint's new rules has come (trial.ts). With `put`: kept. */
  trial<T>(id: string, put?: T, now = 0): T | undefined {
    if (put) this.#db.prepare("INSERT INTO trials (id, at, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET at = excluded.at, data = excluded.data").run(id, now, JSON.stringify(put));
    const r = put ? undefined : (this.#db.prepare("SELECT data FROM trials WHERE id = ?").get(id) as { data: string } | undefined);
    return put ?? (r && (JSON.parse(r.data) as T));
  }
  /** Rows older than a year are the panel's to keep. */
  prune(now: number) {
    this.#db.prepare("DELETE FROM usage WHERE day < ?").run(dayOf(now - 400 * 86_400));
  }
  close() {
    this.#db.close();
  }
}
