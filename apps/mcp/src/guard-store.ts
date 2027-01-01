// What the security engine (guard.ts) reads from and keeps in the panel's database: every USDC authorization our agents' keys signed, the
// agents that can hold money, and a few counts. The tables aren't tied to the schema version: older code ignores them.

import type { DatabaseSync } from "node:sqlite";

import { asPaid, paidAs, type Known, type Signed } from "selflatch";

export { noted } from "selflatch"; // the signer that writes into this list what it signs

const SCHEMA = `
CREATE TABLE IF NOT EXISTS guard_signed (agent TEXT NOT NULL, nonce TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (agent, nonce)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS guard_signed_at ON guard_signed (at);
CREATE INDEX IF NOT EXISTS history_paid_at ON history (at) WHERE kind = 'payment';
CREATE INDEX IF NOT EXISTS history_paid_to ON history (lower(pay_to), at) WHERE kind = 'payment';
`;
/** The longest an authorization of ours is valid is minutes; this is how far back a scan may still have to look. */
const KEEP_SECONDS = 14 * 86_400;

export type Crowd = { payTo: string; accounts: number; urls: string };

export class GuardStore {
  readonly #db: DatabaseSync;
  readonly #now: () => number;

  constructor(db: DatabaseSync, now: () => number) {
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

  /**
   * Addresses nobody here had ever paid before `since` that accounts with a past (a payment to someone else at least `aged` seconds ago)
   * have been paying since: many of them at once is what stolen sign-ins look like. Fresh accounts don't count: anybody can open those.
   */
  crowds(since: number, atLeast: number, aged: number): Crowd[] {
    // Step by step, each over an index: this runs in the process that serves the payments
    const many = this.#db.prepare(
      `SELECT lower(pay_to) AS payTo FROM history WHERE kind = 'payment' AND at >= ? AND pay_to IS NOT NULL GROUP BY lower(pay_to) HAVING COUNT(DISTINCT account) >= ? LIMIT 200`,
    ).all(since, atLeast) as { payTo: string }[];
    const before = this.#db.prepare("SELECT 1 FROM history WHERE kind = 'payment' AND lower(pay_to) = ? AND at < ? LIMIT 1");
    const buyers = this.#db.prepare("SELECT DISTINCT account FROM history WHERE kind = 'payment' AND lower(pay_to) = ? AND at >= ? LIMIT 1000");
    const past = this.#db.prepare("SELECT 1 FROM history WHERE account = ? AND kind = 'payment' AND at < ? LIMIT 1");
    const urls = this.#db.prepare("SELECT DISTINCT url FROM history WHERE kind = 'payment' AND lower(pay_to) = ? AND at >= ? LIMIT 5");
    return many.flatMap(({ payTo }) => {
      if (before.get(payTo, since)) return [];
      const accounts = (buyers.all(payTo, since) as { account: string }[]).filter((b) => past.get(b.account, since - aged)).length;
      return accounts >= atLeast ? [{ payTo, accounts, urls: (urls.all(payTo, since) as { url: string | null }[]).map((u) => u.url).join(",").slice(0, 300) }] : [];
    });
  }

  /** New accounts since `since`. */
  opened(since: number): number {
    return (this.#db.prepare("SELECT COUNT(*) AS n FROM accounts WHERE created_at >= ?").get(since) as { n: number }).n;
  }
}
