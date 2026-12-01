// MCP kalıcı durumunun SQLite uygulaması (Node'un yerleşik node:sqlite modülü; ek bağımlılık yok).
//
// Tek dosya (ör. data/mcp.db), WAL kipi. Her tabloda `account` sütunu var: yerel modda "local"; barındırılan
// sürümde hesap kimliği olacak (aynı şema, kullanıcı başına satırlar). Tutarlar bigint'i kayıpsız taşımak için
// TEXT olarak saklanır. Şema sürümü PRAGMA user_version ile tutulur; ileride göçler (migration) buraya eklenir.

import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { BlockRecord, BlocklistStore, LedgerEntry, LedgerStore } from "@allotr/client";
import type { Allocation, Task } from "./book.ts";
import type { Approval } from "./approvals.ts";
import type {
  AnomalySnapshot, AnomalyStore, ApprovalStore, BookSnapshot, BookStore, HistoryFilter, HistoryKind, HistoryRecord, HistoryStore,
  KvStore, PendingCheck, PendingStore,
} from "./store.ts";
import { historyFacets } from "./store.ts";
import { SCHEMA_V3, authStore, type AuthStore } from "./oauth-store.ts";
import { sqliteDirectoryStore, type DirectoryStore } from "./directory.ts";
import { Reputation } from "./reputation.ts";

const SCHEMA_VERSION = 5;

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

// v2: çok kullanıcılı yapı. Hesap = kimlik (e-posta / Google / cüzdan ile girilir); cüzdanlar hesaba bağlanır.
const SCHEMA_V2 = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY, email TEXT UNIQUE, google_sub TEXT UNIQUE, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS wallets (
  address TEXT PRIMARY KEY,                 -- küçük harf; bir cüzdan en fazla bir hesaba bağlı
  account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  priority INTEGER NOT NULL,                -- kaynak sırası (küçük = önce)
  added_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS wallets_account ON wallets (account, priority);
CREATE TABLE IF NOT EXISTS orchestrators (
  account TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  address TEXT NOT NULL UNIQUE,             -- küçük harf
  key_enc TEXT NOT NULL,                    -- KeyVault ile şifreli (AAD = hesap)
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS grants (         -- zincirdeki SpendController izinlerinin dizini (herkes için ortak)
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
  /** Bir hesabın depoları (aynı bağlantı; satırlar `account` sütunuyla ayrılır). */
  storesFor(account: string): Omit<McpStores, "close">;
  accounts: AccountStore;
  grants: GrantIndexStore;
  auth: AuthStore; // OAuth istemcileri, kodlar, jetonlar, tarayıcı oturumları, e-posta kodları (şema v3)
  directory: DirectoryStore; // doğrulanmış satıcı dizini (şema v5, directory.ts)
  /** Ortak itibar (kara listelerden; reputation.ts). Tablo ilk çağrıda oluşur. */
  reputation(o?: Omit<ConstructorParameters<typeof Reputation>[0], "db">): Reputation;
  /** Çalışan veritabanının tutarlı tam kopyası (VACUUM INTO; yazmaları kısa süre bekletir). Hedef dosya olmamalı. */
  backup(path: string): void;
  /**
   * Veritabanını yeni bir SpendController adresine taşır (kontrat yeniden dağıtıldığında). Sadece güvenliyse:
   * hiçbir hesapta kredi partisi (eski izinlerden gelip iade edilmemiş para) ve uzlaşmamış çek yoksa. İzin dizini
   * (numaralar kontrata özel) temizlenir; hesaplar, cüzdanlar, oturumlar, geçmiş korunur. Güvenli değilse hata.
   */
  rebindSpendController(address: string): { from: string | null };
  close(): void;
};

/** Veritabanını açar (yoksa oluşturur), şemayı günceller. */
export function openMcpDatabase(path: string, opts: DbOptions = {}): McpDatabase {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (version > SCHEMA_VERSION) throw new Error(`veritabanı şeması daha yeni (v${version}); bu sürüm v${SCHEMA_VERSION} biliyor`);
  db.exec(SCHEMA);
  db.exec(SCHEMA_V2);
  db.exec(SCHEMA_V3);
  // v4: geçmişte doldurma ücreti (relay gönderim ücreti; izinden tutarla birlikte düşer). Eski satırlarda NULL.
  const historyCols = (db.prepare("PRAGMA table_info(history)").all() as { name: string }[]).map((c) => c.name);
  if (!historyCols.includes("fee")) db.exec("ALTER TABLE history ADD COLUMN fee TEXT");
  // v5: doğrulanmış satıcı dizini (tablolar sqliteDirectoryStore'da CREATE IF NOT EXISTS ile)
  if (version < SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const tx = transaction(db);
  return {
    storesFor: (account) => accountStores(db, account, tx, now, opts),
    accounts: accountStore(db, tx, now),
    grants: grantIndexStore(db, tx),
    auth: authStore(db, tx),
    directory: sqliteDirectoryStore(db, tx),
    reputation: (o = {}) => new Reputation({ db, ...o }),
    backup: (path: string) => void db.prepare("VACUUM INTO ?").run(path),
    rebindSpendController: (address) =>
      tx(() => {
        const blockers: string[] = [];
        const lots = db.prepare("SELECT account, key, value FROM kv WHERE ns = 'credit-lots'").all() as { account: string; key: string; value: string }[];
        for (const r of lots) {
          const total = (JSON.parse(r.value) as { amount: string }[]).reduce((s, l) => s + BigInt(l.amount), 0n);
          if (total > 0n) blockers.push(`${r.account}: iade edilmemiş kredi ${total}`);
        }
        const legacy = db.prepare("SELECT account, key, value FROM kv WHERE ns = 'credit' AND key LIKE 'spend:%'").all() as { account: string; key: string; value: string }[];
        for (const r of legacy) if (BigInt(r.value) > 0n) blockers.push(`${r.account}: eski kredi kaydı ${r.key} = ${r.value}`);
        const pending = db.prepare("SELECT account, COUNT(*) AS n FROM pending_checks GROUP BY account").all() as { account: string; n: number }[];
        for (const r of pending) blockers.push(`${r.account}: ${r.n} uzlaşmamış çek`);
        if (blockers.length)
          throw new Error(`SpendController taşınamaz, önce tamponları iade et ve çeklerin uzlaşmasını bekle: ${blockers.join("; ")}`);
        const from = (db.prepare("SELECT value FROM kv WHERE account = '_global' AND ns = 'meta' AND key = 'spend-controller'").get() as { value: string } | undefined)?.value ?? null;
        db.exec("DELETE FROM grants");
        db.prepare("DELETE FROM kv WHERE account = '_global' AND ns = 'grants' AND key = 'cursor'").run();
        db.prepare("INSERT INTO kv (account, ns, key, value) VALUES ('_global', 'meta', 'spend-controller', ?) ON CONFLICT DO UPDATE SET value = excluded.value").run(address.toLowerCase());
        return { from };
      }),
    close: () => db.close(),
  };
}

/** Tek hesaplı kısayol (yerel mod ve testler): veritabanını açar ve bir hesabın depolarını döndürür. */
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
  // matchesHistory ile aynı kurallar; site araması instr ile (LIKE'taki % ve _ kaçışıyla uğraşmamak için)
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

  // İstemci defteri (@allotr/client LedgerStore: tamamını yükle / tamamını kaydet). Sonuçlanmış (spent/released)
  // ve eski kayıtlar diske yazılırken budanır: uzlaştırma için sadece sonucu beklenenler gerekir, geçmiş history'de.
  const keep = opts.ledgerKeepSeconds ?? 7 * 86400;
  const ledger: LedgerStore = {
    load: async () =>
      (db.prepare("SELECT data FROM ledger WHERE account = ? ORDER BY created_at").all(account) as { data: string }[]).map((r) => JSON.parse(r.data) as LedgerEntry),
    save: async (entries) => {
      const cutoff = now() - keep;
      tx(() => {
        db.prepare("DELETE FROM ledger WHERE account = ?").run(account);
        const ins = db.prepare("INSERT INTO ledger (account, id, status, created_at, data) VALUES (?, ?, ?, ?, ?)");
        for (const e of entries) if (e.status === "reserved" || e.createdAt >= cutoff) ins.run(account, e.id, e.status, e.createdAt, JSON.stringify(e));
      });
    },
  };

  const blocklist: BlocklistStore = {
    load: async () => (db.prepare("SELECT data FROM blocklist WHERE account = ?").all(account) as { data: string }[]).map((r) => JSON.parse(r.data) as BlockRecord),
    save: async (entries) => {
      tx(() => {
        db.prepare("DELETE FROM blocklist WHERE account = ?").run(account);
        const ins = db.prepare("INSERT INTO blocklist (account, kind, value, data) VALUES (?, ?, ?, ?)");
        for (const e of entries) ins.run(account, e.kind, e.value, JSON.stringify(e));
      });
    },
  };

  return { book, approvals, anomalies, pending, history, kv, ledger, blocklist };
}

// ── Hesaplar, cüzdanlar, orkestratörler ──────────────────────────────────────

export type Account = { id: string; email?: string; googleSub?: string; createdAt: number };
export type LinkedWallet = { address: string; priority: number; addedAt: number };

export class AccountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccountError";
  }
}

export interface AccountStore {
  create(a: { id: string; email?: string; googleSub?: string }): Account;
  get(id: string): Account | undefined;
  findByEmail(email: string): Account | undefined;
  findByGoogleSub(sub: string): Account | undefined;
  findByWallet(address: string): Account | undefined;
  setEmail(id: string, email: string): void;
  setGoogleSub(id: string, sub: string): void;
  wallets(id: string): LinkedWallet[]; // kaynak sırasına göre
  linkWallet(id: string, address: string): LinkedWallet; // sıranın sonuna eklenir
  unlinkWallet(id: string, address: string): boolean;
  setWalletOrder(id: string, addresses: string[]): void;
  orchestrator(id: string): { address: string; keyEnc: string } | undefined;
  setOrchestrator(id: string, address: string, keyEnc: string): void;
  all(): Account[];
}

const lc = (a: string) => a.toLowerCase();

function accountStore(db: DatabaseSync, tx: <T>(fn: () => T) => T, now: () => number): AccountStore {
  type Row = { id: string; email: string | null; google_sub: string | null; created_at: number };
  const toAccount = (r: Row | undefined): Account | undefined =>
    r && { id: r.id, createdAt: Number(r.created_at), ...(r.email ? { email: r.email } : {}), ...(r.google_sub ? { googleSub: r.google_sub } : {}) };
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
        throw new AccountError(`hesap oluşturulamadı: ${(e as Error).message.includes("UNIQUE") ? "bu e-posta / Google hesabı zaten kayıtlı" : (e as Error).message}`);
      }
      return this.get(a.id)!;
    },
    get: (id) => one("SELECT * FROM accounts WHERE id = ?", id),
    findByEmail: (email) => one("SELECT * FROM accounts WHERE email = ?", lc(email)),
    findByGoogleSub: (sub) => one("SELECT * FROM accounts WHERE google_sub = ?", sub),
    findByWallet: (address) => one("SELECT a.* FROM accounts a JOIN wallets w ON w.account = a.id WHERE w.address = ?", lc(address)),
    setEmail: (id, email) => void db.prepare("UPDATE accounts SET email = ? WHERE id = ?").run(lc(email), id),
    setGoogleSub: (id, sub) => void db.prepare("UPDATE accounts SET google_sub = ? WHERE id = ?").run(sub, id),
    wallets,
    linkWallet(id, address) {
      return tx(() => {
        const owner = db.prepare("SELECT account FROM wallets WHERE address = ?").get(lc(address)) as { account: string } | undefined;
        if (owner) throw new AccountError(owner.account === id ? "bu cüzdan zaten bu hesaba bağlı" : "bu cüzdan başka bir hesaba bağlı");
        const max = (db.prepare("SELECT MAX(priority) AS m FROM wallets WHERE account = ?").get(id) as { m: number | null }).m;
        const w = { address: lc(address), priority: (max ?? -1) + 1, addedAt: now() };
        db.prepare("INSERT INTO wallets (address, account, priority, added_at) VALUES (?, ?, ?, ?)").run(w.address, id, w.priority, w.addedAt);
        return w;
      });
    },
    unlinkWallet: (id, address) => Number(db.prepare("DELETE FROM wallets WHERE account = ? AND address = ?").run(id, lc(address)).changes) === 1,
    setWalletOrder(id, addresses) {
      tx(() => {
        const mine = new Set(wallets(id).map((w) => w.address));
        const order = addresses.map(lc);
        if (order.length !== mine.size || order.some((a) => !mine.has(a))) throw new AccountError("sıra, hesaba bağlı cüzdanların tamamını içermeli");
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

// ── İzin dizini (zincirdeki SpendController izinlerinin yerel kopyası) ───────

export type IndexedGrant = { id: number; owner: string; agent: string; parent: number; expiry: number; revoked: boolean };

export interface GrantIndexStore {
  cursor(): number; // en son taranan izin numarası
  upsert(grants: IndexedGrant[], cursor: number): void;
  setRevoked(id: number, revoked: boolean): void;
  byAgent(agent: string): IndexedGrant[];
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
  };
}
