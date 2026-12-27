// SQLite implementation of the MCP's persistent state (Node's built-in node:sqlite module; no extra dependency).
//
// A single file (e.g. data/mcp.db), WAL mode. Every table has an `account` column: "local" in local mode; the account id
// in the hosted version (same schema, rows per user). Amounts are stored as TEXT to carry bigints
// losslessly. The schema version is kept with PRAGMA user_version; future migrations go here.

import { GATEWAY_DUST } from "./gateway.ts";
import { signupStats, type SignupStats } from "./signup-stats.ts";
import { randomBytes } from "node:crypto";
import type { TermsAcceptance, TermsMethod } from "./terms.ts";
import { sqliteSubscriptionStore, type SubscriptionStore } from "./subscriptions.ts";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { BlockRecord, BlocklistStore, LedgerEntry, LedgerStore } from "@allotrxyz/client";
import type { Allocation, Task } from "./book.ts";
import type { Approval } from "./approvals.ts";
import type {
  AnomalySnapshot, AnomalyStore, ApprovalStore, BookSnapshot, BookStore, HistoryFilter, HistoryKind, HistoryRecord, HistoryStore,
  KvStore, PendingCheck, PendingStore,
} from "./store.ts";
import { historyFacets } from "./store.ts";
import { SCHEMA_V3, authStore, type AuthStore } from "./oauth-store.ts";
import { deleteSellAccount, SellStore } from "./sell.ts";
import { sqliteDirectoryStore, type DirectoryStore } from "./directory.ts";
import { Reputation } from "./reputation.ts";
import { ApiError } from "@allotrxyz/shared";

const SCHEMA_VERSION = 7;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kv (
  account TEXT NOT NULL, ns TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
  PRIMARY KEY (account, ns, key)
);
CREATE TABLE IF NOT EXISTS tasks (
  account TEXT NOT NULL, id INTEGER NOT NULL, title TEXT NOT NULL, budget TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (account, id)
);
CREATE TABLE IF NOT EXISTS allocations (
  account TEXT NOT NULL, task_id INTEGER NOT NULL, agent TEXT NOT NULL,
  allocated TEXT NOT NULL, spent TEXT NOT NULL, pending TEXT NOT NULL,
  PRIMARY KEY (account, task_id, agent)
);
CREATE TABLE IF NOT EXISTS approvals (
  account TEXT NOT NULL, id INTEGER NOT NULL, agent TEXT NOT NULL, url TEXT NOT NULL, amount TEXT NOT NULL,
  reason TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, decided_at INTEGER,
  PRIMARY KEY (account, id)
);
CREATE TABLE IF NOT EXISTS pending_checks (
  account TEXT NOT NULL, entry_id TEXT NOT NULL, agent TEXT NOT NULL, task_id INTEGER NOT NULL, amount TEXT NOT NULL,
  PRIMARY KEY (account, entry_id)
);
CREATE TABLE IF NOT EXISTS ledger (
  account TEXT NOT NULL, id TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY (account, id)
);
CREATE TABLE IF NOT EXISTS blocklist (
  account TEXT NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY (account, kind, value)
);
CREATE TABLE IF NOT EXISTS history (
  account TEXT NOT NULL, seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, at INTEGER NOT NULL,
  amount TEXT NOT NULL, task_id INTEGER, agent TEXT, url TEXT, pay_to TEXT, tx TEXT, source TEXT
);
CREATE INDEX IF NOT EXISTS history_account_at ON history (account, at);
`;

// v2: multi-user structure. Account = identity (signed in with email / Google / wallet); wallets are linked to accounts.
const SCHEMA_V2 = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY, email TEXT UNIQUE, google_sub TEXT UNIQUE, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS wallets (
  address TEXT PRIMARY KEY,                 -- lowercase; a wallet is linked to at most one account
  account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  priority INTEGER NOT NULL,                -- source order (smaller = first)
  added_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS wallets_account ON wallets (account, priority);
CREATE TABLE IF NOT EXISTS orchestrators (
  account TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  address TEXT NOT NULL UNIQUE,             -- lowercase
  key_enc TEXT NOT NULL,                    -- encrypted with KeyVault (AAD = account)
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS grants (         -- index of on-chain SpendController grants (shared by everyone)
  id INTEGER PRIMARY KEY, owner TEXT NOT NULL, agent TEXT NOT NULL, parent INTEGER NOT NULL, expiry INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS grants_agent ON grants (agent);
`;

export type McpStores = {
  book: BookStore;
  approvals: ApprovalStore;
  anomalies: AnomalyStore;
  pending: PendingStore;
  history: HistoryStore;
  kv: KvStore;
  ledger: LedgerStore;
  blocklist: BlocklistStore;
  close(): void;
};

type DbOptions = { ledgerKeepSeconds?: number; now?: () => number };

export type McpDatabase = {
  /** An account's stores (same connection; rows separated by the `account` column). */
  storesFor(account: string): Omit<McpStores, "close">;
  /**
   * Accounts holding credit lots whose last activity is at or before `idleBefore`, in account order after `after`
   * (round robin for the hourly idle-refund scan; one query instead of two per account).
   */
  idleCreditAccounts(idleBefore: number, after: string, limit: number): string[];
  accounts: AccountStore;
  grants: GrantIndexStore;
  auth: AuthStore; // OAuth clients, codes, tokens, browser sessions, email codes (schema v3)
  directory: DirectoryStore; // verified seller directory (schema v5, directory.ts)
  sell: SellStore; // selling without code (sell.ts; its tables aren't tied to the schema version)
  subscriptions: SubscriptionStore; // Pro subscriptions and their charges (schema v7, subscriptions.ts)
  /** Shared reputation (from blocklists; reputation.ts). The table is created on first call. */
  reputation(o?: Omit<ConstructorParameters<typeof Reputation>[0], "db">): Reputation;
  /** A consistent full copy of the running database (VACUUM INTO; briefly holds writes). The target file must not exist. */
  backup(path: string): void;
  /**
   * Moves the database to a new SpendController address (when the contract is redeployed). Only if safe:
   * no account has credit lots (money from old grants not yet refunded) and no unreconciled checks. The grant index
   * (ids are contract-specific) is cleared; accounts, wallets, sessions, history are kept. Error if not safe.
   */
  rebindSpendController(address: string): { from: string | null };
  /**
   * Deletes an account (the caller checked it holds no money and has no work in flight). Everything that identifies the person
   * goes: email, Google link, wallets, the orchestrator key, sessions, AI tool tokens, settings, tasks, seller keys, payment
   * addresses, webhooks, directory entries. Payment records stay for accounting and disputes, moved to an anonymous id that
   * links to nothing: spending history, Pro charges, facilitator fees and collections, and blocklist strikes (so the shared
   * reputation keeps counting distinct accounts). Returns the anonymous id.
   */
  deleteAccount(account: string): string;
  /** Sign-up counts since `since` (unix seconds) and in total, leaving out the `exclude` account ids (signup-stats.ts). */
  signupStats(since: number, exclude: string[]): SignupStats;
  close(): void;
};

/** Opens the database (creates it if missing) and updates the schema. */
export function openMcpDatabase(path: string, opts: DbOptions = {}): McpDatabase {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  // busy_timeout: the facilitator process writes its fee ledger into this same file in hosted mode; without it a write that
  // meets the other process's lock fails at once with SQLITE_BUSY instead of waiting a moment.
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (version > SCHEMA_VERSION) throw new Error(`the database schema is newer (v${version}); this version knows v${SCHEMA_VERSION}`);
  db.exec(SCHEMA);
  db.exec(SCHEMA_V2);
  db.exec(SCHEMA_V3);
  // v4: top-up fee in history (relay submission fee; deducted from the grant with the amount). NULL in old rows.
  const historyCols = (db.prepare("PRAGMA table_info(history)").all() as { name: string }[]).map((c) => c.name);
  if (!historyCols.includes("fee")) db.exec("ALTER TABLE history ADD COLUMN fee TEXT");
  // Terms of Service acceptance (2026-12-09). Extra columns, not tied to the schema version: older code ignores them, so a
  // rollback still opens the file. NULL = accepted before this was recorded (the panel asks once).
  const accountCols = (db.prepare("PRAGMA table_info(accounts)").all() as { name: string }[]).map((c) => c.name);
  if (!accountCols.includes("terms_version"))
    db.exec("ALTER TABLE accounts ADD COLUMN terms_version TEXT; ALTER TABLE accounts ADD COLUMN terms_at INTEGER; ALTER TABLE accounts ADD COLUMN terms_method TEXT; ALTER TABLE accounts ADD COLUMN terms_proof TEXT;");
  // v5: verified seller directory (tables via CREATE IF NOT EXISTS in sqliteDirectoryStore)
  // v6: wrong email codes counted per address over 24 h (a lock across codes, not only per code)
  const codeCols = (db.prepare("PRAGMA table_info(email_codes)").all() as { name: string }[]).map((c) => c.name);
  if (!codeCols.includes("fail_window_start"))
    db.exec("ALTER TABLE email_codes ADD COLUMN fail_window_start INTEGER NOT NULL DEFAULT 0; ALTER TABLE email_codes ADD COLUMN fail_count INTEGER NOT NULL DEFAULT 0;")
  // v7: Pro subscriptions + charges (tables via CREATE IF NOT EXISTS in sqliteSubscriptionStore)
  if (version < SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  // Indexes for the minute purge, the activity page and reputation lookups. Not tied to the schema version: extra indexes
  // don't bother older code, so a rollback still opens the file.
  db.exec(`
    CREATE INDEX IF NOT EXISTS history_account_seq ON history (account, seq);
    CREATE INDEX IF NOT EXISTS history_account_task ON history (account, task_id) WHERE task_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS grants_owner ON grants (owner);
    CREATE INDEX IF NOT EXISTS blocklist_target ON blocklist (kind, lower(value));
    CREATE INDEX IF NOT EXISTS oauth_requests_expires ON oauth_requests (expires_at);
    CREATE INDEX IF NOT EXISTS oauth_codes_expires ON oauth_codes (expires_at);
    CREATE INDEX IF NOT EXISTS oauth_tokens_expires ON oauth_tokens (expires_at);
    CREATE INDEX IF NOT EXISTS sessions_expires ON sessions (expires_at);
    CREATE INDEX IF NOT EXISTS sessions_account ON sessions (account);
  `);
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const tx = transaction(db);
  const sell = new SellStore(db);
  return {
    sell,
    storesFor: (account) => accountStores(db, account, tx, now, opts),
    idleCreditAccounts: (idleBefore, after, limit) =>
      (db.prepare(
        `SELECT c.account FROM kv c JOIN kv a ON a.account = c.account AND a.ns = 'activity' AND a.key = 'last'
         WHERE c.ns = 'credit-lots' AND c.key = 'lots' AND c.value != '[]' AND CAST(a.value AS INTEGER) <= ? AND c.account > ?
         ORDER BY c.account LIMIT ?`,
      ).all(idleBefore, after, limit) as { account: string }[]).map((r) => r.account),
    accounts: accountStore(db, tx, now),
    grants: grantIndexStore(db, tx),
    auth: authStore(db, tx),
    directory: sqliteDirectoryStore(db, tx),
    subscriptions: sqliteSubscriptionStore(db),
    reputation: (o = {}) => new Reputation({ db, ...o }),
    backup: (path: string) => void db.prepare("VACUUM INTO ?").run(path),
    signupStats: (since, exclude) => signupStats(db, since, exclude),
    deleteAccount: (account) =>
      tx(() => {
        const acc = db.prepare("SELECT email FROM accounts WHERE id = ?").get(account) as { email: string | null } | undefined;
        if (!acc) throw new Error(`no such account: ${account}`);
        const tomb = `deleted-${randomBytes(12).toString("hex")}`;
        const has = (t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
        const keep = ["history", "blocklist", "subscription_charges", "fac_charges", "fac_collections"];
        const drop = ["kv", "tasks", "allocations", "approvals", "pending_checks", "ledger", "subscriptions", "fac_api_keys", "fac_pay_to", "fac_fee_grants", "fac_webhook_events", "fac_alerts", "fac_rejections", "fac_sell_terms", "seller_domains"];
        deleteSellAccount(db, account, tomb, now()); // reads the share's terms, which go below
        for (const t of keep) if (has(t)) db.prepare(`UPDATE ${t} SET account = ? WHERE account = ?`).run(tomb, account);
        if (has("fac_webhook_endpoints")) {
          if (has("fac_webhook_deliveries"))
            db.prepare("DELETE FROM fac_webhook_deliveries WHERE endpoint_id IN (SELECT id FROM fac_webhook_endpoints WHERE account = ?)").run(account);
          db.prepare("DELETE FROM fac_webhook_endpoints WHERE account = ?").run(account);
        }
        // The facilitator's discovery index: the account's routes leave the public catalog with it
        if (has("fac_discovery")) {
          if (has("fac_discovery_calls")) db.prepare("DELETE FROM fac_discovery_calls WHERE resource_id IN (SELECT id FROM fac_discovery WHERE account = ?)").run(account);
          db.prepare("DELETE FROM fac_discovery WHERE account = ?").run(account);
        }
        if (has("fac_discovery_prefs")) db.prepare("DELETE FROM fac_discovery_prefs WHERE account = ?").run(account);
        for (const t of drop) if (has(t)) db.prepare(`DELETE FROM ${t} WHERE account = ?`).run(account);
        if (has("fac_meta")) db.prepare("DELETE FROM fac_meta WHERE key IN (?, ?)").run(`region-block:${account}`, `sell_carry:${account}`);
        if (has("reputation_flags")) db.prepare("UPDATE reputation_flags SET appeal_account = NULL WHERE appeal_account = ?").run(account);
        if (acc.email) db.prepare("DELETE FROM email_codes WHERE email = ?").run(acc.email);
        // wallets, orchestrators, sessions and OAuth tokens go with the account (ON DELETE CASCADE)
        db.prepare("DELETE FROM accounts WHERE id = ?").run(account);
        return tomb;
      }),
    rebindSpendController: (address) =>
      tx(() => {
        const blockers: string[] = [];
        const drained: string[] = [];
        const lots = db.prepare("SELECT account, key, value FROM kv WHERE ns = 'credit-lots'").all() as { account: string; key: string; value: string }[];
        for (const r of lots) {
          // The list can end with an entry of marks instead of a lot (credit.ts)
          const total = (JSON.parse(r.value) as { amount?: string }[]).reduce((s, l) => s + BigInt(l.amount ?? 0), 0n);
          const state = (db.prepare("SELECT value FROM kv WHERE account = ? AND ns = 'gateway' AND key = 'state'").get(r.account) as { value: string } | undefined)?.value;
          const atCircle = state ? BigInt((JSON.parse(state) as { balance: string }).balance) : 0n;
          if (total > atCircle) blockers.push(`${r.account}: unrefunded credit ${total - atCircle}`);
          else if (atCircle >= GATEWAY_DUST) blockers.push(`${r.account}: ${atCircle} at Circle Gateway`);
          else drained.push(r.account); // what's left at Circle isn't worth a withdrawal; its lots name old grants
        }
        const legacy = db.prepare("SELECT account, key, value FROM kv WHERE ns = 'credit' AND key LIKE 'spend:%'").all() as { account: string; key: string; value: string }[];
        for (const r of legacy) if (BigInt(r.value) > 0n) blockers.push(`${r.account}: old credit record ${r.key} = ${r.value}`);
        const pending = db.prepare("SELECT account, COUNT(*) AS n FROM pending_checks p WHERE NOT EXISTS (SELECT 1 FROM kv WHERE kv.account = p.account AND ns = 'gateway-open' AND key = p.entry_id) GROUP BY account").all() as { account: string; n: number }[];
        for (const r of pending) blockers.push(`${r.account}: ${r.n} unreconciled checks`);
        if (blockers.length)
          throw new Error(`can't move SpendController; refund the buffers first and wait for the checks to reconcile: ${blockers.join("; ")}`);
        const from = (db.prepare("SELECT value FROM kv WHERE account = '_global' AND ns = 'meta' AND key = 'spend-controller'").get() as { value: string } | undefined)?.value ?? null;
        for (const a of drained) db.prepare("DELETE FROM kv WHERE account = ? AND ns = 'credit-lots'").run(a);
        db.exec("DELETE FROM grants");
        db.prepare("DELETE FROM kv WHERE account = '_global' AND ns = 'grants' AND key = 'cursor'").run();
        // Grant numbers start again at 1 on the new contract: bindings that name an old grant number would point at
        // someone else's new grant. Fee grants are unbound (the seller binds the new one in the panel); subscriptions stop
        // renewing (canceled: Pro until the period end; a pending one expires) and keep the old number negated, so it
        // can't collide with a new grant in the unique index and never matches a real grant.
        const has = (t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
        if (has("fac_fee_grants")) db.exec("DELETE FROM fac_fee_grants");
        if (has("subscriptions")) {
          db.exec("UPDATE subscriptions SET status = CASE WHEN status IN ('active', 'grace') THEN 'canceled' WHEN status = 'pending' THEN 'expired' ELSE status END, next_attempt = NULL, grant_id = CASE WHEN grant_id LIKE '-%' THEN grant_id ELSE '-' || grant_id END");
        }
        db.prepare("INSERT INTO kv (account, ns, key, value) VALUES ('_global', 'meta', 'spend-controller', ?) ON CONFLICT DO UPDATE SET value = excluded.value").run(address.toLowerCase());
        return { from };
      }),
    close: () => db.close(),
  };
}

/** Single-account shortcut (local mode and tests): opens the database and returns one account's stores. */
export function openSqliteStores(path: string, account = "local", opts: DbOptions = {}): McpStores {
  const d = openMcpDatabase(path, opts);
  return { ...d.storesFor(account), close: d.close };
}

function transaction(db: DatabaseSync) {
  return <T>(fn: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      db.exec("COMMIT");
      return r;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  };
}

function accountStores(db: DatabaseSync, account: string, tx: <T>(fn: () => T) => T, now: () => number, opts: DbOptions): Omit<McpStores, "close"> {
  const kv: KvStore = {
    get: (ns, key) => (db.prepare("SELECT value FROM kv WHERE account = ? AND ns = ? AND key = ?").get(account, ns, key) as { value: string } | undefined)?.value,
    set: (ns, key, value) =>
      void db.prepare("INSERT INTO kv (account, ns, key, value) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET value = excluded.value").run(account, ns, key, value),
    delete: (ns, key) => void db.prepare("DELETE FROM kv WHERE account = ? AND ns = ? AND key = ?").run(account, ns, key),
    keys: (ns) => (db.prepare("SELECT key FROM kv WHERE account = ? AND ns = ? ORDER BY key").all(account, ns) as { key: string }[]).map((r) => r.key),
    purgeBelow: (ns, before) =>
      tx(() => {
        db.prepare("DELETE FROM kv WHERE account = ? AND ns = ? AND CAST(value AS INTEGER) < ?").run(account, ns, before);
        return (db.prepare("SELECT COUNT(*) AS n FROM kv WHERE account = ? AND ns = ?").get(account, ns) as { n: number }).n;
      }),
  };

  const book: BookStore = {
    load(): BookSnapshot {
      const seq = Number(kv.get("book", "seq") ?? "0");
      const tasks = (db.prepare("SELECT * FROM tasks WHERE account = ? ORDER BY id").all(account) as { id: number; title: string; budget: string; created_at: number }[]).map(
        (t) => ({
          task: { id: Number(t.id), title: t.title, budget: BigInt(t.budget), createdAt: Number(t.created_at) } as Task,
          allocations: (db.prepare("SELECT * FROM allocations WHERE account = ? AND task_id = ? ORDER BY agent").all(account, t.id) as {
            agent: string; allocated: string; spent: string; pending: string;
          }[]).map((a): Allocation => ({ agent: a.agent, allocated: BigInt(a.allocated), spent: BigInt(a.spent), pending: BigInt(a.pending) })),
        }),
      );
      return { seq, tasks };
    },
    saveTask(task, seq) {
      tx(() => {
        db.prepare("INSERT INTO tasks (account, id, title, budget, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET title = excluded.title, budget = excluded.budget")
          .run(account, task.id, task.title, task.budget.toString(), task.createdAt);
        kv.set("book", "seq", String(seq));
      });
    },
    deleteTask(taskId) {
      tx(() => {
        db.prepare("DELETE FROM allocations WHERE account = ? AND task_id = ?").run(account, taskId);
        db.prepare("DELETE FROM tasks WHERE account = ? AND id = ?").run(account, taskId);
      });
    },
    saveAllocation(taskId, a) {
      db.prepare(
        "INSERT INTO allocations (account, task_id, agent, allocated, spent, pending) VALUES (?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT DO UPDATE SET allocated = excluded.allocated, spent = excluded.spent, pending = excluded.pending",
      ).run(account, taskId, a.agent, a.allocated.toString(), a.spent.toString(), a.pending.toString());
    },
  };

  const approvals: ApprovalStore = {
    load: () =>
      (db.prepare("SELECT * FROM approvals WHERE account = ? ORDER BY id").all(account) as {
        id: number; agent: string; url: string; amount: string; reason: string; status: string; created_at: number; decided_at: number | null;
      }[]).map((r): Approval => ({
        id: Number(r.id), agent: r.agent, url: r.url, amount: BigInt(r.amount), reason: r.reason,
        status: r.status as Approval["status"], createdAt: Number(r.created_at), ...(r.decided_at !== null ? { decidedAt: Number(r.decided_at) } : {}),
      })),
    save: (a) =>
      void db
        .prepare(
          "INSERT INTO approvals (account, id, agent, url, amount, reason, status, created_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) " +
            "ON CONFLICT DO UPDATE SET amount = excluded.amount, status = excluded.status, decided_at = excluded.decided_at",
        )
        .run(account, a.id, a.agent, a.url, a.amount.toString(), a.reason, a.status, a.createdAt, a.decidedAt ?? null),
    remove: (ids) => {
      const del = db.prepare("DELETE FROM approvals WHERE account = ? AND id = ?");
      for (const id of ids) del.run(account, id);
    },
  };

  const anomalies: AnomalyStore = {
    load: () => {
      const v = kv.get("anomaly", "state");
      return v ? (JSON.parse(v) as AnomalySnapshot) : null;
    },
    save: (s) => kv.set("anomaly", "state", JSON.stringify(s)),
  };

  const pending: PendingStore = {
    load: () =>
      new Map(
        (db.prepare("SELECT * FROM pending_checks WHERE account = ?").all(account) as { entry_id: string; agent: string; task_id: number; amount: string }[]).map(
          (r): [string, PendingCheck] => [r.entry_id, { agent: r.agent, taskId: Number(r.task_id), amount: BigInt(r.amount) }],
        ),
      ),
    set: (id, p) =>
      void db
        .prepare("INSERT INTO pending_checks (account, entry_id, agent, task_id, amount) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET amount = excluded.amount")
        .run(account, id, p.agent, p.taskId, p.amount.toString()),
    delete: (id) => void db.prepare("DELETE FROM pending_checks WHERE account = ? AND entry_id = ?").run(account, id),
  };

  type HistoryRow = {
    kind: string; at: number; amount: string; task_id: number | null; agent: string | null; url: string | null; pay_to: string | null; tx: string | null; source: string | null; fee: string | null;
  };
  const toHistory = (r: HistoryRow): HistoryRecord => ({
    kind: r.kind as HistoryKind, at: Number(r.at), amount: BigInt(r.amount),
    ...(r.task_id !== null ? { taskId: Number(r.task_id) } : {}),
    ...(r.agent !== null ? { agent: r.agent } : {}),
    ...(r.url !== null ? { url: r.url } : {}),
    ...(r.pay_to !== null ? { payTo: r.pay_to } : {}),
    ...(r.tx !== null ? { tx: r.tx } : {}),
    ...(r.source !== null ? { source: r.source } : {}),
    ...(r.fee !== null ? { fee: BigInt(r.fee) } : {}),
  });
  // Same rules as matchesHistory; site search with instr (to avoid dealing with escaping % and _ in LIKE)
  const historyWhere = (o: HistoryFilter) => {
    const where = ["account = ?"];
    const args: (string | number)[] = [account];
    if (o.taskId !== undefined) (where.push("task_id = ?"), args.push(o.taskId));
    if (o.kind !== undefined) (where.push("kind = ?"), args.push(o.kind));
    if (o.from !== undefined) (where.push("at >= ?"), args.push(o.from));
    if (o.to !== undefined) (where.push("at <= ?"), args.push(o.to));
    if (o.host) (where.push("instr(lower(COALESCE(url, '')), lower(?)) > 0"), args.push(o.host));
    if (o.agent) (where.push("agent = ?"), args.push(o.agent));
    return { where: where.join(" AND "), args };
  };
  const history: HistoryStore = {
    add: (r) =>
      void db
        .prepare("INSERT INTO history (account, kind, at, amount, task_id, agent, url, pay_to, tx, source, fee) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(account, r.kind, r.at, r.amount.toString(), r.taskId ?? null, r.agent ?? null, r.url ?? null, r.payTo ?? null, r.tx ?? null, r.source ?? null, r.fee !== undefined ? r.fee.toString() : null),
    list: (o = {}) => {
      const { where, args } = historyWhere(o);
      const rows = db.prepare(`SELECT * FROM history WHERE ${where} ORDER BY seq DESC LIMIT ?`).all(...args, o.limit ?? 100) as HistoryRow[];
      return rows.map(toHistory);
    },
    summary: (o = {}) => {
      const { where, args } = historyWhere(o);
      const rows = db
        .prepare(`SELECT kind, COUNT(*) AS n, SUM(CAST(amount AS INTEGER)) AS total, SUM(CAST(COALESCE(fee, '0') AS INTEGER)) AS fees FROM history WHERE ${where} GROUP BY kind`)
        .all(...args) as { kind: string; n: number; total: number | bigint; fees: number | bigint }[];
      const s = { count: 0, payments: 0n, topups: 0n, refunds: 0n, fees: 0n };
      for (const r of rows) {
        s.count += Number(r.n);
        const t = BigInt(r.total ?? 0);
        if (r.kind === "payment") s.payments += t;
        else if (r.kind === "topup") s.topups += t;
        else s.refunds += t;
        s.fees += BigInt(r.fees ?? 0);
      }
      return s;
    },
    facets: () => historyFacets((db.prepare("SELECT * FROM history WHERE account = ? ORDER BY seq DESC LIMIT 1000").all(account) as HistoryRow[]).map(toHistory)),
  };

  // Client ledger (@allotrxyz/client LedgerStore: load all / save all). Settled (spent/released)
  // and old records are pruned when written to disk: reconciliation only needs those awaiting a result, the past is in history.
  const keep = opts.ledgerKeepSeconds ?? 7 * 86400;
  const ledger: LedgerStore = {
    load: async () =>
      (db.prepare("SELECT data FROM ledger WHERE account = ? ORDER BY created_at").all(account) as { data: string }[]).map((r) => JSON.parse(r.data) as LedgerEntry),
    // Writes only what changed (the client saves its whole list after every payment): rows whose JSON differs are upserted,
    // rows no longer kept are deleted.
    save: async (entries) => {
      const cutoff = now() - keep;
      tx(() => {
        const have = new Map((db.prepare("SELECT id, data FROM ledger WHERE account = ?").all(account) as { id: string; data: string }[]).map((r) => [r.id, r.data]));
        const put = db.prepare("INSERT INTO ledger (account, id, status, created_at, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT (account, id) DO UPDATE SET status = excluded.status, created_at = excluded.created_at, data = excluded.data");
        for (const e of entries) {
          if (!(e.status === "reserved" || e.createdAt >= cutoff)) continue;
          const data = JSON.stringify(e);
          if (have.get(e.id) !== data) put.run(account, e.id, e.status, e.createdAt, data);
          have.delete(e.id);
        }
        const del = db.prepare("DELETE FROM ledger WHERE account = ? AND id = ?");
        for (const id of have.keys()) del.run(account, id);
      });
    },
  };

  const blocklist: BlocklistStore = {
    load: async () => (db.prepare("SELECT data FROM blocklist WHERE account = ?").all(account) as { data: string }[]).map((r) => JSON.parse(r.data) as BlockRecord),
    save: async (entries) => {
      tx(() => {
        const key = (kind: string, value: string) => `${kind}\u0000${value}`;
        const have = new Map((db.prepare("SELECT kind, value, data FROM blocklist WHERE account = ?").all(account) as { kind: string; value: string; data: string }[]).map((r) => [key(r.kind, r.value), r]));
        const put = db.prepare("INSERT INTO blocklist (account, kind, value, data) VALUES (?, ?, ?, ?) ON CONFLICT (account, kind, value) DO UPDATE SET data = excluded.data");
        for (const e of entries) {
          const data = JSON.stringify(e);
          const k = key(e.kind, e.value);
          if (have.get(k)?.data !== data) put.run(account, e.kind, e.value, data);
          have.delete(k);
        }
        const del = db.prepare("DELETE FROM blocklist WHERE account = ? AND kind = ? AND value = ?");
        for (const r of have.values()) del.run(account, r.kind, r.value);
      });
    },
  };

  return { book, approvals, anomalies, pending, history, kv, ledger, blocklist };
}

// ── Accounts, wallets, orchestrators ─────────────────────────────────────────

export type Account = { id: string; email?: string; googleSub?: string; createdAt: number; terms?: TermsAcceptance };
export type LinkedWallet = { address: string; priority: number; addedAt: number };

export class AccountError extends ApiError {}

export interface AccountStore {
  create(a: { id: string; email?: string; googleSub?: string }): Account;
  get(id: string): Account | undefined;
  findByEmail(email: string): Account | undefined;
  findByGoogleSub(sub: string): Account | undefined;
  findByWallet(address: string): Account | undefined;
  setEmail(id: string, email: string): void;
  setGoogleSub(id: string, sub: string | null): void;
  /** Records the Terms of Service version the account accepted (proof: the signed SIWE message for a wallet). */
  acceptTerms(id: string, t: TermsAcceptance, proof?: string): void;
  wallets(id: string): LinkedWallet[]; // in source order
  linkWallet(id: string, address: string): LinkedWallet; // appended to the end of the order
  unlinkWallet(id: string, address: string): boolean;
  setWalletOrder(id: string, addresses: string[]): void;
  orchestrator(id: string): { address: string; keyEnc: string } | undefined;
  setOrchestrator(id: string, address: string, keyEnc: string): void;
  all(): Account[];
}

const lc = (a: string) => a.toLowerCase();

function accountStore(db: DatabaseSync, tx: <T>(fn: () => T) => T, now: () => number): AccountStore {
  type Row = { id: string; email: string | null; google_sub: string | null; created_at: number; terms_version?: string | null; terms_at?: number | null; terms_method?: string | null };
  const toAccount = (r: Row | undefined): Account | undefined =>
    r && {
      id: r.id, createdAt: Number(r.created_at), ...(r.email ? { email: r.email } : {}), ...(r.google_sub ? { googleSub: r.google_sub } : {}),
      ...(r.terms_version ? { terms: { version: r.terms_version, at: Number(r.terms_at), method: r.terms_method as TermsMethod } } : {}),
    };
  const one = (sql: string, ...args: string[]) => toAccount(db.prepare(sql).get(...args) as Row | undefined);
  const wallets = (id: string) =>
    (db.prepare("SELECT address, priority, added_at FROM wallets WHERE account = ? ORDER BY priority, added_at").all(id) as { address: string; priority: number; added_at: number }[]).map(
      (w) => ({ address: w.address, priority: Number(w.priority), addedAt: Number(w.added_at) }),
    );
  return {
    create(a) {
      try {
        db.prepare("INSERT INTO accounts (id, email, google_sub, created_at) VALUES (?, ?, ?, ?)").run(a.id, a.email ? lc(a.email) : null, a.googleSub ?? null, now());
      } catch (e) {
        throw (e as Error).message.includes("UNIQUE")
          ? new AccountError("account_exists")
          : new AccountError("bad_request", { detail: `couldn't create the account: ${(e as Error).message}` });
      }
      return this.get(a.id)!;
    },
    get: (id) => one("SELECT * FROM accounts WHERE id = ?", id),
    findByEmail: (email) => one("SELECT * FROM accounts WHERE email = ?", lc(email)),
    findByGoogleSub: (sub) => one("SELECT * FROM accounts WHERE google_sub = ?", sub),
    findByWallet: (address) => one("SELECT a.* FROM accounts a JOIN wallets w ON w.account = a.id WHERE w.address = ?", lc(address)),
    setEmail: (id, email) => void db.prepare("UPDATE accounts SET email = ? WHERE id = ?").run(lc(email), id),
    setGoogleSub: (id, sub) => void db.prepare("UPDATE accounts SET google_sub = ? WHERE id = ?").run(sub, id),
    acceptTerms: (id, t, proof) =>
      void db.prepare("UPDATE accounts SET terms_version = ?, terms_at = ?, terms_method = ?, terms_proof = ? WHERE id = ?").run(t.version, t.at, t.method, proof ?? null, id),
    wallets,
    linkWallet(id, address) {
      return tx(() => {
        const owner = db.prepare("SELECT account FROM wallets WHERE address = ?").get(lc(address)) as { account: string } | undefined;
        if (owner) throw new AccountError(owner.account === id ? "wallet_already_linked" : "wallet_other_account");
        const max = (db.prepare("SELECT MAX(priority) AS m FROM wallets WHERE account = ?").get(id) as { m: number | null }).m;
        const w = { address: lc(address), priority: (max ?? -1) + 1, addedAt: now() };
        db.prepare("INSERT INTO wallets (address, account, priority, added_at) VALUES (?, ?, ?, ?)").run(w.address, id, w.priority, w.addedAt);
        return w;
      });
    },
    // Never the account's last wallet, checked in the same statement: two removals racing (each seeing two wallets) can't
    // leave the account with none.
    unlinkWallet: (id, address) =>
      Number(db.prepare("DELETE FROM wallets WHERE account = ? AND address = ? AND (SELECT COUNT(*) FROM wallets WHERE account = ?) > 1").run(id, lc(address), id).changes) === 1,
    setWalletOrder(id, addresses) {
      tx(() => {
        const mine = new Set(wallets(id).map((w) => w.address));
        const order = addresses.map(lc);
        if (order.length !== mine.size || order.some((a) => !mine.has(a))) throw new AccountError("wallet_order_incomplete");
        order.forEach((a, i) => db.prepare("UPDATE wallets SET priority = ? WHERE account = ? AND address = ?").run(i, id, a));
      });
    },
    orchestrator: (id) => {
      const r = db.prepare("SELECT address, key_enc FROM orchestrators WHERE account = ?").get(id) as { address: string; key_enc: string } | undefined;
      return r && { address: r.address, keyEnc: r.key_enc };
    },
    setOrchestrator: (id, address, keyEnc) =>
      void db.prepare("INSERT INTO orchestrators (account, address, key_enc, created_at) VALUES (?, ?, ?, ?)").run(id, lc(address), keyEnc, now()),
    all: () => (db.prepare("SELECT * FROM accounts ORDER BY created_at").all() as Row[]).map((r) => toAccount(r)!),
  };
}

// ── Grant index (local copy of on-chain SpendController grants) ──────────────

export type IndexedGrant = { id: number; owner: string; agent: string; parent: number; expiry: number; revoked: boolean };

export interface GrantIndexStore {
  cursor(): number; // the last scanned grant id
  upsert(grants: IndexedGrant[], cursor: number): void;
  setRevoked(id: number, revoked: boolean): void;
  byAgent(agent: string): IndexedGrant[];
  byOwner(owner: string): number[]; // grant ids given by this owner (any agent)
}

function grantIndexStore(db: DatabaseSync, tx: <T>(fn: () => T) => T): GrantIndexStore {
  const cur = () => Number((db.prepare("SELECT value FROM kv WHERE account = '_global' AND ns = 'grants' AND key = 'cursor'").get() as { value: string } | undefined)?.value ?? "0");
  return {
    cursor: cur,
    upsert(grants, cursor) {
      tx(() => {
        const ins = db.prepare(
          "INSERT INTO grants (id, owner, agent, parent, expiry, revoked) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET revoked = excluded.revoked",
        );
        for (const g of grants) ins.run(g.id, lc(g.owner), lc(g.agent), g.parent, g.expiry, g.revoked ? 1 : 0);
        if (cursor > cur())
          db.prepare("INSERT INTO kv (account, ns, key, value) VALUES ('_global', 'grants', 'cursor', ?) ON CONFLICT DO UPDATE SET value = excluded.value").run(String(cursor));
      });
    },
    setRevoked: (id, revoked) => void db.prepare("UPDATE grants SET revoked = ? WHERE id = ?").run(revoked ? 1 : 0, id),
    byAgent: (agent) =>
      (db.prepare("SELECT * FROM grants WHERE agent = ? ORDER BY id").all(lc(agent)) as { id: number; owner: string; agent: string; parent: number; expiry: number; revoked: number }[]).map(
        (g) => ({ id: Number(g.id), owner: g.owner, agent: g.agent, parent: Number(g.parent), expiry: Number(g.expiry), revoked: g.revoked === 1 }),
      ),
    byOwner: (owner) => (db.prepare("SELECT id FROM grants WHERE owner = ? ORDER BY id").all(lc(owner)) as { id: number }[]).map((r) => Number(r.id)),
  };
}
