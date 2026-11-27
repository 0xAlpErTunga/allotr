// MCP sunucusunun kalıcı durumu için depo arayüzleri ve bellek uygulamaları.
//
// Her bileşen (pay defteri, onaylar, anomali izleyicisi, ayarlar, kredi, uzlaşmamış çekler, harcama geçmişi)
// durumunu bir depo arayüzü üzerinden yazar. Bellek uygulaması testler ve kalıcılık istemeyen kullanım için;
// SQLite uygulaması (sqlite.ts) yerel ve barındırılan mod için. Facilitator'daki port/adapter yapısının aynısı.
//
// Arayüzler SENKRONDUR: node:sqlite senkron çalışır, böylece bileşenlerin arayüzü değişmeden her değişiklik
// anında (ödeme imzalanmadan önce) diske yazılır. Sunucu çökerse yeniden açılışta hiçbir pay ya da beklemedeki
// tutar kaybolmaz; uzlaşmamış çekler zincirden uzlaştırılır.

import type { Allocation, Task } from "./book.ts";
import type { Approval } from "./approvals.ts";
import type { Alert } from "./anomaly.ts";

// ── Pay defteri ──────────────────────────────────────────────────────────────

export type BookSnapshot = { seq: number; tasks: { task: Task; allocations: Allocation[] }[] };

export interface BookStore {
  load(): BookSnapshot;
  saveTask(task: Task, seq: number): void;
  deleteTask(taskId: number): void; // payları da siler
  saveAllocation(taskId: number, a: Allocation): void;
}

export class MemoryBookStore implements BookStore {
  #seq = 0;
  #tasks = new Map<number, { task: Task; allocations: Map<string, Allocation> }>();
  load(): BookSnapshot {
    return {
      seq: this.#seq,
      tasks: [...this.#tasks.values()].map((t) => ({ task: { ...t.task }, allocations: [...t.allocations.values()].map((a) => ({ ...a })) })),
    };
  }
  saveTask(task: Task, seq: number) {
    this.#seq = seq;
    this.#tasks.set(task.id, { task: { ...task }, allocations: this.#tasks.get(task.id)?.allocations ?? new Map() });
  }
  deleteTask(taskId: number) {
    this.#tasks.delete(taskId);
  }
  saveAllocation(taskId: number, a: Allocation) {
    this.#tasks.get(taskId)?.allocations.set(a.agent, { ...a });
  }
}

// ── Onaylar ──────────────────────────────────────────────────────────────────

export interface ApprovalStore {
  load(): Approval[];
  save(a: Approval): void; // ekle ya da güncelle (id'ye göre)
}

export class MemoryApprovalStore implements ApprovalStore {
  #items = new Map<number, Approval>();
  load() {
    return [...this.#items.values()].map((a) => ({ ...a }));
  }
  save(a: Approval) {
    this.#items.set(a.id, { ...a });
  }
}

// ── Anomali izleyicisi ───────────────────────────────────────────────────────
// Kalıcı olan: duraklatılan agent'lar, geçilen kilometre taşları, son uyarılar. Kayan pencere sayaçları (son
// 10 dakikanın olayları) kalıcı değildir; yeniden başlayınca sıfırlanmaları zararsızdır.

export type AnomalySnapshot = { paused: Alert[]; crossed: [string, number][]; alerts: Alert[] };

export interface AnomalyStore {
  load(): AnomalySnapshot | null;
  save(s: AnomalySnapshot): void;
}

export class MemoryAnomalyStore implements AnomalyStore {
  #s: AnomalySnapshot | null = null;
  load() {
    return this.#s ? structuredClone(this.#s) : null;
  }
  save(s: AnomalySnapshot) {
    this.#s = structuredClone(s);
  }
}

// ── Uzlaşmamış çekler (imzalandı, sonucu belli değil: hangi görevin, hangi agent'ın payından) ────────────

export type PendingCheck = { agent: string; taskId: number; amount: bigint };

export interface PendingStore {
  load(): Map<string, PendingCheck>;
  set(entryId: string, p: PendingCheck): void;
  delete(entryId: string): void;
}

export class MemoryPendingStore implements PendingStore {
  #m = new Map<string, PendingCheck>();
  load() {
    return new Map([...this.#m].map(([k, v]) => [k, { ...v }]));
  }
  set(id: string, p: PendingCheck) {
    this.#m.set(id, { ...p });
  }
  delete(id: string) {
    this.#m.delete(id);
  }
}

// ── Harcama geçmişi (panel için) ─────────────────────────────────────────────

export type HistoryKind = "payment" | "topup" | "refund";
export type HistoryRecord = {
  kind: HistoryKind;
  at: number; // unix sn
  amount: bigint;
  taskId?: number;
  agent?: string;
  url?: string;
  payTo?: string;
  tx?: string;
  source?: string; // hangi izinden (ör. "spend:4")
  fee?: bigint; // doldurmada relay gönderim ücreti (izinden tutara ek olarak düştü)
};

export interface HistoryStore {
  add(r: HistoryRecord): void;
  /** En yeniler önce. */
  list(opts?: { limit?: number; taskId?: number; kind?: HistoryKind }): HistoryRecord[];
}

export class MemoryHistoryStore implements HistoryStore {
  #items: HistoryRecord[] = [];
  add(r: HistoryRecord) {
    this.#items.push({ ...r });
  }
  list(opts: { limit?: number; taskId?: number; kind?: HistoryKind } = {}) {
    return this.#items
      .filter((r) => (opts.taskId === undefined || r.taskId === opts.taskId) && (opts.kind === undefined || r.kind === opts.kind))
      .slice()
      .reverse()
      .slice(0, opts.limit ?? 100)
      .map((r) => ({ ...r }));
  }
}

// ── Küçük ayarlar ve sayaçlar (anahtar-değer) ───────────────────────────────
// Ayarlar, izin kredisi, pay onayıyla serbest bırakılan agent'lar gibi küçük durumlar.

export interface KvStore {
  get(ns: string, key: string): string | undefined;
  set(ns: string, key: string, value: string): void;
  delete(ns: string, key: string): void;
  keys(ns: string): string[];
}

export class MemoryKv implements KvStore {
  #m = new Map<string, string>();
  get(ns: string, key: string) {
    return this.#m.get(`${ns}\u0000${key}`);
  }
  set(ns: string, key: string, value: string) {
    this.#m.set(`${ns}\u0000${key}`, value);
  }
  delete(ns: string, key: string) {
    this.#m.delete(`${ns}\u0000${key}`);
  }
  keys(ns: string) {
    const p = `${ns}\u0000`;
    return [...this.#m.keys()].filter((k) => k.startsWith(p)).map((k) => k.slice(p.length));
  }
}
