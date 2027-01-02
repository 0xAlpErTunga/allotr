// What the security engine (guard.ts) reads from and keeps in the panel's database: every USDC authorization our agents' keys signed, the
// agents that can hold money, and a few counts. The tables aren't tied to the schema version: older code ignores them.

import type { DatabaseSync } from "node:sqlite";

import { asPaid, paidAs, type Known, type Signed } from "selflatch";
import { OPEN_HISTORY, type HistorySeal } from "./history-seal.ts";

export { noted } from "selflatch"; // the signer that writes into this list what it signs

const SCHEMA = `
CREATE TABLE IF NOT EXISTS guard_signed (agent TEXT NOT NULL, nonce TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (agent, nonce)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS guard_signed_at ON guard_signed (at);
CREATE INDEX IF NOT EXISTS history_paid_at ON history (at) WHERE kind = 'payment';
`;
/** The longest an authorization of ours is valid is minutes; this is how far back a scan may still have to look. */
const KEEP_SECONDS = 14 * 86_400;
const AT_ONCE = 5_000; // payments read in one piece

export type Crowd = { payTo: string; accounts: number; urls: string };

export class GuardStore {
  readonly #db: DatabaseSync;
  readonly #now: () => number;
  readonly #seal: HistorySeal;
  // When each address was first paid by anybody here. The database can't look that up: each account has its own encrypted word for it
  readonly #first = new Map<string, number>();
  #read = 0;
  readonly #usual = new Map<string, { at: number; n: number | undefined }>(); // spending(): what an account paid in its busiest hour; undefined: nothing ever

  constructor(db: DatabaseSync, now: () => number, seal: HistorySeal = OPEN_HISTORY) {
    this.#seal = seal;
    this.#db = db;
    this.#now = now;
    db.exec(SCHEMA);
    // Before, only the nonce was written down; such rows are gone after KEEP_SECONDS
    const has = new Set((db.prepare("PRAGMA table_info(guard_signed)").all() as { name: string }[]).map((c) => c.name));
    if (!has.has("until")) db.exec("ALTER TABLE guard_signed ADD COLUMN until INTEGER NOT NULL DEFAULT 0");
    if (!has.has("paid")) db.exec("ALTER TABLE guard_signed ADD COLUMN paid TEXT");
  }

  /** `what`: for whom and how much. Somebody with the key could otherwise take everything with a nonce of ours that was never cashed.
      Another amount for the same address under the same nonce (a refund asked for again at another fee) is one more of ours. */
  signed(agent: string, nonce: string, what?: Signed): void {
    const key = [agent.toLowerCase(), nonce.toLowerCase()] as const, until = Math.min(what?.until ?? 0, Number.MAX_SAFE_INTEGER);
    const { changes } = this.#db.prepare("INSERT OR IGNORE INTO guard_signed (agent, nonce, at, until, paid) VALUES (?, ?, ?, ?, ?)").run(...key, this.#now(), until, what ? paidAs(what) : null);
    const before = !changes && what && this.#paid(agent, nonce)?.paid;
    if (before) this.#db.prepare("UPDATE guard_signed SET paid = ?, until = MAX(until, ?) WHERE agent = ? AND nonce = ?").run(paidAs(what, before), until, ...key);
  }

  #paid = (agent: string, nonce: string) => this.#db.prepare("SELECT paid FROM guard_signed WHERE agent = ? AND nonce = ?").get(agent.toLowerCase(), nonce.toLowerCase()) as { paid: string | null } | undefined;

  knows(agent: string, nonce: string): Known | boolean {
    const r = this.#paid(agent, nonce);
    return r?.paid ? asPaid(r.paid) : !!r;
  }

  /** `needed`: the chain from then on hasn't been read yet. */
  prune(needed = this.#now()): void {
    this.#db.prepare("DELETE FROM guard_signed WHERE at < ?1 AND until < ?1").run(Math.min(this.#now(), needed) - KEEP_SECONDS);
  }

  /** The agents somebody ever gave a grant (address → account): only they can hold money. `among`: of these addresses. */
  agents(among?: readonly string[]): Map<string, string> {
    const ask = this.#db.prepare(`SELECT address, account FROM orchestrators o WHERE ${among ? "address = ? AND " : ""}EXISTS (SELECT 1 FROM grants g WHERE g.agent = o.address)`);
    const rows = (among ? [...new Set(among.map((a) => a.toLowerCase()))].flatMap((a) => ask.all(a)) : ask.all()) as { address: string; account: string }[];
    return new Map(rows.map((r) => [r.address, r.account]));
  }

  /** Agents that were given up for new keys (scripts/renew-agents.ts): the old ones may be in other hands, and something may still lie there. */
  oldAgents(among?: readonly string[]): Map<string, string> {
    if (!this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'old_agents'").get()) return new Map();
    const ask = this.#db.prepare(`SELECT address, account FROM old_agents${among ? " WHERE address = ?" : ""}`);
    const rows = (among ? [...new Set(among.map((a) => a.toLowerCase()))].flatMap((a) => ask.all(a)) : ask.all()) as { address: string; account: string }[];
    return new Map(rows.map((r) => [r.address, r.account]));
  }

  /** Grants an agent of ours passed on to another address: only its key can do that, and nothing here ever does. */
  passedOn(): { id: number; parent: number; agent: string; to: string; account: string }[] {
    return this.#db.prepare("SELECT g.id, g.parent, p.agent, g.agent AS \"to\", o.account FROM grants g JOIN grants p ON p.id = g.parent JOIN orchestrators o ON o.address = p.agent WHERE g.parent > 0").all().map((r) => ({ ...r })) as { id: number; parent: number; agent: string; to: string; account: string }[];
  }

  /** The newest grant the index knows, of anybody's. */
  newestGrant(): number {
    return (this.#db.prepare("SELECT COALESCE(MAX(id), 0) AS n FROM grants").get() as { n: number }).n;
  }

  /** An agent's grants that are still good, by the index. `ours`: given by a wallet its account has linked; only those are ever drawn from,
      and anybody can give any agent thousands of others. */
  openGrants(agent: string): { id: number; owner: string; ours: boolean }[] {
    return (this.#db.prepare(`SELECT g.id, g.owner, EXISTS (SELECT 1 FROM wallets w JOIN orchestrators o ON o.account = w.account WHERE w.address = g.owner AND o.address = g.agent) AS ours
      FROM grants g WHERE g.agent = ? AND g.revoked = 0 AND g.expiry > ?`).all(agent.toLowerCase(), this.#now()) as { id: number; owner: string; ours: number }[]).map((r) => ({ id: r.id, owner: r.owner, ours: !!r.ours }));
  }

  #address = (r: { account: string; payTo: string }) => this.#seal.open(r.account, "payTo", r.payTo).toLowerCase();
  /** Takes in the next payments. True: there may be more. */
  #readOn(): boolean {
    const next = this.#db.prepare("SELECT seq, account, pay_to AS payTo, at FROM history WHERE seq > ? AND kind = 'payment' AND pay_to IS NOT NULL ORDER BY seq LIMIT ?").all(this.#read, AT_ONCE) as { seq: number; account: string; payTo: string; at: number }[];
    for (const r of next) {
      const a = this.#address(r), known = this.#first.get(a);
      if (known === undefined || r.at < known) this.#first.set(a, r.at);
      this.#read = r.seq;
    }
    return next.length === AT_ONCE;
  }
  /** At the start: reads the whole past, with a rest after each piece. */
  async readPast(rest: () => Promise<void> = () => new Promise((r) => setTimeout(r, 20))): Promise<void> {
    while (this.#readOn()) await rest();
  }

  /**
   * Addresses nobody here had ever paid before `since` that accounts with a past (a payment to someone else at least `aged` seconds ago)
   * have been paying since: many of them at once is what stolen sign-ins look like. Fresh accounts don't count: anybody can open those.
   */
  crowds(since: number, atLeast: number, aged: number, told: (payTo: string) => boolean = () => false): Crowd[] {
    // Step by step, and not too much at once: this runs in the process that serves the payments
    if (this.#readOn()) return []; // after a start: until the whole past is read, nobody knows who is new
    const fresh = new Map<string, { accounts: Set<string>; urls: Set<string> }>();
    for (const r of this.#db.prepare("SELECT DISTINCT account, pay_to AS payTo, url FROM history WHERE kind = 'payment' AND at >= ? AND pay_to IS NOT NULL").all(since) as { account: string; payTo: string; url: string | null }[]) {
      const a = this.#address(r);
      if ((this.#first.get(a) ?? Infinity) < since) continue;
      const f = fresh.get(a) ?? { accounts: new Set<string>(), urls: new Set<string>() };
      fresh.set(a, f);
      f.accounts.add(r.account);
      if (r.url && f.urls.size < 5) f.urls.add(this.#seal.open(r.account, "url", r.url));
    }
    const past = this.#db.prepare("SELECT 1 FROM history WHERE account = ? AND kind = 'payment' AND at < ? LIMIT 1");
    return [...fresh].flatMap(([payTo, f]) => {
      if (f.accounts.size < atLeast || told(payTo)) return [];
      const accounts = [...f.accounts].slice(0, 1000).filter((b) => past.get(b, since - aged)).length;
      return accounts >= atLeast ? [{ payTo, accounts, urls: [...f.urls].join(",").slice(0, 300) }] : [];
    }).sort((x, y) => y.accounts - x.accounts).slice(0, 200);
  }

  /** Accounts that paid at least `least` µUSDC in the hour before now, and what they paid in their busiest hour of the 30 days before it. Not
      those that never paid before, and not those `told` already. */
  spending(least: number, aged: number, told: (account: string) => boolean = () => false): { account: string; hour: number; usual: number }[] {
    const now = this.#now(), from = now - 3_600;
    const rows = this.#db.prepare(`SELECT h.account, SUM(CAST(h.amount AS INTEGER)) AS hour FROM history h JOIN accounts a ON a.id = h.account
      WHERE h.kind = 'payment' AND h.at > ? AND a.created_at < ? GROUP BY +h.account HAVING hour >= ? ORDER BY hour DESC`).all(from, now - aged, least) as { account: string; hour: number }[]; // "+": by time, not through every account's whole history
    const busiest = this.#db.prepare(`SELECT COALESCE(MAX(n), 0) AS n FROM (SELECT SUM(CAST(amount AS INTEGER)) AS n FROM history
      WHERE account = ? AND kind = 'payment' AND at > ? AND at <= ? GROUP BY (? - at) / 3600)`);
    const past = this.#db.prepare("SELECT 1 FROM history WHERE account = ? AND kind = 'payment' AND at <= ? LIMIT 1");
    // A busy account's month is long to go through: what came out holds for some hours, and only so many in one go
    let fresh = 20;
    for (const [a, u] of this.#usual) if (now - u.at > 6 * 3_600) this.#usual.delete(a);
    return rows.filter((r) => !told(r.account)).flatMap((r) => {
      let u = this.#usual.get(r.account);
      if (!u) {
        if (fresh-- <= 0) return [];
        u = { at: now, n: past.get(r.account, from) ? (busiest.get(r.account, now - 30 * 86_400, from, now) as { n: number }).n : undefined };
        this.#usual.set(r.account, u);
      }
      return u.n === undefined ? [] : [{ ...r, usual: u.n }];
    });
  }

  /** New accounts since `since`. */
  opened(since: number): number {
    return (this.#db.prepare("SELECT COUNT(*) AS n FROM accounts WHERE created_at >= ?").get(since) as { n: number }).n;
  }
}
