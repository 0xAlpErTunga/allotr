// "Report a problem": a buyer tells us that what a seller sent was empty, off the question, wrong or illegal.
//
//   POST /api/purchases/report              { id, reason, text }   one of the account's own payments (session + CSRF)
//   GET  /api/purchases/reports             the payments the account has already reported
//   GET  /api/admin/buyer-reports           per site: who reported, what they paid, what this service itself saw (admins only)
//   POST /api/admin/buyer-reports/reviewed  { host }   looked at: counting starts again from here (admins only)
//
// A report never does anything to a seller. It is a claim: the buyer may be wrong, or a rival. Only an admin acts, by hand, with
// the decisions that already exist (reputation.ts, sell.ts). What makes it worth reading:
//   - only a payment that really went out of the account can be reported, and only once;
//   - one account counts once per site, however often it reports;
//   - next to the claim stands what can't be made up: what each account has paid there and to other sellers, how many answers this
//     service itself saw arrive empty (answer.ts), and for an API sold without code what it answers when we call it.

import type { DatabaseSync } from "node:sqlite";
import type { Context, Hono } from "hono";
import { ApiError, capMap, MAX_LIMITER_KEYS, normalizeHost } from "@allotrxyz/shared";
import type { NotifyAdmins } from "./admin-mail.ts";
import type { OddAnswer } from "./answer.ts";
import type { PanelHelpers } from "./facilitator-panel.ts";
import { OPEN_HISTORY, SITES_ACCOUNT, type HistorySeal, type Word } from "./history-seal.ts";

export const REPORT_REASONS = ["empty", "unrelated", "wrong", "illegal", "other"] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];
const DAY = 24 * 3600;
export const REPORTABLE_SECONDS = 90 * DAY; // how old a payment may be
export const MAIL_ACCOUNTS = 3; // different accounts before the summary email
const KEEP_SECONDS = 365 * DAY;
const MAX_TEXT = 500;
const PER_DAY = 20; // reports of one account
const ILLEGAL_MAILS_PER_DAY = 5; // in all; per site it's one

export type BuyerReport = {
  payment: number; account: string; at: number; host: string; url: string; payTo: string | null; amount: string; tx: string | null;
  paidAt: number; answer: OddAnswer | null; reason: ReportReason; text: string;
};
/** What an API sold without code answered when we called it after a report: "ok", or why it couldn't be delivered. */
export type Tried = { at: number; result: string };
export type SiteReports = {
  host: string;
  accounts: number; // different accounts since the last look
  open: boolean;
  reviewedAt: number | null;
  tried: Tried | null;
  noCode: boolean; // sold without code: sales are stopped in the Sellers tab
  payments: number; buyers: number; // paid through this service in the last 90 days
  odd: number; oddBuyers: number; // of those, answered with nothing or only an error
  reports: (BuyerReport & { paidHere: string; paidElsewhere: string })[];
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS buyer_reports (
  payment INTEGER PRIMARY KEY, account TEXT NOT NULL, at INTEGER NOT NULL, host TEXT NOT NULL, url TEXT NOT NULL, pay_to TEXT,
  amount TEXT NOT NULL, tx TEXT, paid_at INTEGER NOT NULL, answer TEXT, reason TEXT NOT NULL, text TEXT NOT NULL
);
DROP INDEX IF EXISTS buyer_reports_host; -- encrypted: each account has its own word for the same site
CREATE INDEX IF NOT EXISTS buyer_reports_account ON buyer_reports (account, at);
CREATE TABLE IF NOT EXISTS buyer_report_sites (
  host TEXT PRIMARY KEY, reviewed_at INTEGER, reviewed_by TEXT, mailed_at INTEGER, illegal_mailed_at INTEGER, tried_at INTEGER, tried TEXT
);
`;
type Site = { host: string; reviewed_at: number | null; reviewed_by: string | null; mailed_at: number | null; illegal_mailed_at: number | null; tried_at: number | null; tried: string | null };
const COLUMNS = "payment, account, at, host, url, pay_to AS payTo, amount, tx, paid_at AS paidAt, answer, reason, text";

const hostOf = (url: string | null): string => {
  try {
    return url ? normalizeHost(new URL(url).hostname) : "";
  } catch {
    return "";
  }
};
/** Free text without control and direction characters. */
const clean = (s: string) => s.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();

export class BuyerReports {
  readonly #db: DatabaseSync;
  readonly #seal: HistorySeal;
  readonly #now: () => number;
  readonly #notify: NotifyAdmins;
  readonly #log: (line: string) => void;
  readonly #tryOut: ((url: string) => Promise<string>) | undefined;
  readonly #noCode: (host: string) => boolean;

  constructor(o: {
    db: DatabaseSync; seal?: HistorySeal; now?: () => number; notify?: NotifyAdmins; log?: (line: string) => void;
    noCode?: (host: string) => boolean;
    tryOut?: (url: string) => Promise<string>; // calls an API sold without code: "ok" or why not
  }) {
    this.#db = o.db;
    this.#seal = o.seal ?? OPEN_HISTORY;
    this.#db.exec(SCHEMA);
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.#notify = o.notify ?? (() => {});
    this.#log = o.log ?? (() => {});
    this.#tryOut = o.tryOut;
    this.#noCode = o.noCode ?? (() => false);
  }

  /** The payments this account has reported. */
  mine(account: string): number[] {
    return (this.#db.prepare("SELECT payment FROM buyer_reports WHERE account = ? ORDER BY payment DESC LIMIT 1000").all(account) as { payment: number }[]).map((r) => r.payment);
  }

  add(account: string, id: unknown, reason: unknown, text: unknown): { host: string; done: Promise<void> } {
    const note = typeof text === "string" ? clean(text) : "";
    if (!Number.isSafeInteger(id) || !REPORT_REASONS.includes(reason as ReportReason) || note.length > MAX_TEXT) throw new ApiError("bad_request", { detail: `id, a reason (${REPORT_REASONS.join(", ")}) and a text of at most ${MAX_TEXT} characters required` });
    const now = this.#now();
    // The payment is read from the account's own history: nothing about it comes from the request
    const p = this.#db.prepare("SELECT at, url, pay_to, amount, tx, NULLIF(answer, 'unseen') AS answer FROM history WHERE seq = ? AND account = ? AND kind = 'payment'").get(id as number, account) as
      { at: number; url: string | null; pay_to: string | null; amount: string; tx: string | null; answer: string | null } | undefined;
    const url = p?.url ? this.#seal.open(account, "url", p.url) : null, host = hostOf(url);
    if (!p || !host || p.at < now - REPORTABLE_SECONDS) throw new ApiError("report_unknown_payment", {}, 404);
    if (this.#db.prepare("SELECT 1 FROM buyer_reports WHERE payment = ?").get(id as number)) throw new ApiError("report_twice", {}, 409);
    if ((this.#db.prepare("SELECT COUNT(*) AS n FROM buyer_reports WHERE account = ? AND at > ?").get(account, now - DAY) as { n: number }).n >= PER_DAY) throw new ApiError("rate_limited", {}, 429);
    const to = (word: Word, v: string) => this.#seal.seal(account, word, v); // the payment's own words are encrypted already
    this.#db.prepare("INSERT INTO buyer_reports (payment, account, at, host, url, pay_to, amount, tx, paid_at, answer, reason, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id as number, account, now, to("text", host), p.url!, p.pay_to, p.amount, p.tx, p.at, p.answer, reason as string, to("text", note));
    this.#log(`buyer report: ${host} (${reason as string}) by account ${account}`);
    return { host, done: this.#follow(host, url!, reason as ReportReason).catch((e) => this.#log(`buyer report: ${host}: ${(e as Error).message}`)) };
  }

  /** Every site with reports: the ones to look at first, then the last ones looked at. */
  list(): SiteReports[] {
    const now = this.#now();
    const sites = new Map((this.#db.prepare("SELECT * FROM buyer_report_sites").all() as Site[]).map((s) => [this.#seal.open(SITES_ACCOUNT, "text", s.host), s]));
    const rows = (this.#db.prepare(`SELECT ${COLUMNS} FROM buyer_reports ORDER BY at DESC LIMIT 2000`).all() as BuyerReport[]).map((r): BuyerReport => {
      const open = (word: Word, v: string) => this.#seal.open(r.account, word, v);
      return { ...r, host: open("text", r.host), url: open("url", r.url), payTo: r.payTo && open("payTo", r.payTo), tx: r.tx && open("tx", r.tx), text: open("text", r.text) };
    });
    if (!rows.length) return [];
    const by = new Map<string, BuyerReport[]>();
    for (const r of rows) by.set(r.host, [...(by.get(r.host) ?? []), r]);
    // The addresses are encrypted, each account's in its own way: the database adds up by them, the sites are put together here
    const traffic = new Map<string, { payments: number; buyers: Set<string>; odd: number; oddBuyers: Set<string> }>();
    for (const t of this.#db.prepare("SELECT account, url, COUNT(*) AS payments, COUNT(NULLIF(answer, 'unseen')) AS odd FROM history WHERE kind = 'payment' AND at >= ? AND url IS NOT NULL GROUP BY account, url")
      .iterate(now - REPORTABLE_SECONDS) as Iterable<{ account: string; url: string; payments: number; odd: number }>) {
      const host = hostOf(this.#seal.open(t.account, "url", t.url));
      if (!by.has(host)) continue;
      const x = traffic.get(host) ?? { payments: 0, buyers: new Set<string>(), odd: 0, oddBuyers: new Set<string>() };
      traffic.set(host, x);
      x.payments += t.payments;
      x.odd += t.odd;
      x.buyers.add(t.account);
      if (t.odd) x.oddBuyers.add(t.account);
    }
    const paid = new Map<string, Map<string, bigint>>(); // account → site → paid in all
    for (const account of new Set(rows.map((r) => r.account))) {
      const sums = new Map<string, bigint>();
      for (const x of this.#db.prepare("SELECT url, SUM(CAST(amount AS INTEGER)) AS paid FROM history WHERE account = ? AND kind = 'payment' GROUP BY url").all(account) as { url: string | null; paid: number }[]) {
        const host = hostOf(x.url && this.#seal.open(account, "url", x.url));
        sums.set(host, (sums.get(host) ?? 0n) + BigInt(x.paid));
      }
      paid.set(account, sums);
    }
    const out = [...by].map(([host, reports]): SiteReports => {
      const s = sites.get(host), t = traffic.get(host);
      const fresh = reports.filter((r) => r.at > (s?.reviewed_at ?? 0));
      return {
        host, accounts: new Set(fresh.map((r) => r.account)).size, open: fresh.length > 0, reviewedAt: s?.reviewed_at ?? null,
        tried: s?.tried ? { at: s.tried_at!, result: s.tried } : null, noCode: this.#noCode(host),
        payments: t?.payments ?? 0, buyers: t?.buyers.size ?? 0, odd: t?.odd ?? 0, oddBuyers: t?.oddBuyers.size ?? 0,
        reports: (fresh.length ? fresh : reports).slice(0, 50).map((r) => {
          const sums = paid.get(r.account)!, here = sums.get(host) ?? 0n;
          return { ...r, paidHere: here.toString(), paidElsewhere: ([...sums.values()].reduce((a, b) => a + b, 0n) - here).toString() };
        }),
      };
    });
    const open = out.filter((x) => x.open).sort((a, b) => b.accounts - a.accounts || b.reports[0]!.at - a.reports[0]!.at);
    return [...open, ...out.filter((x) => !x.open).sort((a, b) => b.reviewedAt! - a.reviewedAt!).slice(0, 50)];
  }

  /** An admin has looked at it: only reports after this moment count from now on. */
  reviewed(host: unknown, by: string) {
    const h = typeof host === "string" ? normalizeHost(host) : "";
    if (!h || !this.#reported().some((r) => r.host === h)) throw new ApiError("not_found", {}, 404);
    this.#set(h, { reviewed_at: this.#now(), reviewed_by: by, mailed_at: null });
    this.#log(`buyer report: ${h} looked at by ${by}`);
  }

  /** Reports older than a year go. */
  prune() {
    const before = this.#now() - KEEP_SECONDS;
    this.#db.prepare("DELETE FROM buyer_reports WHERE at < ?").run(before);
    const still = new Set(this.#reported().map((r) => r.host)), drop = this.#db.prepare("DELETE FROM buyer_report_sites WHERE host = ?");
    for (const { host } of this.#db.prepare("SELECT host FROM buyer_report_sites").all() as { host: string }[]) if (!still.has(this.#seal.open(SITES_ACCOUNT, "text", host))) drop.run(host);
  }
  /** Who reported which site, and why. */
  #reported(): { account: string; host: string; at: number; reason: ReportReason }[] {
    return (this.#db.prepare("SELECT account, host, at, reason FROM buyer_reports").all() as { account: string; host: string; at: number; reason: ReportReason }[]).map((r) => ({ ...r, host: this.#seal.open(r.account, "text", r.host) }));
  }

  #site(host: string): Site | undefined {
    return this.#db.prepare("SELECT * FROM buyer_report_sites WHERE host = ?").get(this.#seal.seal(SITES_ACCOUNT, "text", host)) as Site | undefined;
  }
  #set(site: string, v: Partial<Omit<Site, "host">>) {
    const host = this.#seal.seal(SITES_ACCOUNT, "text", site);
    this.#db.prepare("INSERT OR IGNORE INTO buyer_report_sites (host) VALUES (?)").run(host);
    for (const [k, x] of Object.entries(v)) this.#db.prepare(`UPDATE buyer_report_sites SET ${k} = ? WHERE host = ?`).run(x, host);
  }

  /** After a report: call an API sold without code ourselves (once a day at most), and write to the admins when it's time. */
  async #follow(host: string, url: string, reason: ReportReason) {
    const now = this.#now();
    const before = this.#site(host);
    // Illegal content isn't called again: a copy of it is the last thing we want
    if (reason !== "illegal" && this.#tryOut && this.#noCode(host) && now - (before?.tried_at ?? 0) >= DAY) {
      this.#set(host, { tried_at: now, tried: "running" }); // a second report meanwhile doesn't call again
      this.#set(host, { tried: await this.#tryOut(url).catch(() => "setup") });
    }
    const s = this.#site(host);
    const rows = this.#reported().filter((r) => r.host === host && r.at > (s?.reviewed_at ?? 0));
    const accounts = new Set(rows.map((r) => r.account)).size;
    const counts = REPORT_REASONS.flatMap((r) => {
      const n = new Set(rows.filter((x) => x.reason === r).map((x) => x.account)).size;
      return n ? [`${LABEL[r]}: ${n}`] : [];
    }).join(", ");
    const where = `Read the reports in the panel's Admin page, under Reports. Nothing has been done to the seller; ${this.#noCode(host) ? "you can take the API off sale in the Sellers tab" : "you can put a warning on the site there"}.`;
    if (reason === "illegal") {
      const sent = (this.#db.prepare("SELECT COUNT(*) AS n FROM buyer_report_sites WHERE illegal_mailed_at > ?").get(now - DAY) as { n: number }).n;
      if (now - (s?.illegal_mailed_at ?? 0) < DAY || sent >= ILLEGAL_MAILS_PER_DAY) return;
      this.#set(host, { illegal_mailed_at: now });
      return this.#notify(`Allotr: illegal content reported at ${host}`, `A buyer says that ${host} sells something illegal. It is one buyer's claim, not checked.\n\n${where}`, { alert: true });
    }
    if (accounts < MAIL_ACCOUNTS || s?.mailed_at) return;
    this.#set(host, { mailed_at: now });
    const tried = s?.tried && s.tried !== "running" ? `\n\nWe called the API ourselves with its example: ${s.tried === "ok" ? "it answered" : `it couldn't be delivered (${s.tried})`}.` : "";
    this.#notify(`Allotr: ${accounts} buyers reported ${host}`, `${accounts} different accounts that paid ${host} reported a problem (${counts}).${tried}\n\n${where} There is no other email about this site until you mark it as looked at.`, { alert: true });
  }
}
const LABEL: Record<ReportReason, string> = { empty: "empty answer", unrelated: "not what was asked", wrong: "wrong data", illegal: "illegal content", other: "something else" };

type Helpers = Pick<PanelHelpers, "session" | "body" | "fail" | "error" | "now"> & { isAdmin: (account: string) => boolean };

export function mountBuyerReports(app: Hono<any>, h: Helpers, reports: BuyerReports) {
  const windows = new Map<string, { from: number; n: number }>();
  const slow = (account: string) => {
    const now = h.now(), w = windows.get(account);
    if (!w || now - w.from >= 60) return void (windows.set(account, { from: now, n: 1 }), capMap(windows, MAX_LIMITER_KEYS));
    return ++w.n > 30;
  };
  const admin = (c: Context, mutating: boolean) => {
    const { account } = h.session(c, mutating);
    if (!h.isAdmin(account)) throw h.error("not_found", {}, 404);
    return account;
  };
  const wrap = (f: (c: Context) => Promise<Response> | Response) => async (c: Context) => {
    try {
      c.header("Cache-Control", "no-store");
      return await f(c);
    } catch (e) {
      return h.fail(c, e);
    }
  };
  app.get("/api/purchases/reports", wrap((c) => c.json({ reported: reports.mine(h.session(c, false).account) })));
  app.post("/api/purchases/report", wrap(async (c) => {
    const { account } = h.session(c, true);
    if (slow(account)) throw h.error("rate_limited", {}, 429);
    const b = (await h.body(c)) as Record<string, unknown>;
    reports.add(account, b.id, b.reason, b.text); // the rest (a call, an email) goes on in the background
    return c.json({ ok: true, reported: reports.mine(account) });
  }));
  app.get("/api/admin/buyer-reports", wrap((c) => (admin(c, false), c.json({ sites: reports.list() }))));
  app.post("/api/admin/buyer-reports/reviewed", wrap(async (c) => {
    const by = admin(c, true);
    reports.reviewed(((await h.body(c)) as Record<string, unknown>).host, by);
    return c.json({ sites: reports.list() });
  }));
}
