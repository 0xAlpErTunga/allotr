// SQLite implementation of the MCP's persistent state (Node's built-in node:sqlite module; no extra dependency).
//
// A single file (e.g. data/mcp.db), WAL mode. Every table has an `account` column: "local" in local mode; the account id
// in the hosted version (same schema, rows per user). Amounts are stored as TEXT to carry bigints
// losslessly. The schema version is kept with PRAGMA user_version; future migrations go here.

import { GATEWAY_DUST } from "./gateway.ts";
import { signupStats, type SignupStats } from "./signup-stats.ts";
import { inboxOf } from "./login.ts";
import { dropOpenAccess, noteAccountChange, readAccountCopy, setAgentAside, writeAccountCopy, type AccountCopy } from "./account-copy.ts";
import { randomBytes } from "node:crypto";
import type { TermsAcceptance, TermsMethod } from "./terms.ts";
import { sqliteSubscriptionStore, type SubscriptionStore } from "./subscriptions.ts";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { BlockRecord, BlocklistStore, LedgerEntry, LedgerStore } from "@allotrxyz/client";
import type { Allocation, Task } from "./book.ts";
import type { Approval } from "./approvals.ts";
import type { Address } from "viem";
import type {
  AnomalySnapshot, AnomalyStore, ApprovalStore, BookSnapshot, BookStore, HistoryFilter, HistoryKind, HistoryRecord, HistoryStore,
  KvStore, PendingCheck, PendingStore,
} from "./store.ts";
import type { OddAnswer } from "./answer.ts";
import { historyFacets, spendingTotals } from "./store.ts";
import { bringHistoryTo, cleaningDue, forgetReadable, HistorySeal, isSealed, OPEN_HISTORY, type Brought, SEALED_NAMES, SEALED_VALUES, sealedAt, type Word } from "./history-seal.ts";
import { SCHEMA_V3, authStore, type AuthStore } from "./oauth-store.ts";
import type { Bought } from "./search/experience.ts";
import { deleteSellAccount, SellStore } from "./sell.ts";
import { sqliteDirectoryStore, type DirectoryStore } from "./directory.ts";
import { Reputation } from "./reputation.ts";
import { BuyerReports } from "./buyer-reports.ts";
import { ApiError, withoutInputs } from "@allotrxyz/shared";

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
  /** One transaction for several writes to these stores: all of them or none. */
  together<T>(fn: () => T): T;
  close(): void;
};

type DbOptions = {
  ledgerKeepSeconds?: number; now?: () => number;
  /** Encrypts where was bought and by whom (history-seal.ts). Given: every line in the file is brought to it at once, before anything is read. */
  history?: HistorySeal;
};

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
  /** Problems buyers reported (buyer-reports.ts). The tables are created on first call. */
  buyerReports(o?: Omit<ConstructorParameters<typeof BuyerReports>[0], "db">): BuyerReports;
  /** A consistent full copy of the running database (VACUUM INTO; briefly holds writes). The target file must not exist. */
  backup(path: string): void;
  /** The agents' encrypted keys, for a change of the master key (keys.ts). `replace` is all or nothing. */
  agentKeys: {
    all(): { account: string; keyEnc: string }[];
    replace(rows: { account: string; keyEnc: string }[]): void;
    /** With the ones put aside. For moving them to the signer and back (remote-signer.ts, scripts/signer-keys.ts). */
    every(): { address: string; account: string; keyEnc: string }[];
    /** Puts keys in place by address, all or nothing. */
    put(rows: { address: string; keyEnc: string }[]): void;
    /** The same, and keeps a copy of what was there. */
    moved(rows: { address: string; keyEnc: string }[]): void;
    copies(): { address: string; keyEnc: string }[];
    /** false: they are gone, but the log file still has them because somebody is reading. Try again. */
    dropCopies(): boolean;
  };
  history: {
    readonly seal: HistorySeal;
    /** Something in the file is encrypted: without the key it can't be read. */
    sealed(): boolean;
    /** Lines that were brought to the key when the file was opened, and those that couldn't be opened. */
    readonly brought: Brought;
    sealedAt(): number | undefined;
    /** What was readable before still has to leave the file and its log, and the way to do it (history-seal.ts). */
    cleaningDue(): boolean;
    forgetReadable(): ReturnType<typeof forgetReadable>;
    /** What each account bought since then, one account after the other (search/experience.ts). */
    purchases(since: number): Iterable<Bought[]>;
  };
  /** Puts this account's agent key aside: the next one made is a new agent (account-copy.ts, scripts/renew-agents.ts). */
  setAgentAside(account: string): void;
  /** What changed about accounts since `since` (unix seconds): the small copy between two full ones (account-copy.ts). */
  accountCopy(since: number): AccountCopy;
  /**
   * A restored older copy, before it goes into service: brought up to the small copy of accounts (when there is one), and with every
   * session, AI tool connection and open approval ended.
   */
  completeFrom(copy?: AccountCopy): { accounts: number; deleted: number };
  /**
   * Moves the database to a new SpendController address (when the contract is redeployed). Only if safe:
   * no account has credit lots (money from old grants not yet refunded) and no unreconciled checks. The grant index
   * (ids are contract-specific) is cleared; accounts, wallets, sessions, history are kept. Error if not safe.
   */
  rebindSpendController(address: string): { from: string | null };
  /**
   * Deletes an account (the caller checked it holds no money and has no work in flight). Everything that identifies the person
   * goes: email, Google link, wallets, the orchestrator key, sessions, AI tool tokens, settings, tasks, seller keys, payment
   * addresses, webhooks, directory entries. Payment records stay for accounting and disputes, moved to an anonymous id and
   * without wallets; only what was paid to us keeps its transaction (`unlinkRecords`): spending history, Pro charges, facilitator fees and collections, and blocklist strikes (so the shared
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
  const db = new KeptStatements(path);
  // busy_timeout: the facilitator process writes its fee ledger into this same file in hosted mode; without it a write that
  // meets the other process's lock fails at once with SQLITE_BUSY instead of waiting a moment.
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (version > SCHEMA_VERSION) throw new Error(`the database schema is newer (v${version}); this version knows v${SCHEMA_VERSION}`);
  db.exec(SCHEMA);
  db.exec(SCHEMA_V2);
  db.exec(SCHEMA_V3);
  // v4: top-up fee in history (relay submission fee; deducted from the grant with the amount). NULL in old rows.
  const historyCols = (db.prepare("PRAGMA table_info(history)").all() as { name: string }[]).map((c) => c.name);
  if (!historyCols.includes("fee")) db.exec("ALTER TABLE history ADD COLUMN fee TEXT");
  // What arrived for a payment, when it was nothing (answer.ts). An extra column: older code ignores it.
  if (!historyCols.includes("answer")) db.exec("ALTER TABLE history ADD COLUMN answer TEXT");
  // What an approval holds for (approvals.ts). Extra columns: older code ignores them.
  const approvalCols = (db.prepare("PRAGMA table_info(approvals)").all() as { name: string }[]).map((c) => c.name);
  if (!approvalCols.includes("pay_to")) db.exec("ALTER TABLE approvals ADD COLUMN pay_to TEXT; ALTER TABLE approvals ADD COLUMN method TEXT");
  if (!approvalCols.includes("sent")) db.exec("ALTER TABLE approvals ADD COLUMN sent TEXT; ALTER TABLE approvals ADD COLUMN body TEXT");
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
    CREATE INDEX IF NOT EXISTS history_account_paid_to ON history (account, lower(pay_to)) WHERE kind = 'payment';
    DROP INDEX IF EXISTS history_paid_to; -- by address over all accounts: encrypted, each account has its own word for the same address
    CREATE INDEX IF NOT EXISTS history_odd ON history (at) WHERE answer IS NOT NULL;
    CREATE INDEX IF NOT EXISTS grants_owner ON grants (owner);
    CREATE INDEX IF NOT EXISTS blocklist_target ON blocklist (kind, lower(value));
    CREATE INDEX IF NOT EXISTS oauth_requests_expires ON oauth_requests (expires_at);
    CREATE INDEX IF NOT EXISTS oauth_codes_expires ON oauth_codes (expires_at);
    CREATE INDEX IF NOT EXISTS oauth_tokens_expires ON oauth_tokens (expires_at);
    CREATE INDEX IF NOT EXISTS sessions_expires ON sessions (expires_at);
    CREATE INDEX IF NOT EXISTS sessions_account ON sessions (account);
  `);
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const w = writes(db);
  const { tx } = w;
  tx(() => dropStoredInputs(db));
  const seal = opts.history ?? OPEN_HISTORY;
  const brought: Brought = opts.history ? bringHistoryTo(db, seal, now(), tx) : { changed: 0, broken: 0 };
  db.function("opened", { deterministic: true }, (account: unknown, url: unknown) => (typeof url === "string" ? seal.open(account as string, "url", url) : null));
  const sell = new SellStore(db);
  const hasTable = (t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
  const everyAgentKey = () =>
    db.prepare(`SELECT address, account, key_enc AS keyEnc FROM orchestrators${hasTable("old_agents") ? " UNION ALL SELECT address, account, key_enc FROM old_agents" : ""}`).all() as { address: string; account: string; keyEnc: string }[];
  const putAgentKeys = (rows: { address: string; keyEnc: string }[]) => {
    for (const t of ["orchestrators", "old_agents"]) {
      if (!hasTable(t)) continue;
      const put = db.prepare(`UPDATE ${t} SET key_enc = ? WHERE address = ?`);
      for (const r of rows) put.run(r.keyEnc, lc(r.address));
    }
  };
  const deleteAccount = (account: string) =>
    tx(() => {
      const acc = db.prepare("SELECT email FROM accounts WHERE id = ?").get(account) as { email: string | null } | undefined;
      if (!acc) throw new Error(`no such account: ${account}`);
      noteAccountChange(db, account, now());
      const tomb = `deleted-${randomBytes(12).toString("hex")}`;
      const has = (t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
      const keep = ["history", "blocklist", "subscription_charges", "fac_charges", "fac_collections"];
      const drop = ["kv", "tasks", "allocations", "approvals", "pending_checks", "ledger", "subscriptions", "fac_api_keys", "fac_pay_to", "fac_fee_grants", "fac_webhook_events", "fac_alerts", "fac_rejections", "fac_sell_terms", "seller_domains", "buyer_reports"];
      deleteSellAccount(db, account, tomb, now()); // reads the share's terms, which go below
      for (const t of keep) if (has(t)) db.prepare(`UPDATE ${t} SET account = ? WHERE account = ?`).run(tomb, account);
      unlinkRecords(db, account, tomb, has, seal);
      // The index of on-chain grants names the wallet beside the agent's address
      db.prepare("DELETE FROM grants WHERE agent = (SELECT address FROM orchestrators WHERE account = ?)").run(account);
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
      if (acc.email) db.prepare("DELETE FROM email_codes WHERE email IN (?, ?)").run(acc.email, inboxOf(acc.email));
      // wallets, orchestrators, sessions and OAuth tokens go with the account (ON DELETE CASCADE)
      db.prepare("DELETE FROM accounts WHERE id = ?").run(account);
      return tomb;
    });
  return {
    sell,
    storesFor: (account) => accountStores(db, account, w, now, opts, seal),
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
    reputation: (o = {}) => new Reputation({ db, seal, ...o }),
    buyerReports: (o = {}) => new BuyerReports({ db, seal, now, ...o }),
    backup: (path: string) => void db.prepare("VACUUM INTO ?").run(path),
    signupStats: (since, exclude) => signupStats(db, since, exclude),
    deleteAccount,
    agentKeys: {
      all: () => db.prepare("SELECT account, key_enc AS keyEnc FROM orchestrators").all() as { account: string; keyEnc: string }[],
      replace: (rows) =>
        tx(() => {
          const put = db.prepare("UPDATE orchestrators SET key_enc = ? WHERE account = ?");
          for (const r of rows) put.run(r.keyEnc, r.account);
        }),
      every: everyAgentKey,
      put: (rows) => tx(() => putAgentKeys(rows)),
      moved: (rows) =>
        tx(() => {
          db.exec("CREATE TABLE IF NOT EXISTS agent_keys_before (address TEXT PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, key_enc TEXT NOT NULL)");
          const was = new Map(everyAgentKey().map((k) => [k.address, k]));
          const keep = db.prepare("INSERT INTO agent_keys_before (address, account, key_enc) VALUES (?, ?, ?) ON CONFLICT (address) DO UPDATE SET key_enc = excluded.key_enc");
          for (const r of rows) {
            const k = was.get(lc(r.address));
            if (k && !k.keyEnc.startsWith("s1:")) keep.run(k.address, k.account, k.keyEnc);
          }
          putAgentKeys(rows);
        }),
      copies: () => (hasTable("agent_keys_before") ? (db.prepare("SELECT address, key_enc AS keyEnc FROM agent_keys_before").all() as { address: string; keyEnc: string }[]) : []),
      dropCopies: () => {
        // Neither the file (pages let go of earlier too) nor its log may keep them
        db.exec("PRAGMA busy_timeout = 10000; PRAGMA secure_delete = ON; DROP TABLE IF EXISTS agent_keys_before; VACUUM;");
        const r = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number } | undefined;
        return !r?.busy;
      },
    },
    history: { seal, sealed: () => isSealed(db), brought, sealedAt: () => sealedAt(db), cleaningDue: () => cleaningDue(db), forgetReadable: () => forgetReadable(db),
      *purchases(since) {
        const next = db.prepare("SELECT MIN(account) AS account FROM history WHERE account > ?");
        const bought = db.prepare("SELECT url, MAX(answer IS NULL) AS good, MIN(at) AS first FROM history WHERE account = ? AND kind = 'payment' AND at >= ? AND url IS NOT NULL GROUP BY url LIMIT 5000");
        for (let a = ""; ; ) {
          const r = next.get(a) as { account: string | null };
          if (r.account === null) return;
          a = r.account;
          if (a !== "local") yield (bought.all(a, since) as Bought[]).map((b) => ({ url: seal.open(r.account!, "url", b.url), good: b.good, first: b.first }));
        }
      },
    },
    setAgentAside: (account) => tx(() => setAgentAside(db, account, now())),
    accountCopy: (since) => readAccountCopy(db, since, now()),
    completeFrom: (copy) => {
      const gone = (copy?.deleted ?? []).filter((id) => db.prepare("SELECT 1 FROM accounts WHERE id = ?").get(id));
      for (const id of gone) deleteAccount(id);
      tx(() => {
        if (copy) writeAccountCopy(db, copy);
        dropOpenAccess(db);
      });
      return { accounts: copy?.accounts.length ?? 0, deleted: gone.length };
    },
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

/**
 * A deleted account's payment records: a wallet, a grant number or a transaction leads to the person through the public chain. Our own
 * books need the transactions of fees and subscriptions paid to us; of the spending history the amount, the fee, the day and the site are enough.
 */
function unlinkRecords(db: DatabaseSync, account: string, tomb: string, has: (table: string) => boolean, seal: HistorySeal) {
  const site = (url: string) => {
    try {
      const u = new URL(url);
      return /^https?:$/.test(u.protocol) ? u.origin : ""; // one that is still encrypted (a restored copy without the key) goes too
    } catch {
      return "";
    }
  };
  for (const { url } of db.prepare("SELECT DISTINCT url FROM history WHERE account = ? AND url IS NOT NULL").all(tomb) as { url: string }[])
    db.prepare("UPDATE history SET url = ? WHERE account = ? AND url = ?").run(seal.seal(tomb, "url", site(seal.open(account, "url", url))), tomb, url);
  db.prepare("UPDATE history SET at = at - at % 86400, task_id = NULL, agent = NULL, pay_to = NULL, tx = NULL, source = NULL WHERE account = ?").run(tomb);
  for (const r of db.prepare("SELECT rowid AS id, value, data FROM blocklist WHERE account = ?").all(tomb) as { id: number; value: string; data: string }[]) {
    const data = seal.open(account, "record", r.data);
    if (!data.startsWith("{")) {
      db.prepare("DELETE FROM blocklist WHERE rowid = ?").run(r.id); // a restored copy without the key: nobody could read it under the new id
      continue;
    }
    const b = JSON.parse(data) as BlockRecord;
    for (const s of b.strikes) if (s.evidence) s.evidence = { ...s.evidence, nonce: "", url: site(s.evidence.url) };
    db.prepare("UPDATE blocklist SET value = ?, data = ? WHERE rowid = ?").run(seal.seal(tomb, "text", seal.open(account, "text", r.value)), seal.seal(tomb, "record", JSON.stringify(b)), r.id);
  }
  if (has("subscription_charges")) db.prepare("UPDATE subscription_charges SET owner = '' WHERE account = ?").run(tomb);
  if (has("fac_charges")) db.prepare("UPDATE fac_charges SET pay_to = '' WHERE account = ?").run(tomb);
}

/** Once per database: what earlier versions kept after the "?" of paid addresses goes (new records don't have it). */
function dropStoredInputs(db: DatabaseSync) {
  if (db.prepare("SELECT 1 FROM kv WHERE account = '_global' AND ns = 'meta' AND key = 'inputs-dropped'").get()) return;
  const cut = (col: string) => `substr(${col}, 1, instr(${col}, '?') - 1)`;
  db.exec(`UPDATE history SET url = ${cut("url")} WHERE instr(url, '?') > 0`);
  db.exec(`UPDATE approvals SET url = ${cut("url")} WHERE instr(url, '?') > 0 AND status NOT IN ('pending', 'approved')`);
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'buyer_reports'").get())
    db.exec(`UPDATE buyer_reports SET url = ${cut("url")} WHERE instr(url, '?') > 0`);
  // Inside JSON: every web address in these records is a paid one
  const clean = (json: string) => JSON.stringify(JSON.parse(json, (_, v) => (typeof v === "string" ? v.replace(/(https?:\/\/[^\s?#]+)[?#][^\s)]*/g, "$1") : v)));
  const rewrite = (table: string, column: string, where: string) => {
    for (const r of db.prepare(`SELECT rowid AS id, ${column} AS v FROM ${table} WHERE ${where} AND instr(${column}, '?') > 0`).all() as { id: number; v: string }[])
      db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`).run(clean(r.v), r.id);
  };
  rewrite("ledger", "data", "1");
  rewrite("blocklist", "data", "1");
  rewrite("kv", "value", "ns = 'anomaly'");
  db.exec("INSERT INTO kv (account, ns, key, value) VALUES ('_global', 'meta', 'inputs-dropped', '1')");
}

/** Each statement is prepared once and kept: the same few run on every call, and reading their text again cost more than some of them. */
class KeptStatements extends DatabaseSync {
  readonly #kept = new Map<string, StatementSync>();
  override prepare(text: string): StatementSync {
    let s = this.#kept.get(text);
    if (s) return s;
    if (this.#kept.size >= 1000) this.#kept.clear(); // far more than there are; only so that it can't grow without end
    this.#kept.set(text, (s = super.prepare(text)));
    return s;
  }
}

type Writes = {
  /** All of it or nothing. Inside another one it is simply part of that one. */
  tx: <T>(fn: () => T) => T;
  /**
   * A write that needn't be on the disk before we go on: a power cut may take it back, a crash of the process can't. The next ordinary
   * write puts it on the disk too, in order: what is lost is always the end. Only for steps whose loss changes nothing (see where it is used).
   */
  light: <T>(fn: () => T) => T;
};

function writes(db: DatabaseSync): Writes {
  let open = false;
  return {
    tx: (fn) => {
      if (open) return fn();
      db.exec("BEGIN IMMEDIATE");
      open = true;
      try {
        const r = fn();
        db.exec("COMMIT");
        return r;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      } finally {
        open = false;
      }
    },
    light: (fn) => {
      if (open) return fn(); // written with the transaction it is part of
      db.exec("PRAGMA synchronous = NORMAL");
      try {
        return fn();
      } finally {
        db.exec("PRAGMA synchronous = FULL");
      }
    },
  };
}

function accountStores(db: DatabaseSync, account: string, { tx, light }: Writes, now: () => number, opts: DbOptions, seal: HistorySeal): Omit<McpStores, "close"> {
  const to = (word: Word, v: string | null | undefined) => seal.maybe(account, word, v);
  const from = (word: Word, v: string) => seal.open(account, word, v);
  const named = (ns: string, key: string) => (SEALED_NAMES.has(ns) ? seal.seal(account, "text", key) : key);
  const kv: KvStore = {
    get: (ns, key) => {
      const r = db.prepare("SELECT value FROM kv WHERE account = ? AND ns = ? AND key = ?").get(account, ns, named(ns, key)) as { value: string } | undefined;
      return r && (SEALED_VALUES.has(ns) ? from("record", r.value) : r.value);
    },
    set: (ns, key, value, later) => {
      const write = () =>
        db.prepare("INSERT INTO kv (account, ns, key, value) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET value = excluded.value")
          .run(account, ns, named(ns, key), SEALED_VALUES.has(ns) ? seal.seal(account, "record", value) : value);
      later ? light(write) : write();
    },
    delete: (ns, key) => void db.prepare("DELETE FROM kv WHERE account = ? AND ns = ? AND key = ?").run(account, ns, named(ns, key)),
    keys: (ns) => {
      const keys = (db.prepare("SELECT key FROM kv WHERE account = ? AND ns = ? ORDER BY key").all(account, ns) as { key: string }[]).map((r) => r.key);
      return SEALED_NAMES.has(ns) ? keys.map((k) => from("text", k)).sort() : keys;
    },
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
          task: { id: Number(t.id), title: from("text", t.title), budget: BigInt(t.budget), createdAt: Number(t.created_at) } as Task,
          allocations: (db.prepare("SELECT * FROM allocations WHERE account = ? AND task_id = ?").all(account, t.id) as {
            agent: string; allocated: string; spent: string; pending: string;
          }[]).map((a): Allocation => ({ agent: from("agent", a.agent), allocated: BigInt(a.allocated), spent: BigInt(a.spent), pending: BigInt(a.pending) })).sort((a, b) => (a.agent < b.agent ? -1 : 1)),
        }),
      );
      return { seq, tasks };
    },
    saveTask(task, seq) {
      tx(() => {
        db.prepare("INSERT INTO tasks (account, id, title, budget, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET title = excluded.title, budget = excluded.budget")
          .run(account, task.id, to("text", task.title), task.budget.toString(), task.createdAt);
        kv.set("book", "seq", String(seq));
      });
    },
    deleteTask(taskId) {
      tx(() => {
        db.prepare("DELETE FROM allocations WHERE account = ? AND task_id = ?").run(account, taskId);
        db.prepare("DELETE FROM tasks WHERE account = ? AND id = ?").run(account, taskId);
      });
    },
    saveAllocation(taskId, a, later) {
      const write = () =>
        db.prepare(
          "INSERT INTO allocations (account, task_id, agent, allocated, spent, pending) VALUES (?, ?, ?, ?, ?, ?) " +
            "ON CONFLICT DO UPDATE SET allocated = excluded.allocated, spent = excluded.spent, pending = excluded.pending",
        ).run(account, taskId, to("agent", a.agent), a.allocated.toString(), a.spent.toString(), a.pending.toString());
      later ? light(write) : write();
    },
  };

  const approvals: ApprovalStore = {
    load: () =>
      (db.prepare("SELECT * FROM approvals WHERE account = ? ORDER BY id").all(account) as {
        id: number; agent: string; url: string; amount: string; reason: string; status: string; created_at: number; decided_at: number | null; pay_to: string | null; method: string | null; sent: string | null; body: string | null;
      }[]).map((r): Approval => ({
        id: Number(r.id), agent: from("agent", r.agent), url: from("url", r.url), amount: BigInt(r.amount), reason: from("text", r.reason),
        status: r.status as Approval["status"], createdAt: Number(r.created_at), ...(r.decided_at !== null ? { decidedAt: Number(r.decided_at) } : {}),
        ...(r.pay_to && r.method ? { payTo: from("text", r.pay_to) as Address, method: r.method } : {}),
        ...(r.sent !== null ? { sent: from("text", r.sent) } : {}), ...(r.body !== null ? { body: from("text", r.body) } : {}),
      })),
    save: (a) =>
      void db.prepare(
          "INSERT INTO approvals (account, id, agent, url, amount, reason, status, created_at, decided_at, pay_to, method, sent, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
            "ON CONFLICT DO UPDATE SET url = excluded.url, amount = excluded.amount, status = excluded.status, decided_at = excluded.decided_at, body = excluded.body",
        )
        // The whole address and the body only while the request can still be approved or used: the user has to see what is asked, and the same call has to match
        .run(account, a.id, to("agent", a.agent), to("url", a.status === "pending" || a.status === "approved" ? a.url : withoutInputs(a.url)), a.amount.toString(), to("text", a.reason), a.status, a.createdAt, a.decidedAt ?? null, to("text", a.payTo), a.method ?? null, to("text", a.sent), a.status === "pending" || a.status === "approved" ? to("text", a.body) : null),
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
          (r): [string, PendingCheck] => [r.entry_id, { agent: from("agent", r.agent), taskId: Number(r.task_id), amount: BigInt(r.amount) }],
        ),
      ),
    set: (id, p) =>
      void db.prepare("INSERT INTO pending_checks (account, entry_id, agent, task_id, amount) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET amount = excluded.amount")
        .run(account, id, to("agent", p.agent), p.taskId, p.amount.toString()),
    delete: (id) => void db.prepare("DELETE FROM pending_checks WHERE account = ? AND entry_id = ?").run(account, id),
  };

  const UNSEEN = "unseen"; // in the answer column: see HistoryRecord.unseen
  type HistoryRow = {
    seq: number; answer: string | null; kind: string; at: number; amount: string; task_id: number | null; agent: string | null; url: string | null; pay_to: string | null; tx: string | null; source: string | null; fee: string | null;
  };
  const toHistory = (r: HistoryRow): HistoryRecord => ({
    id: Number(r.seq), kind: r.kind as HistoryKind, at: Number(r.at), amount: BigInt(r.amount),
    ...(r.task_id !== null ? { taskId: Number(r.task_id) } : {}),
    ...(r.agent !== null ? { agent: from("agent", r.agent) } : {}),
    ...(r.url !== null ? { url: from("url", r.url) } : {}),
    ...(r.pay_to !== null ? { payTo: from("payTo", r.pay_to) } : {}),
    ...(r.tx !== null ? { tx: from("tx", r.tx) } : {}),
    ...(r.source !== null ? { source: r.source } : {}),
    ...(r.fee !== null ? { fee: BigInt(r.fee) } : {}),
    ...(r.answer === UNSEEN ? { unseen: true as const } : r.answer !== null ? { answer: r.answer as OddAnswer } : {}),
  });
  // Same rules as matchesHistory; site search with instr (to avoid dealing with escaping % and _ in LIKE)
  const historyWhere = (o: HistoryFilter) => {
    const where = ["account = ?"];
    const args: (string | number)[] = [account];
    if (o.taskId !== undefined) (where.push("task_id = ?"), args.push(o.taskId));
    if (o.kind !== undefined) (where.push("kind = ?"), args.push(o.kind));
    if (o.from !== undefined) (where.push("at >= ?"), args.push(o.from));
    if (o.to !== undefined) (where.push("at <= ?"), args.push(o.to));
    if (o.host) (where.push("instr(lower(COALESCE(opened(account, url), '')), lower(?)) > 0"), args.push(o.host));
    if (o.agent) (where.push("agent = ?"), args.push(seal.seal(account, "agent", o.agent)));
    return { where: where.join(" AND "), args };
  };
  const history: HistoryStore = {
    add: (r) =>
      void db.prepare("INSERT INTO history (account, kind, at, amount, task_id, agent, url, pay_to, tx, source, fee, answer) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(account, r.kind, r.at, r.amount.toString(), r.taskId ?? null, to("agent", r.agent), to("url", r.url), to("payTo", r.payTo), to("tx", r.tx), r.source ?? null, r.fee !== undefined ? r.fee.toString() : null, r.unseen ? UNSEEN : (r.answer ?? null)),
    oddAnswer: (tx, answer) => void db.prepare("UPDATE history SET answer = ? WHERE account = ? AND kind = 'payment' AND tx = ?").run(answer, account, to("tx", tx)),
    // The newest 20,000: who buys more than that in a day is only asked once more than needed. With a single MIN, `at` and `amount` are those of its row
    boughtFrom: (payTo, { until, atLeast }) =>
      (db.prepare(
        `SELECT url, SUM(CASE WHEN at <= ? THEN amount ELSE 0 END) AS paid, MIN(seq), at AS since, amount AS first, COUNT(*) AS good, SUM(amount >= ?) AS alike
         FROM (SELECT seq, at, url, CAST(amount AS INTEGER) AS amount, answer FROM history WHERE account = ? AND kind = 'payment' AND lower(pay_to) = lower(?) ORDER BY seq DESC LIMIT 20000)
         WHERE answer IS NULL AND url IS NOT NULL GROUP BY url`,
      ).all(until, atLeast, account, to("payTo", payTo)) as { url: string; paid: number; first: number; since: number; good: number; alike: number }[])
        .map((r) => ({ url: from("url", r.url), paid: BigInt(r.paid), first: BigInt(r.first), since: Number(r.since), good: Number(r.good), like: Number(r.alike) })),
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
    // Quarter hours are fine enough for any local day (time zones differ by whole quarters) and keep a busy month small
    spending: (q) => {
      const [first, end] = [q.edges[0]!, q.edges[q.edges.length - 1]!];
      const times = db.prepare("SELECT at / 900 * 900 AS slot, COUNT(*) AS n, SUM(CAST(amount AS INTEGER)) AS paid FROM history WHERE account = ? AND kind = 'payment' AND at >= ? AND at < ? GROUP BY slot")
        .all(account, first, end) as { slot: number; n: number; paid: number | bigint }[];
      const sites = db.prepare("SELECT url, agent, COUNT(*) AS n, SUM(CAST(amount AS INTEGER)) AS paid, MAX(at) AS last FROM history WHERE account = ? AND kind = 'payment' AND at >= ? AND at < ? GROUP BY url, agent")
        .all(account, q.from ?? first, q.until ?? end) as { url: string | null; agent: string | null; n: number; paid: number | bigint; last: number }[];
      return spendingTotals(q, times.map((r) => ({ at: Number(r.slot), paid: BigInt(r.paid), count: Number(r.n) })),
        sites.map((r) => ({ url: r.url && from("url", r.url), agent: r.agent && from("agent", r.agent), paid: BigInt(r.paid), count: Number(r.n), last: Number(r.last) })));
    },
    facets: () => historyFacets((db.prepare("SELECT * FROM history WHERE account = ? ORDER BY seq DESC LIMIT 1000").all(account) as HistoryRow[]).map(toHistory)),
  };

  // Client ledger (@allotrxyz/client LedgerStore: load all / save all). Settled (spent/released)
  // and old records are pruned when written to disk: reconciliation only needs those awaiting a result, the past is in history.
  const keep = opts.ledgerKeepSeconds ?? 7 * 86400;
  const ledger: LedgerStore = {
    load: async () =>
      (db.prepare("SELECT data FROM ledger WHERE account = ? ORDER BY created_at").all(account) as { data: string }[]).map((r) => JSON.parse(from("record", r.data)) as LedgerEntry),
    // Writes only what the client says has changed: a save comes several times per payment. Not told what: the whole list.
    save: async (entries, changes) => {
      const write = () => tx(() => {
        const ids = () => db.prepare("SELECT id FROM ledger WHERE account = ?").all(account) as { id: string }[];
        const rows = changes ?? new Map<string, LedgerEntry | null>([...ids().map((r) => [r.id, null] as const), ...entries.map((e) => [e.id, e] as const)]);
        const put = db.prepare("INSERT INTO ledger (account, id, status, created_at, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT (account, id) DO UPDATE SET status = excluded.status, created_at = excluded.created_at, data = excluded.data");
        const del = db.prepare("DELETE FROM ledger WHERE account = ? AND id = ?");
        // What was asked (after "?") isn't needed to settle the check
        for (const [id, e] of rows) e ? put.run(account, id, e.status, e.createdAt, to("record", JSON.stringify({ ...e, url: withoutInputs(e.url) }))) : del.run(account, id);
        db.prepare("DELETE FROM ledger WHERE account = ? AND status != 'reserved' AND created_at < ?").run(account, now() - keep);
      });
      // Light: a new check (nothing is sent before its row in pending_checks, an ordinary write, is there too) and one paid with a receipt
      // (tools.ts counts the payment right after, in an ordinary write). Without the second one the check is still open and gets settled from
      // the chain. What a seller answered or failed to answer is evidence about it: an ordinary write.
      const plain = (e: LedgerEntry | null) => !e || (!e.note && !e.claimedTx && !e.transportError && (e.status === "reserved" || (e.status === "spent" && !!e.txHash)));
      changes && [...changes.values()].every(plain) ? light(write) : write();
    },
  };

  const blocklist: BlocklistStore = {
    load: async () => (db.prepare("SELECT data FROM blocklist WHERE account = ?").all(account) as { data: string }[]).map((r) => JSON.parse(from("record", r.data)) as BlockRecord),
    save: async (entries) => {
      tx(() => {
        const key = (kind: string, value: string) => `${kind}\u0000${value}`;
        const have = new Map((db.prepare("SELECT kind, value, data FROM blocklist WHERE account = ?").all(account) as { kind: string; value: string; data: string }[]).map((r) => [key(r.kind, r.value), r]));
        const put = db.prepare("INSERT INTO blocklist (account, kind, value, data) VALUES (?, ?, ?, ?) ON CONFLICT (account, kind, value) DO UPDATE SET data = excluded.data");
        for (const e of entries) {
          const data = seal.seal(account, "record", JSON.stringify(e)), value = seal.seal(account, "text", e.value); // the same text gives the same one
          const k = key(e.kind, value);
          if (have.get(k)?.data !== data) put.run(account, e.kind, value, data);
          have.delete(k);
        }
        const del = db.prepare("DELETE FROM blocklist WHERE account = ? AND kind = ? AND value = ?");
        for (const r of have.values()) del.run(account, r.kind, r.value);
      });
    },
  };

  return { book, approvals, anomalies, pending, history, kv, ledger, blocklist, together: tx };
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
  const changed = (id: string) => noteAccountChange(db, id, now());
  return {
    create(a) {
      try {
        db.prepare("INSERT INTO accounts (id, email, google_sub, created_at) VALUES (?, ?, ?, ?)").run(a.id, a.email ? lc(a.email) : null, a.googleSub ?? null, now());
        changed(a.id);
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
    setEmail: (id, email) => (db.prepare("UPDATE accounts SET email = ? WHERE id = ?").run(lc(email), id), changed(id)),
    setGoogleSub: (id, sub) => (db.prepare("UPDATE accounts SET google_sub = ? WHERE id = ?").run(sub, id), changed(id)),
    acceptTerms: (id, t, proof) =>
      (db.prepare("UPDATE accounts SET terms_version = ?, terms_at = ?, terms_method = ?, terms_proof = ? WHERE id = ?").run(t.version, t.at, t.method, proof ?? null, id), changed(id)),
    wallets,
    linkWallet(id, address) {
      return tx(() => {
        const owner = db.prepare("SELECT account FROM wallets WHERE address = ?").get(lc(address)) as { account: string } | undefined;
        if (owner) throw new AccountError(owner.account === id ? "wallet_already_linked" : "wallet_other_account");
        const max = (db.prepare("SELECT MAX(priority) AS m FROM wallets WHERE account = ?").get(id) as { m: number | null }).m;
        const w = { address: lc(address), priority: (max ?? -1) + 1, addedAt: now() };
        db.prepare("INSERT INTO wallets (address, account, priority, added_at) VALUES (?, ?, ?, ?)").run(w.address, id, w.priority, w.addedAt);
        changed(id);
        return w;
      });
    },
    // Never the account's last wallet, checked in the same statement: two removals racing (each seeing two wallets) can't
    // leave the account with none.
    unlinkWallet: (id, address) => {
      const gone = Number(db.prepare("DELETE FROM wallets WHERE account = ? AND address = ? AND (SELECT COUNT(*) FROM wallets WHERE account = ?) > 1").run(id, lc(address), id).changes) === 1;
      if (gone) changed(id);
      return gone;
    },
    setWalletOrder(id, addresses) {
      tx(() => {
        const mine = new Set(wallets(id).map((w) => w.address));
        const order = addresses.map(lc);
        if (order.length !== mine.size || order.some((a) => !mine.has(a))) throw new AccountError("wallet_order_incomplete");
        order.forEach((a, i) => db.prepare("UPDATE wallets SET priority = ? WHERE account = ? AND address = ?").run(i, id, a));
        changed(id);
      });
    },
    orchestrator: (id) => {
      const r = db.prepare("SELECT address, key_enc FROM orchestrators WHERE account = ?").get(id) as { address: string; key_enc: string } | undefined;
      return r && { address: r.address, keyEnc: r.key_enc };
    },
    setOrchestrator: (id, address, keyEnc) =>
      (db.prepare("INSERT INTO orchestrators (account, address, key_enc, created_at) VALUES (?, ?, ?, ?)").run(id, lc(address), keyEnc, now()), changed(id)),
    all: () => (db.prepare("SELECT * FROM accounts ORDER BY created_at").all() as Row[]).map((r) => toAccount(r)!),
  };
}

// ── Grant index (local copy of on-chain SpendController grants) ──────────────

export type IndexedGrant = { id: number; owner: string; agent: string; parent: number; expiry: number; revoked: boolean };

export interface GrantIndexStore {
  cursor(): number; // the last scanned grant id
  upsert(grants: IndexedGrant[], cursor: number): void;
  setRevoked(id: number, revoked: boolean): void;
  /** What the chain says now of a grant that was read before: a replaced block may have had another one under its number. */
  correct(g: IndexedGrant): void;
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
    correct: (g) => void db.prepare("UPDATE grants SET owner = ?, agent = ?, parent = ?, expiry = ?, revoked = ? WHERE id = ?").run(lc(g.owner), lc(g.agent), g.parent, g.expiry, g.revoked ? 1 : 0, g.id),
    byAgent: (agent) =>
      (db.prepare("SELECT * FROM grants WHERE agent = ? ORDER BY id").all(lc(agent)) as { id: number; owner: string; agent: string; parent: number; expiry: number; revoked: number }[]).map(
        (g) => ({ id: Number(g.id), owner: g.owner, agent: g.agent, parent: Number(g.parent), expiry: Number(g.expiry), revoked: g.revoked === 1 }),
      ),
    byOwner: (owner) => (db.prepare("SELECT id FROM grants WHERE owner = ? ORDER BY id").all(lc(owner)) as { id: number }[]).map((r) => Number(r.id)),
  };
}
