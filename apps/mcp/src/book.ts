// Share book: the orchestrator splitting the task budget among sub-agents.
//
// Important: this is an ORGANIZING tool, not a security boundary. Claude's sub-agents share the same MCP connection,
// so the server can't know cryptographically "which sub-agent called?".
// The real limits: (1) the task budget can't exceed the server's cap, (2) the user's on-chain grant can't be exceeded.
//
// Several tasks can be open AT THE SAME TIME (different Claude sessions connected to the same MCP server). Each task has its own
// budget and shares; agent names are unique within a task (both tasks can have an "analyst").
//
//   task #3 ─┬─ researcher-1: allocated 0.15, spent 0.03, pending 0.01
//            ├─ researcher-2: allocated 0.15, spent 0.00
//            └─ unallocated:  0.10
//   task #4 ─── analyst: ...
//
// A payment's life (same as "reserve and reconcile" in the client ledger):
//   charge  → pending: taken from the share BEFORE signing (no signature if the share isn't enough)
//   settle  → spent: the receipt arrived, or after expiry the check was seen used on-chain
//   refund  → returned: never signed, or after expiry the check was seen UNUSED on-chain
// Not returned immediately on a failed request: a signed check can be cashed until validBefore. If the task closes meanwhile
// a late result is ignored (doesn't leak into another task).

export type Allocation = { agent: string; allocated: bigint; spent: bigint; pending: bigint };
export type Task = { id: number; title: string; budget: bigint; createdAt: number };
export type TaskSummary = Task & { allocated: bigint; spent: bigint; pending: bigint };

import { formatUnits } from "viem";
import { MemoryBookStore, type BookStore } from "./store.ts";

// Amounts in errors reach the model and the user: as "0.15 USDC", not raw micro-units.
const usd = (v: bigint) => `${formatUnits(v, 6)} USDC`;

export class BookError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BookError";
  }
}

type TaskState = { task: Task; allocations: Map<string, Allocation> };

export class AllocationBook {
  #tasks = new Map<number, TaskState>();
  #seq = 0;
  readonly maxTaskBudget: bigint;
  readonly maxActiveTasks: number;
  readonly maxAgentsPerTask: number;
  #now: () => number;
  #store: BookStore; // every change is written immediately (persistence: sqlite.ts)

  constructor(opts: { maxTaskBudget: bigint; maxActiveTasks?: number; maxAgentsPerTask?: number; now?: () => number; store?: BookStore }) {
    this.maxTaskBudget = opts.maxTaskBudget;
    this.maxActiveTasks = opts.maxActiveTasks ?? 10;
    this.maxAgentsPerTask = opts.maxAgentsPerTask ?? 50;
    this.#now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.#store = opts.store ?? new MemoryBookStore();
    // Load the saved state: open tasks and shares (pending amounts included) survive a server restart.
    const snap = this.#store.load();
    this.#seq = snap.seq;
    for (const t of snap.tasks) {
      this.#tasks.set(t.task.id, { task: { ...t.task }, allocations: new Map(t.allocations.map((a) => [a.agent, { ...a }])) });
      if (t.task.id > this.#seq) this.#seq = t.task.id;
    }
  }

  #persist(taskId: number, a: Allocation, light = false) {
    this.#store.saveAllocation(taskId, a, light);
  }

  startTask(title: string, budget: bigint): Task {
    if (budget <= 0n) throw new BookError("the budget must be greater than zero");
    if (budget > this.maxTaskBudget) throw new BookError(`the task budget can be at most ${usd(this.maxTaskBudget)}`);
    if (this.#tasks.size >= this.maxActiveTasks)
      throw new BookError(`at most ${this.maxActiveTasks} tasks can be open at once: close finished ones with end_task`);
    const task = { id: this.#seq + 1, title, budget, createdAt: this.#now() };
    this.#store.saveTask(task, task.id); // write persistently first, then keep in memory
    this.#seq = task.id;
    this.#tasks.set(task.id, { task, allocations: new Map() });
    return { ...task };
  }

  /** Closes the task. Results of unsettled payments that arrive later are ignored. */
  endTask(taskId: number): { task: Task; spent: bigint; pending: bigint } {
    const s = this.#state(taskId);
    const out = { task: { ...s.task }, spent: this.#sum(s, "spent"), pending: this.#sum(s, "pending") };
    this.#store.deleteTask(taskId);
    this.#tasks.delete(taskId);
    return out;
  }

  task(taskId: number): Task | null {
    const s = this.#tasks.get(taskId);
    return s ? { ...s.task } : null;
  }

  /** Open tasks (oldest first). */
  tasks(): TaskSummary[] {
    return [...this.#tasks.values()].map((s) => ({
      ...s.task,
      allocated: this.#sum(s, "allocated"),
      spent: this.#sum(s, "spent"),
      pending: this.#sum(s, "pending"),
    }));
  }

  #state(taskId: number): TaskState {
    const s = this.#tasks.get(taskId);
    if (!s) throw new BookError(`no open task: #${taskId} (closed or never started; start a new task with start_task)`);
    return s;
  }

  #sum(s: TaskState, field: "allocated" | "spent" | "pending"): bigint {
    let sum = 0n;
    for (const a of s.allocations.values()) sum += a[field];
    return sum;
  }

  allocatedTotal(taskId: number): bigint {
    return this.#sum(this.#state(taskId), "allocated");
  }
  spentTotal(taskId: number): bigint {
    return this.#sum(this.#state(taskId), "spent");
  }
  pendingTotal(taskId: number): bigint {
    return this.#sum(this.#state(taskId), "pending");
  }
  unallocated(taskId: number): bigint {
    const s = this.#state(taskId);
    return s.task.budget - this.#sum(s, "allocated");
  }

  // INCREASES a sub-agent's share by the given amount (creates it if missing). Can't exceed the unallocated part.
  allocate(taskId: number, agent: string, amount: bigint): Allocation {
    const s = this.#state(taskId);
    if (!agent.trim()) throw new BookError("the agent name can't be empty");
    if (amount <= 0n) throw new BookError("the amount must be greater than zero");
    const free = this.unallocated(taskId);
    if (amount > free) throw new BookError(`not enough unallocated budget: remaining ${usd(free)}, requested ${usd(amount)}`);
    // Released shares keep their row (spent/pending stay on record), so the cap counts every name the task has seen:
    // otherwise allocate → release → allocate under new names would grow the task without bound.
    if (!s.allocations.has(agent) && s.allocations.size >= this.maxAgentsPerTask)
      throw new BookError(`a task can have at most ${this.maxAgentsPerTask} sub-agents: reuse an existing name or start a new task`);
    const a = s.allocations.get(agent) ?? { agent, allocated: 0n, spent: 0n, pending: 0n };
    a.allocated += amount;
    s.allocations.set(agent, a);
    this.#persist(taskId, a);
    return { ...a };
  }

  // Returns a sub-agent's FREE share to the pool; the spent and pending parts stay on record.
  release(taskId: number, agent: string): bigint {
    const a = this.#state(taskId).allocations.get(agent);
    if (!a) throw new BookError(`no such agent in task #${taskId}: ${agent}`);
    const freed = a.allocated - a.spent - a.pending;
    a.allocated = a.spent + a.pending;
    this.#persist(taskId, a);
    return freed;
  }

  remaining(taskId: number, agent: string): bigint {
    const a = this.#tasks.get(taskId)?.allocations.get(agent);
    return a ? a.allocated - a.spent - a.pending : 0n;
  }

  // Called BEFORE a payment is SIGNED: if the share isn't enough no payment is made. If it is, the amount becomes "pending".
  charge(taskId: number, agent: string, amount: bigint): void {
    const a = this.#state(taskId).allocations.get(agent);
    if (!a) throw new BookError(`no share allocated for ${agent}: allocate_budget first`);
    const free = a.allocated - a.spent - a.pending;
    if (amount > free) throw new BookError(`${agent}'s share is insufficient: remaining ${usd(free)}, requested ${usd(amount)}`);
    a.pending += amount;
    // Persisted BEFORE signing: a crash doesn't forget the pending amount. Light: the check's own record (tools.ts, "signed") follows before
    // anything is sent and puts this on the disk with it; without that record nothing was signed and the amount is given back at startup.
    this.#persist(taskId, a, true);
  }

  // The pending amount is definitely spent (the receipt arrived or the check was used on-chain).
  settle(agent: string, amount: bigint, taskId: number): void {
    const a = this.#tasks.get(taskId)?.allocations.get(agent);
    if (!a) return; // task closed: a late result doesn't leak into another task
    const x = amount <= a.pending ? amount : a.pending;
    a.pending -= x;
    a.spent += x;
    this.#persist(taskId, a);
  }

  // The pending amount comes back: never signed, or the expired check wasn't used on-chain.
  refund(agent: string, amount: bigint, taskId: number): void {
    const a = this.#tasks.get(taskId)?.allocations.get(agent);
    if (!a) return;
    a.pending -= amount <= a.pending ? amount : a.pending;
    this.#persist(taskId, a);
  }

  // Lowers a share's pending amount to `max` if it's above it (never raises it). For startup: pending that no unreconciled
  // check stands behind was charged for a payment that was never signed, and nothing else would return it.
  capPending(taskId: number, agent: string, max: bigint): void {
    const a = this.#tasks.get(taskId)?.allocations.get(agent);
    if (!a || a.pending <= max) return;
    a.pending = max;
    this.#persist(taskId, a);
  }

  list(taskId: number): Allocation[] {
    return [...this.#state(taskId).allocations.values()].map((a) => ({ ...a }));
  }
}
