// MCP kalıcı durumunun SQLite uygulaması (Node'un yerleşik node:sqlite modülü; ek bağımlılık yok).
//
// Tek dosya (ör. data/mcp.db), WAL kipi. Her tabloda `account` sütunu var: yerel modda "local"; barındırılan
// sürümde hesap kimliği olacak (aynı şema, kullanıcı başına satırlar). Tutarlar bigint'i kayıpsız taşımak için
// TEXT olarak saklanır. Şema sürümü PRAGMA user_version ile tutulur; ileride göçler (migration) buraya eklenir.

import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { BlockRecord, BlocklistStore, LedgerEntry, LedgerStore } from "@40two/client";
import type { Allocation, Task } from "./book.ts";
import type { Approval } from "./approvals.ts";
import type {
  AnomalySnapshot, AnomalyStore, ApprovalStore, BookSnapshot, BookStore, HistoryKind, HistoryRecord, HistoryStore,
  KvStore, PendingCheck, PendingStore,
} from "./store.ts";

const SCHEMA_VERSION = 1;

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

/** Veritabanını açar (yoksa oluşturur) ve bir hesabın depolarını döndürür. */
export function openSqliteStores(path: string, account = "local", opts: { ledgerKeepSeconds?: number; now?: () => number } = {}): McpStores {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (version > SCHEMA_VERSION) throw new Error(`veritabanı şeması daha yeni (v${version}); bu sürüm v${SCHEMA_VERSION} biliyor`);
  db.exec(SCHEMA);
  if (version < SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);

  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const tx = <T>(fn: () => T): T => {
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

  const history: HistoryStore = {
    add: (r) =>
      void db
        .prepare("INSERT INTO history (account, kind, at, amount, task_id, agent, url, pay_to, tx, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(account, r.kind, r.at, r.amount.toString(), r.taskId ?? null, r.agent ?? null, r.url ?? null, r.payTo ?? null, r.tx ?? null, r.source ?? null),
    list: (o = {}) => {
      const where = ["account = ?"];
      const args: (string | number)[] = [account];
      if (o.taskId !== undefined) (where.push("task_id = ?"), args.push(o.taskId));
      if (o.kind !== undefined) (where.push("kind = ?"), args.push(o.kind));
      const rows = db.prepare(`SELECT * FROM history WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT ?`).all(...args, o.limit ?? 100) as {
        kind: string; at: number; amount: string; task_id: number | null; agent: string | null; url: string | null; pay_to: string | null; tx: string | null; source: string | null;
      }[];
      return rows.map((r): HistoryRecord => ({
        kind: r.kind as HistoryKind, at: Number(r.at), amount: BigInt(r.amount),
        ...(r.task_id !== null ? { taskId: Number(r.task_id) } : {}),
        ...(r.agent !== null ? { agent: r.agent } : {}),
        ...(r.url !== null ? { url: r.url } : {}),
        ...(r.pay_to !== null ? { payTo: r.pay_to } : {}),
        ...(r.tx !== null ? { tx: r.tx } : {}),
        ...(r.source !== null ? { source: r.source } : {}),
      }));
    },
  };

  // İstemci defteri (@40two/client LedgerStore: tamamını yükle / tamamını kaydet). Sonuçlanmış (spent/released)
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

  return { book, approvals, anomalies, pending, history, kv, ledger, blocklist, close: () => db.close() };
}
