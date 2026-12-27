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
        PRIMARY KEY (account, api, day));`);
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
  /** Rows older than a year are the panel's to keep. */
  prune(now: number) {
    this.#db.prepare("DELETE FROM usage WHERE day < ?").run(dayOf(now - 400 * 86_400));
  }
  close() {
    this.#db.close();
  }
}
