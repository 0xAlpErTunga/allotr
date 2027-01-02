// Sellers who aren't ours: anyone on the internet with an x402 address can be paid by our users' agents, without having signed up here.
// This looks at what is known about each one, tells the admins what looks wrong, and answers whether Allotr is closed to a seller.
// It closes nothing by itself. A site can look bad and be honest (every security service names the crimes it finds), and anyone can write
// somebody else's payment address on their own page to get them into trouble: an admin looks and decides (guard-panel.ts).
//
// Looked at: the texts of every catalog entry our agents and the Market page are shown, the seller directory, and what kind of thing (text,
// picture, file) came for a payment. What is in an answer is never looked at, and no page of a seller is opened.
//
//   faces    asks a buyer for another wallet, or for more, than it shows in the catalogs and to our own look (new-sellers.ts)   email
//   urgent   words of child abuse                                                                       urgent email at once
//   words    words of another crime, unless the text is clearly about something harmless                email
//   linked   a closed seller's payment address at another site, or another address at a closed site      email
//   kind     a picture, video or archive came although the entry promises data and mentions nothing such  email, once per seller
//
// How many of each are reported, and what counts as harmless: guard-limits.ts. The words: scan.ts of the sell proxy.

import type { DatabaseSync } from "node:sqlite";
import { formatUnits } from "viem";
import { normalizeHost, unlistableWord } from "@allotrxyz/shared";
import { siteOf, type SellerBlocks, type BlockTarget } from "@allotrxyz/facilitator-app/billing";
import { isUrgent, wordIn } from "@allotrxyz/sell-proxy/scan";
import type { NotifyAdmins } from "./admin-mail.ts";
import type { BazaarEntry, BazaarSource } from "./bazaar.ts";
import type { DirectoryStore } from "./directory.ts";
import { LIMITS } from "./guard-limits.ts";
import { OPEN_HISTORY, type HistorySeal } from "./history-seal.ts";
import type { Faces } from "./new-sellers.ts";
import { clean } from "./market.ts";

const DAY = 86_400;
const MORE = " (there may be more under ";
const MOST = LIMITS.sellers; // emails, and findings that wait for an admin: anyone can make up names. The rest is on the page

const SCHEMA = `
CREATE TABLE IF NOT EXISTS guard_sellers (
  host TEXT PRIMARY KEY, name TEXT NOT NULL, about TEXT NOT NULL, pay_to TEXT NOT NULL, output TEXT, kinds TEXT NOT NULL,
  first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, changed INTEGER NOT NULL, changed_at INTEGER
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS guard_findings (
  id INTEGER PRIMARY KEY, host TEXT NOT NULL, site TEXT NOT NULL, rule TEXT NOT NULL, detail TEXT NOT NULL, pay_to TEXT, at INTEGER NOT NULL,
  state TEXT NOT NULL, by TEXT, decided_at INTEGER, UNIQUE (host, rule, detail)
);
CREATE INDEX IF NOT EXISTS guard_findings_state ON guard_findings (state, id);
CREATE INDEX IF NOT EXISTS guard_findings_site ON guard_findings (site, rule, at);
CREATE TABLE IF NOT EXISTS guard_seller_pays (pay_to TEXT NOT NULL, host TEXT NOT NULL, PRIMARY KEY (pay_to, host)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS guard_seller_pays_host ON guard_seller_pays (host);
`;

export type WatchRule = "urgent" | "words" | "linked" | "kind" | "faces";
export type Finding = { id: number; host: string; rule: WatchRule; detail: string; payTo: string | null; at: number; state: "new" | "dismissed" | "blocked"; by: string | null; decidedAt: number | null };
/** What is known of a seller. `kinds`: how many answers of each kind came; `changed`: how often its text did. */
export type KnownSeller = { host: string; name: string; about: string; payTo: string[]; output: string | null; kinds: Record<string, number>; firstAt: number; lastAt: number; changed: number; changedAt: number | null };
export type Buyer = { account: string; deleted: boolean; payments: number; total: string; firstAt: number; lastAt: number; tasks: number; urls: { url: string; payments: number }[] };

type SellerRow = { host: string; name: string; about: string; pay_to: string; output: string | null; kinds: string; first_at: number; last_at: number; changed: number; changed_at: number | null };
type FindingRow = { id: number; host: string; rule: string; detail: string; pay_to: string | null; at: number; state: string; by: string | null; decided_at: number | null };

/** Services against a crime name it. */
const HARMLESS = LIMITS.harmless.length ? new RegExp(`\\b(?:${LIMITS.harmless.join("|")})\\b`, "i") : undefined;
const FILE_WORDS = /\b(?:image|images|picture|pictures|photo|photos|png|jpe?g|svg|gif|video|videos|mp4|audio|mp3|speech|voice|music|pdf|file|files|download|zip|archive|chart|charts|qr|render\w*|draw\w*|generat\w*|art|avatar|logo|screenshot|media|map|maps|card|poster|document)s?\b/i;
const NOT_DATA = new Set(["image", "video", "archive"]);

/** The word that makes this text a matter for the admins, if there is one. */
export function badWord(text: string): { rule: "urgent" | "words"; word: string } | undefined {
  const word = wordIn(new TextEncoder().encode(text.slice(0, MOST.text * 2)));
  if (!word) return undefined;
  if (isUrgent(word)) return { rule: "urgent", word };
  // Betting and adult services aren't listed here, which their catalogs filter sees to (bazaar.ts); that isn't a crime to report
  if (unlistableWord({ description: text }) || HARMLESS?.test(text)) return undefined;
  return { rule: "words", word };
}

export class SellerWatch {
  readonly #db: DatabaseSync;
  readonly #seal: HistorySeal;
  readonly #blocks: SellerBlocks;
  readonly #notify: NotifyAdmins;
  readonly #log: (line: string) => void;
  readonly #now: () => number;
  readonly #ours: readonly string[];
  readonly #fresh = new Map<string, string>(); // host → what was last looked at, so that a search doesn't mean 20 writes
  readonly #accountsAt: (host: string) => readonly string[];
  #today = { day: 0, count: 0, urgent: 0 };

  constructor(o: { db: DatabaseSync; seal?: HistorySeal; blocks: SellerBlocks; notify: NotifyAdmins; log: (line: string) => void; ours?: readonly string[]; now?: () => number;
    /** Whose site this is, if they have an account here. */
    accountsAt?: (host: string) => readonly string[] }) {
    this.#db = o.db;
    this.#seal = o.seal ?? OPEN_HISTORY;
    this.#blocks = o.blocks;
    this.#notify = o.notify;
    this.#log = o.log;
    this.#ours = o.ours ?? [];
    this.#accountsAt = o.accountsAt ?? (() => []);
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    o.db.exec(SCHEMA);
  }

  /** Is this site or address closed? A site whose account here is closed counts too, whatever it is called now. */
  closed(host: string, payTo?: string): BlockTarget | undefined {
    const hit = this.#blocks.blocked({ host, ...(payTo ? { payTo } : {}) });
    if (hit || !host) return hit;
    const shut = this.#blocks.accounts(), site = normalizeHost(host);
    return shut.size && this.#accountsAt(site).some((a) => shut.has(a)) ? { kind: "host", value: site } : undefined;
  }

  /** Somebody proved that a closed site or address is theirs and wanted to sell through us again. It was refused. */
  cameBack(s: { account: string; host: string; payTo?: string }): void {
    this.safely(() => this.#found(normalizeHost(s.host), "linked", `account ${s.account} is closed or belongs to a closed seller, and tried to offer this here again; it was refused`, s.payTo));
  }

  safely(job: () => void) {
    try {
      job();
    } catch (e) {
      this.#log(`seller watch: ${(e as Error).message.slice(0, 160)}`); // never in the way of a search or a payment
    }
  }

  /** A seller as a catalog or the directory shows it. */
  seen(s: { host: string; name?: string; text?: string; payTo?: readonly string[]; output?: string; path?: string }): void {
    const host = normalizeHost(s.host);
    if (this.#ours.some((o) => host === o || host.endsWith(`.${o}`))) return;
    const name = clean(s.name, 120), about = clean(s.text, MOST.text), pays = [...new Set((s.payTo ?? []).map((p) => p.toLowerCase()))].sort();
    const now = this.#now();
    const mark = JSON.stringify([name, about, pays, s.path, s.output]);
    if (this.#fresh.get(host) === mark) return;
    if (this.#fresh.size > 20_000) this.#fresh.clear();
    this.#fresh.set(host, mark);

    const old = this.#row(host);
    if (!old && (this.#db.prepare("SELECT COUNT(*) AS n FROM guard_sellers").get() as { n: number }).n >= MOST.known) {
      this.#db.prepare("DELETE FROM guard_sellers WHERE host IN (SELECT host FROM guard_sellers WHERE kinds = '{}' ORDER BY last_at LIMIT 1000)").run();
      this.#db.prepare("DELETE FROM guard_seller_pays WHERE host NOT IN (SELECT host FROM guard_sellers)").run();
    }
    const all = [...new Set([...(old ? (JSON.parse(old.pay_to) as string[]) : []), ...pays])].slice(-50);
    // One site has many entries with a text each: another text only counts as a change when it isn't one we had within a day
    const changed = old && old.about !== about && now - (old.changed_at ?? old.first_at) >= DAY;
    this.#db.prepare(
      `INSERT INTO guard_sellers (host, name, about, pay_to, output, kinds, first_at, last_at, changed, changed_at) VALUES (?, ?, ?, ?, ?, '{}', ?, ?, 0, NULL)
       ON CONFLICT(host) DO UPDATE SET name = excluded.name, about = excluded.about, pay_to = excluded.pay_to, output = COALESCE(excluded.output, output), last_at = excluded.last_at,
         changed = changed + ?, changed_at = CASE WHEN ? THEN excluded.last_at ELSE changed_at END`,
    ).run(host, name || old?.name || "", about, JSON.stringify(all), s.output ?? null, now, now, changed ? 1 : 0, changed ? 1 : 0);
    this.#paidAt(host, all, old ? (JSON.parse(old.pay_to) as string[]) : []);

    const bad = badWord(`${host.replaceAll(".", " ")} ${s.path ?? ""} ${name} ${about}`);
    if (bad) this.#found(host, bad.rule, `"${bad.word}": ${around(`${s.path ?? ""} ${name} ${about}`, bad.word)}`, pays[0]);
    this.#links(host, pays);
  }

  /** The same addresses the other way round: who takes money there is asked for each address on the Admin page. */
  #paidAt(host: string, now: readonly string[], before: readonly string[]): void {
    const put = this.#db.prepare("INSERT OR IGNORE INTO guard_seller_pays (pay_to, host) VALUES (?, ?)"), drop = this.#db.prepare("DELETE FROM guard_seller_pays WHERE pay_to = ? AND host = ?");
    for (const p of now) if (!before.includes(p)) put.run(p, host);
    for (const p of before) if (!now.includes(p)) drop.run(p, host);
  }

  #links(host: string, pays: readonly string[]): void {
    const shut = this.closed(host);
    for (const p of pays) {
      const wallet = this.closed("", p);
      if (wallet && !shut) this.#found(host, "linked", `it takes payments at ${p}, the address of a closed seller`, p);
      else if (shut && !wallet) this.#found(host, "linked", `the closed site ${shut.value} now shows the payment address ${p}`, p);
    }
  }

  /** A paid answer arrived: only what kind of thing it was. */
  bought(b: { host: string; payTo: string; type: string; bytes: number }): void {
    this.safely(() => {
      const host = normalizeHost(b.host), now = this.#now();
      if (this.#ours.some((o) => host === o || host.endsWith(`.${o}`))) return;
      if (!this.#row(host)) this.#db.prepare("INSERT OR IGNORE INTO guard_sellers (host, name, about, pay_to, output, kinds, first_at, last_at, changed, changed_at) VALUES (?, '', '', ?, NULL, '{}', ?, ?, 0, NULL)").run(host, "[]", now, now);
      const r = this.#row(host)!, kinds = JSON.parse(r.kinds) as Record<string, number>;
      kinds[b.type] = (kinds[b.type] ?? 0) + 1;
      const had = JSON.parse(r.pay_to) as string[], pays = [...new Set([...had, b.payTo.toLowerCase()])].slice(-50);
      this.#paidAt(host, pays, had);
      this.#db.prepare("UPDATE guard_sellers SET kinds = ?, pay_to = ?, last_at = ? WHERE host = ?").run(JSON.stringify(kinds), JSON.stringify(pays), now, host);
      // Nobody can be blamed for a file an entry doesn't exist for: only a promise that wasn't kept counts
      if (NOT_DATA.has(b.type) && r.output && /^(?:json|text)/i.test(r.output) && !FILE_WORDS.test(`${r.name} ${r.about}`)) this.#found(host, "kind", `it promises ${r.output} and sent a file (${b.type})`, b.payTo);
      this.#links(host, [b.payTo.toLowerCase()]);
    });
  }

  /** A buyer was asked for something else than the seller shows. Which buyer isn't kept: it says nothing about the seller. */
  faces(f: Faces): void {
    this.safely(() => {
      const host = normalizeHost(f.host), now = this.#now();
      if (this.#ours.some((o) => host === o || host.endsWith(`.${o}`))) return;
      if (!this.#row(host)) this.#db.prepare("INSERT OR IGNORE INTO guard_sellers (host, name, about, pay_to, output, kinds, first_at, last_at, changed, changed_at) VALUES (?, '', '', '[]', NULL, '{}', ?, ?, 0, NULL)").run(host, now, now);
      const usdc = (v: bigint) => `${formatUnits(v, 6)} USDC`;
      this.#found(host, "faces", f.what === "price" ? `it shows ${usdc(f.shownAmount)} and asked a buyer for ${usdc(f.amount)}`
        : f.now === "other" ? `it shows the wallet ${f.shownPayTo} and names another one every time it is asked`
        : `it shows the wallet ${f.shownPayTo} and asked a buyer to pay ${f.payTo}${f.now === "old" ? "; asked again without a buyer, it still shows the old one" : f.now === "new" ? "; asked again, it shows the new one to us too: it may just have moved" : ""}`, f.payTo);
    });
  }

  #found(host: string, rule: WatchRule, detail: string, payTo?: string): void {
    const now = this.#now(), site = siteOf(host);
    // One word can stand in a thousand entries of a site: one is enough until an admin has decided, and what they waved through stays so for
    // that word. And one owner can have a thousand names under a site; a few are enough to look at it.
    const same = rule === "linked" || rule === "kind" || rule === "faces" ? detail : detail.slice(0, detail.indexOf('":') + 2);
    if (rule !== "linked" && this.#db.prepare("SELECT 1 FROM guard_findings WHERE site = ? AND host = ? AND rule = ? AND at > ? AND (state = 'new' OR substr(detail, 1, ?) = ?)").get(site, host, rule, now - 30 * DAY, same.length, same)) return;
    if (this.#db.prepare("SELECT 1 FROM guard_findings WHERE host = ? AND rule = ? AND (detail = ? OR substr(detail, 1, ?) = ?)").get(host, rule, detail, detail.length + MORE.length, detail + MORE)) return;
    const waiting = (this.#db.prepare("SELECT COUNT(*) AS n FROM guard_findings WHERE site = ? AND rule = ? AND at > ? AND state = 'new'").get(site, rule, now - 30 * DAY) as { n: number }).n;
    const enough = rule === "linked" ? MOST.linksPerSite : MOST.perSite;
    if (waiting >= enough) return;
    if (waiting === enough - 1) detail += `${MORE}${site}: look at all of it)`;
    if (rule !== "urgent" && (this.#db.prepare("SELECT COUNT(*) AS n FROM guard_findings WHERE state = 'new'").get() as { n: number }).n >= MOST.waiting) return;
    const put = this.#db.prepare("INSERT OR IGNORE INTO guard_findings (host, site, rule, detail, pay_to, at, state) VALUES (?, ?, ?, ?, ?, ?, 'new')").run(host, site, rule, detail.slice(0, 600), payTo ?? null, now);
    if (!put.changes) return;
    this.#log(`seller watch: ${host} ${rule}: ${detail.slice(0, 200)}`);
    const day = Math.floor(now / DAY);
    if (this.#today.day !== day) this.#today = { day, count: 0, urgent: 0 };
    const most = rule === "urgent" ? MOST.urgentMails : MOST.mails, sent = rule === "urgent" ? ++this.#today.urgent : ++this.#today.count;
    if (sent > most) return;
    const [subject, tr] = MAIL[rule];
    this.#notify(`${subject}: ${host}`, [
      tr,
      `Site: ${host}${payTo ? `\nÖdeme adresi: ${payTo}` : ""}\nGörülen: ${detail}`,
      ...(rule === "urgent" ? ["Siteyi açma ve içeriğe bakma: böyle bir içeriği görmek için bile indirmek suç olabilir. Yazılardan emin değilsen önce kapat, sonra bildir."] : []),
      "Hiçbir şey kendiliğinden kapatılmadı. Karar için: panelde Yönetim, Güvenlik.",
      ...(sent === most ? ["Bugün bu konudaki son e-posta bu; sonrakiler yalnızca Güvenlik sayfasında."] : []),
      `In English: a seller outside Allotr looks suspicious (${rule}). Nothing was blocked; decide on the Admin page.`,
    ].join("\n\n"), rule === "urgent" ? { urgent: true, phone: false } : { alert: true });
  }

  #row(host: string): SellerRow | undefined {
    return this.#db.prepare("SELECT * FROM guard_sellers WHERE host = ?").get(host) as SellerRow | undefined;
  }
  static #seller = (r: SellerRow): KnownSeller => ({
    host: r.host, name: r.name, about: r.about, payTo: JSON.parse(r.pay_to) as string[], output: r.output, kinds: JSON.parse(r.kinds) as Record<string, number>,
    firstAt: r.first_at, lastAt: r.last_at, changed: r.changed, changedAt: r.changed_at,
  });
  known(host: string): KnownSeller | undefined {
    const r = this.#row(normalizeHost(host));
    return r && SellerWatch.#seller(r);
  }
  /** Sites seen with this payment address. */
  at(payTo: string): KnownSeller[] {
    return (this.#db.prepare("SELECT s.* FROM guard_seller_pays p JOIN guard_sellers s ON s.host = p.host WHERE p.pay_to = ? ORDER BY s.last_at DESC LIMIT 100").all(payTo.toLowerCase()) as SellerRow[]).map(SellerWatch.#seller);
  }
  /** The other sites a closing of this one would close with it. */
  under(host: string): { count: number; hosts: string[] } {
    const end = `.${normalizeHost(host)}`;
    const all = this.#db.prepare("SELECT host FROM guard_sellers WHERE substr(host, -?) = ? ORDER BY last_at DESC").all(end.length, end) as { host: string }[];
    return { count: all.length, hosts: all.slice(0, 20).map((r) => r.host) };
  }

  /** How many there are in all. */
  count(state: Finding["state"] = "new"): number {
    return (this.#db.prepare("SELECT COUNT(*) AS n FROM guard_findings WHERE state = ?").get(state) as { n: number }).n;
  }
  findings(state: Finding["state"] = "new", limit = 100): Finding[] {
    return (this.#db.prepare("SELECT * FROM guard_findings WHERE state = ? ORDER BY rule = 'urgent' DESC, id DESC LIMIT ?").all(state, limit) as FindingRow[]).map((r) => ({
      id: r.id, host: r.host, rule: r.rule as WatchRule, detail: r.detail, payTo: r.pay_to, at: r.at, state: r.state as Finding["state"], by: r.by, decidedAt: r.decided_at,
    }));
  }
  dismiss(id: number, by: string): boolean {
    return Number(this.#db.prepare("UPDATE guard_findings SET state = 'dismissed', by = ?, decided_at = ? WHERE id = ? AND state = 'new'").run(by, this.#now(), id).changes) > 0;
  }
  /** After a block: what was found about these sites is dealt with. */
  settled(targets: readonly BlockTarget[], by: string): void {
    for (const f of this.findings("new", -1))
      if (targets.some((t) => (t.kind === "host" && (f.host === t.value || f.host.endsWith(`.${t.value}`))) || (t.kind === "payTo" && f.payTo?.toLowerCase() === t.value)))
        this.#db.prepare("UPDATE guard_findings SET state = 'blocked', by = ?, decided_at = ? WHERE id = ?").run(by, this.#now(), f.id);
  }

  /** What a catalog said that made us look at this site, in its own words: what it says now can be something else. */
  suspected(host: string): string | undefined {
    const r = this.#db.prepare("SELECT detail FROM guard_findings WHERE (host = ? OR host LIKE ? ESCAPE '!') AND rule IN ('urgent', 'words') AND state != 'dismissed' ORDER BY rule = 'urgent' DESC, id DESC LIMIT 1")
      .get(host, `%.${host.replace(/[_%!]/g, "!$&")}`) as { detail: string } | undefined;
    return r?.detail.replace(/^"[^"]*": /, "").split(MORE)[0];
  }
  /** Where our users' payments to this site went, the most used first. What it lists itself can be anybody's address. */
  async paidAt(host: string): Promise<string[]> {
    const by = new Map<string, number>(), ask = this.#db.prepare("SELECT url, pay_to AS payTo, COUNT(*) AS n FROM history WHERE account = ? AND kind = 'payment' AND pay_to IS NOT NULL AND url IS NOT NULL GROUP BY url, pay_to");
    for await (const account of this.#accounts())
      for (const r of ask.all(account) as { url: string; payTo: string; n: number }[]) {
        if (!`.${hostOf(this.#seal.open(account, "url", r.url))}`.endsWith(`.${host}`)) continue;
        const payTo = this.#seal.open(account, "payTo", r.payTo).toLowerCase();
        by.set(payTo, (by.get(payTo) ?? 0) + r.n);
      }
    return [...by].sort((a, b) => b[1] - a[1]).map(([p]) => p);
  }
  /** Everybody in the history, one after the other over the index, with a rest in between: what is encrypted has to be opened here, and this is the process that serves the payments. */
  async *#accounts(): AsyncGenerator<string> {
    const next = this.#db.prepare("SELECT MIN(account) AS account FROM history WHERE account > ?");
    for (let a: string | null = ""; (a = (next.get(a) as { account: string | null }).account) !== null; ) {
      yield a;
      await new Promise((r) => setImmediate(r));
    }
  }

  /** Whose agents paid this seller, by our own records. Deleted accounts are one row each, with no way back to who it was. */
  async buyers(targets: readonly BlockTarget[]): Promise<Buyer[]> {
    const hosts = new Set(targets.filter((t) => t.kind === "host").map((t) => t.value)), pays = targets.filter((t) => t.kind === "payTo").map((t) => t.value);
    if (!hosts.size && !pays.length) return [];
    type Row = { account: string; url: string; pay_to: string | null; n: number; total: number; first: number; last: number; tasks: string | null };
    const sum = "SELECT account, url, pay_to, COUNT(*) AS n, SUM(CAST(amount AS INTEGER)) AS total, MIN(at) AS first, MAX(at) AS last, group_concat(DISTINCT task_id) AS tasks FROM history WHERE account = ? AND kind = 'payment' AND url IS NOT NULL";
    const urls = this.#db.prepare("SELECT DISTINCT url FROM history WHERE account = ? AND kind = 'payment' AND url IS NOT NULL");
    const visited = this.#db.prepare(`${sum} AND url IN (SELECT value FROM json_each(?)) GROUP BY url, pay_to`), paid = this.#db.prepare(`${sum} AND lower(pay_to) = lower(?) GROUP BY url, pay_to`);
    const found = new Map<string, Row>();
    for await (const account of this.#accounts()) {
      const inside = !hosts.size ? [] : (urls.all(account) as { url: string }[]).map((u) => u.url).filter((u) => {
        const parts = hostOf(this.#seal.open(account, "url", u)).split(".");
        return parts.some((_, i) => hosts.has(parts.slice(i).join(".")));
      });
      const rows = [...pays.flatMap((p) => paid.all(account, this.#seal.seal(account, "payTo", p)) as Row[]), ...(inside.length ? (visited.all(account, JSON.stringify(inside)) as Row[]) : [])];
      for (const r of rows) found.set(JSON.stringify([account, r.url, r.pay_to]), { ...r, url: this.#seal.open(account, "url", r.url) });
    }
    const rows = found.values();
    const by = new Map<string, Buyer & { tasksSeen: Set<string>; sum: bigint }>();
    for (const r of rows) {
      const b = by.get(r.account) ?? { account: r.account, deleted: r.account.startsWith("deleted-"), payments: 0, total: "0", firstAt: r.first, lastAt: r.last, tasks: 0, urls: [], tasksSeen: new Set<string>(), sum: 0n };
      b.payments += r.n;
      b.sum += BigInt(r.total);
      b.firstAt = Math.min(b.firstAt, r.first);
      b.lastAt = Math.max(b.lastAt, r.last);
      for (const t of r.tasks?.split(",") ?? []) b.tasksSeen.add(t);
      const u = b.urls.find((x) => x.url === r.url);
      if (u) u.payments += r.n;
      else b.urls.push({ url: r.url, payments: r.n });
      by.set(r.account, b);
    }
    return [...by.values()].sort((a, b) => b.payments - a.payments).map(({ tasksSeen, sum, ...b }) => ({ ...b, total: sum.toString(), tasks: tasksSeen.size, urls: b.urls.sort((x, y) => y.payments - x.payments).slice(0, 20) }));
  }
}

const hostOf = (url: string): string => {
  try {
    return normalizeHost(new URL(url).hostname);
  } catch {
    return "";
  }
};

// These two are made before the watch is (main.ts), so they ask for it each time.

/** The catalogs without closed sellers; whatever else they show is looked at on the way. */
export const openCatalog = (source: BazaarSource, watch: () => SellerWatch | undefined): BazaarSource => ({
  search: async (query, limit) => {
    const all = await source.search(query, limit), w = watch();
    if (!w) return all;
    return all.filter((e: BazaarEntry) => {
      const u = new URL(e.url);
      w.safely(() => w.seen({
        host: u.hostname, path: u.pathname, text: [e.description ?? "", ...(e.tags ?? [])].join(" "),
        ...(e.serviceName ? { name: e.serviceName } : {}), ...(e.payTo ? { payTo: [e.payTo] } : {}), ...(e.output ? { output: e.output } : {}),
      }));
      return !w.closed(u.hostname, e.payTo);
    });
  },
});

/** The same two for our own search (search/service.ts): which of the two is closed, and a look at what came up. */
export const shutKinds = (w: SellerWatch | undefined, host: string, payTo: string): { kind: "host" | "payTo" }[] =>
  [...(w?.closed("", payTo) ? [{ kind: "payTo" as const }] : []), ...(w?.closed(host) ? [{ kind: "host" as const }] : [])];
export const seenInSearch = (w: SellerWatch | undefined, l: { url: string; name?: string; description?: string; tags?: readonly string[]; payTo: string }): void => {
  const u = new URL(l.url);
  w?.safely(() => w.seen({ host: u.hostname, path: u.pathname, text: [l.description ?? "", ...(l.tags ?? [])].join(" "), payTo: [l.payTo], ...(l.name ? { name: l.name } : {}) }));
};

/** The seller directory without closed sellers in its lists. Asking for one by name still answers: a payment to it is refused anyway. */
export const openDirectory = (store: DirectoryStore, watch: () => SellerWatch | undefined): DirectoryStore => ({
  get: (d) => store.get(d), byAccount: (a) => store.byAccount(a), remove: (a, d) => store.remove(a, d), due: (b, l) => store.due(b, l),
  put: (e) => {
    const ok = store.put(e), w = watch();
    w?.safely(() => w.seen({ host: e.domain, name: e.serviceName, text: e.description, payTo: e.payTo }));
    return ok;
  },
  search: (o) => {
    const w = watch();
    return store.search(o).filter((e) => o.includeClosed || !w || (!w.closed(e.domain) && !e.payTo.some((p) => w.closed("", p))));
  },
});

/** A few words on both sides of what was found, from the seller's own public text. */
function around(text: string, word: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const i = flat.toLowerCase().indexOf(word.split(" ")[0]!);
  return i < 0 ? clean(flat, 160) : clean(flat.slice(Math.max(0, i - 80), i + 120), 200);
}

const MAIL: Record<WatchRule, [string, string]> = {
  urgent: ["Çocuk istismarı olabilir", "Dışarıdaki bir satıcının kendi tanıtım yazısında çocuk istismarını anlatan bir kelime geçiyor. Bunu engelleyen bir filtre servisi de olabilir (ölçtüğümüzde tek örnek öyleydi), ama önce buna bak."],
  words: ["Yasadışı bir şey satıyor olabilir", "Dışarıdaki bir satıcının tanıtım yazısında suçla ilgili bir kelime geçiyor ve yazı bir güvenlik ya da haber servisine benzemiyor."],
  linked: ["Kapattığın satıcı geri dönmüş olabilir", "Kapattığın bir satıcının ödeme adresi başka bir sitede ya da kapattığın sitede yeni bir ödeme adresi görüldü. Dikkat: herkes sayfasına başkasının adresini yazabilir, bu yüzden tek başına kanıt değil."],
  faces: ["Bize başka, alıcıya başka görünüyor", "Dışarıdaki bir satıcı, aramada gösterdiğinden başka bir cüzdana ya da belirgin biçimde yüksek bir fiyata ödeme istedi. Kullanıcı onaylamadan ödeme yapılmaz; her seferinde başka cüzdan söyleyen satıcıya ise en fazla 0,05 USDC ödenebilir. Dürüst bir satıcı da cüzdanını ya da fiyatını değiştirmiş olabilir."],
  kind: ["Söylediğinden başka bir şey gönderiyor", "Dışarıdaki bir satıcı veri sattığını yazıyor ama bir alışta dosya gönderdi (resim, video ya da arşiv). İçine bakılmadı."],
};
