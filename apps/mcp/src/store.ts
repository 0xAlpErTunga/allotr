// Store interfaces and in-memory implementations for the MCP server's persistent state.
//
// Every component (share book, approvals, anomaly monitor, settings, credit, unreconciled checks, spending history)
// writes its state through a store interface. The in-memory implementation is for tests and use without persistence;
// the SQLite implementation (sqlite.ts) for local and hosted mode. The same port/adapter structure as the facilitator.
//
// The interfaces are SYNCHRONOUS: node:sqlite runs synchronously, so without changing the components' interfaces every change
// is written to disk immediately (before a payment is signed). If the server crashes, no share or pending amount is lost
// on restart; unreconciled checks are reconciled from the chain.

import type { OddAnswer } from "./answer.ts";
import type { Allocation, Task } from "./book.ts";
import type { Approval } from "./approvals.ts";
import type { Alert } from "./anomaly.ts";

// ── Share book ──────────────────────────────────────────────────────────────

export type BookSnapshot = { seq: number; tasks: { task: Task; allocations: Allocation[] }[] };

export interface BookStore {
  load(): BookSnapshot;
  saveTask(task: Task, seq: number): void;
  deleteTask(taskId: number): void; // also deletes the shares
  /** `light`: it needn't be on the disk before we go on (see `KvStore.set`). */
  saveAllocation(taskId: number, a: Allocation, light?: boolean): void;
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

// ── Approvals ────────────────────────────────────────────────────────────────

export interface ApprovalStore {
  load(): Approval[];
  save(a: Approval): void; // insert or update (by id)
  remove?(ids: number[]): void; // old requests that can't be used any more (without it they're only dropped from memory)
}

export class MemoryApprovalStore implements ApprovalStore {
  #items = new Map<number, Approval>();
  load() {
    return [...this.#items.values()].map((a) => ({ ...a }));
  }
  save(a: Approval) {
    this.#items.set(a.id, { ...a });
  }
  remove(ids: number[]) {
    for (const id of ids) this.#items.delete(id);
  }
}

// ── Anomaly monitor ──────────────────────────────────────────────────────────
// What persists: paused agents, milestones passed, recent alerts. Sliding window counters (events of the last
// 10 minutes) don't persist; resetting them on restart is harmless.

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

// ── Unreconciled checks (signed, outcome unknown: from which task's, which agent's share) ────────────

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

// ── Spending history (for the panel) ─────────────────────────────────────────

export type HistoryKind = "payment" | "topup" | "refund";
export type HistoryRecord = {
  kind: HistoryKind;
  at: number; // unix s
  amount: bigint;
  taskId?: number;
  agent?: string;
  url?: string;
  payTo?: string;
  tx?: string;
  source?: string; // which grant (e.g. "spend:4")
  fee?: bigint; // on a top-up, the relay submission fee (deducted from the grant in addition to the amount)
  answer?: OddAnswer; // on a payment: what this service saw arrive for it, when that was nothing
  unseen?: true; // on a payment: no receipt came with an answer, the chain told later that it was taken
  id?: number; // the record's number, when it's read from the database
};

/** History filter (the panel's Activity page). from/to unix s, both ends inclusive; host is text found in the paid URL (case-insensitive). */
export type HistoryFilter = { limit?: number; taskId?: number; kind?: HistoryKind; from?: number; to?: number; host?: string; agent?: string };
export type HistorySummary = { count: number; payments: bigint; topups: bigint; refunds: bigint; fees: bigint };
export type HistoryFacets = { agents: string[]; tasks: number[]; hosts: string[] };
/** What was paid in each slice of time (the panel's day, week and month views), and to whom, by which sub-agent. */
export type SpendingTotals = { slices: { paid: bigint; count: number }[]; by: { host: string; agent?: string; paid: bigint; count: number; last: number }[] };
/** `edges`: the slices' borders (unix s, rising; slice i is [edges[i], edges[i+1])). `by` covers from ≤ time < until, by default all of them. */
export type SpendingQuery = { edges: number[]; from?: number; until?: number };

/** `paid`: until `until`. `most`: at once; `before`: the same until `until`. `good`: how many; `like`: how many of them cost `atLeast`. */
export type Bought = { url: string; paid: bigint; most: bigint; before: bigint; good: number; like: number };

export interface HistoryStore {
  add(r: HistoryRecord): void;
  /** The answer that came for this payment was empty or only an error (answer.ts). */
  oddAnswer(tx: string, answer: OddAnswer): void;
  /** The payments to this address that brought an answer, added up by what was called. */
  boughtFrom(payTo: string, o: { until: number; atLeast: bigint }): Bought[];
  /** Newest first. */
  list(opts?: HistoryFilter): HistoryRecord[];
  /** Totals of ALL records matching the filter (no limit applied). */
  summary(opts?: HistoryFilter): HistorySummary;
  /** Payments per slice of time, and per service and sub-agent (largest first). */
  spending(q: SpendingQuery): SpendingTotals;
  /** Filter options: agent names, task numbers and paid sites in recent records. */
  facets(): HistoryFacets;
}

/** Does the record match the filter (for the in-memory store and tests; SQLite applies the same rule in SQL). */
export function matchesHistory(r: HistoryRecord, o: HistoryFilter): boolean {
  return (o.taskId === undefined || r.taskId === o.taskId) && (o.kind === undefined || r.kind === o.kind)
    && (o.from === undefined || r.at >= o.from) && (o.to === undefined || r.at <= o.to)
    && (!o.host || (r.url ?? "").toLowerCase().includes(o.host.toLowerCase()))
    && (!o.agent || r.agent === o.agent);
}

export function summarizeHistory(rows: Iterable<HistoryRecord>): HistorySummary {
  const s: HistorySummary = { count: 0, payments: 0n, topups: 0n, refunds: 0n, fees: 0n };
  for (const r of rows) {
    s.count++;
    if (r.kind === "payment") s.payments += r.amount;
    else if (r.kind === "topup") s.topups += r.amount;
    else s.refunds += r.amount;
    s.fees += r.fee ?? 0n;
  }
  return s;
}

const hostOf = (u?: string | null) => {
  try {
    return u ? new URL(u).host : "";
  } catch {
    return "";
  }
};

/** Payments already grouped by time or by (url, agent) → the slices and the list of services. */
export function spendingTotals(q: SpendingQuery, times: Iterable<{ at: number; paid: bigint; count: number }>, sites: Iterable<{ url?: string | null; agent?: string | null; paid: bigint; count: number; last: number }>): SpendingTotals {
  const slices = q.edges.slice(1).map(() => ({ paid: 0n, count: 0 }));
  for (const t of times) {
    let i = 0;
    while (i < slices.length && t.at >= q.edges[i + 1]!) i++;
    const s = t.at >= q.edges[0]! ? slices[i] : undefined;
    if (s) (s.paid += t.paid), (s.count += t.count);
  }
  const by = new Map<string, SpendingTotals["by"][number]>();
  for (const r of sites) {
    const host = hostOf(r.url), key = JSON.stringify([host, r.agent ?? null]);
    const x = by.get(key) ?? { host, ...(r.agent ? { agent: r.agent } : {}), paid: 0n, count: 0, last: 0 };
    x.paid += r.paid;
    x.count += r.count;
    x.last = Math.max(x.last, r.last);
    by.set(key, x);
  }
  return { slices, by: [...by.values()].sort((a, b) => (a.paid === b.paid ? b.count - a.count : a.paid < b.paid ? 1 : -1)) };
}

export function historyFacets(rows: HistoryRecord[]): HistoryFacets {
  const uniq = <T,>(xs: T[]) => [...new Set(xs)];
  return {
    agents: uniq(rows.map((r) => r.agent).filter((x): x is string => !!x)).sort(),
    tasks: uniq(rows.map((r) => r.taskId).filter((x): x is number => x !== undefined)).sort((a, b) => b - a),
    hosts: uniq(rows.map((r) => hostOf(r.url)).filter(Boolean)).sort(),
  };
}

export class MemoryHistoryStore implements HistoryStore {
  #items: HistoryRecord[] = [];
  add(r: HistoryRecord) {
    this.#items.push({ ...r });
  }
  oddAnswer(tx: string, answer: OddAnswer) {
    for (const r of this.#items) if (r.kind === "payment" && r.tx === tx) r.answer = answer;
  }
  boughtFrom(payTo: string, { until, atLeast }: { until: number; atLeast: bigint }) {
    const by = new Map<string, Bought>();
    for (const r of this.#items) {
      if (r.kind !== "payment" || r.payTo?.toLowerCase() !== payTo.toLowerCase() || !r.url || r.answer || r.unseen) continue;
      const b = by.get(r.url) ?? { url: r.url, paid: 0n, most: 0n, before: 0n, good: 0, like: 0 };
      const old = r.at <= until;
      by.set(r.url, { url: r.url, paid: b.paid + (old ? r.amount : 0n), most: r.amount > b.most ? r.amount : b.most, before: old && r.amount > b.before ? r.amount : b.before, good: b.good + 1, like: b.like + (r.amount >= atLeast ? 1 : 0) });
    }
    return [...by.values()];
  }
  list(opts: HistoryFilter = {}) {
    return this.#items
      .filter((r) => matchesHistory(r, opts))
      .slice()
      .reverse()
      .slice(0, opts.limit ?? 100)
      .map((r) => ({ ...r }));
  }
  summary(opts: HistoryFilter = {}) {
    return summarizeHistory(this.#items.filter((r) => matchesHistory(r, opts)));
  }
  spending(q: SpendingQuery) {
    const [first, end] = [q.edges[0]!, q.edges[q.edges.length - 1]!];
    const paid = this.#items.filter((r) => r.kind === "payment");
    return spendingTotals(q, paid.filter((r) => r.at >= first && r.at < end).map((r) => ({ at: r.at, paid: r.amount, count: 1 })),
      paid.filter((r) => r.at >= (q.from ?? first) && r.at < (q.until ?? end)).map((r) => ({ ...(r.url ? { url: r.url } : {}), ...(r.agent ? { agent: r.agent } : {}), paid: r.amount, count: 1, last: r.at })));
  }
  facets() {
    return historyFacets(this.#items.slice(-1000));
  }
}

// ── Small settings and counters (key-value) ─────────────────────────────────
// Small state like settings, grant credit, agents released by a share approval.

export interface KvStore {
  get(ns: string, key: string): string | undefined;
  /**
   * `light`: written without waiting for the disk. A crash of the process can't take it back, a power cut can, until the next ordinary
   * write puts everything before it on the disk too. Only for what may be a little old after a power cut.
   */
  set(ns: string, key: string, value: string, light?: boolean): void;
  delete(ns: string, key: string): void;
  keys(ns: string): string[];
  /** Deletes the keys of `ns` whose value (a unix time) is below `before`; returns how many keys remain in `ns`. */
  purgeBelow(ns: string, before: number): number;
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
  purgeBelow(ns: string, before: number) {
    let left = 0;
    for (const k of this.keys(ns))
      if (Number(this.get(ns, k)) < before) this.delete(ns, k);
      else left++;
    return left;
  }
}
