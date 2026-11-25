// Pay defteri: orkestratörün görev bütçesini alt agent'lara dağıtması.
//
// Önemli: bu bir DÜZEN aracıdır, güvenlik sınırı değil. Claude'un alt agent'ları aynı MCP bağlantısını
// paylaştığı için sunucu "hangi alt agent çağırdı?" sorusunu kriptografik olarak bilemez (bkz. CLAUDE.md 7b).
// Asıl sınırlar: (1) görev bütçesi sunucunun üst sınırını aşamaz, (2) zincirdeki kullanıcı izni aşılamaz.
//
// Birden çok görev AYNI ANDA açık olabilir (aynı MCP sunucusuna bağlı farklı Claude oturumları). Her görevin kendi
// bütçesi ve payları vardır; agent adları görev içinde benzersizdir (iki görevde de "analist" olabilir).
//
//   görev #3 ─┬─ araştırmacı-1: ayrılan 0.15, harcanan 0.03, beklemede 0.01
//             ├─ araştırmacı-2: ayrılan 0.15, harcanan 0.00
//             └─ dağıtılmamış:  0.10
//   görev #4 ─── analist: ...
//
// Bir ödemenin yaşamı (istemci defterindeki "ayır ve uzlaştır" ile aynı):
//   charge  → beklemede: imzadan ÖNCE paydan ayrılır (pay yetmiyorsa imza yok)
//   settle  → harcandı: makbuz geldi ya da süre dolunca zincirde çekin kullanıldığı görüldü
//   refund  → geri döndü: imza hiç atılmadı ya da süre dolunca zincirde çekin KULLANILMADIĞI görüldü
// Başarısız istekte hemen geri verilmez: imzalı çek validBefore'a kadar bozdurulabilir. Görev bu arada kapanırsa
// geç gelen sonuç yok sayılır (başka göreve karışmaz).

export type Allocation = { agent: string; allocated: bigint; spent: bigint; pending: bigint };
export type Task = { id: number; title: string; budget: bigint; createdAt: number };
export type TaskSummary = Task & { allocated: bigint; spent: bigint; pending: bigint };

import { MemoryBookStore, type BookStore } from "./store.ts";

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
  #now: () => number;
  #store: BookStore; // her değişiklik anında yazılır (kalıcılık: sqlite.ts)

  constructor(opts: { maxTaskBudget: bigint; maxActiveTasks?: number; now?: () => number; store?: BookStore }) {
    this.maxTaskBudget = opts.maxTaskBudget;
    this.maxActiveTasks = opts.maxActiveTasks ?? 10;
    this.#now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.#store = opts.store ?? new MemoryBookStore();
    // Kayıtlı durumu yükle: sunucu yeniden başlasa da açık görevler ve paylar (beklemedeki tutarlar dahil) kalır.
    const snap = this.#store.load();
    this.#seq = snap.seq;
    for (const t of snap.tasks) {
      this.#tasks.set(t.task.id, { task: { ...t.task }, allocations: new Map(t.allocations.map((a) => [a.agent, { ...a }])) });
      if (t.task.id > this.#seq) this.#seq = t.task.id;
    }
  }

  #persist(taskId: number, a: Allocation) {
    this.#store.saveAllocation(taskId, a);
  }

  startTask(title: string, budget: bigint): Task {
    if (budget <= 0n) throw new BookError("bütçe sıfırdan büyük olmalı");
    if (budget > this.maxTaskBudget) throw new BookError(`görev bütçesi en fazla ${this.maxTaskBudget} olabilir`);
    if (this.#tasks.size >= this.maxActiveTasks)
      throw new BookError(`en fazla ${this.maxActiveTasks} görev aynı anda açık olabilir: bitenleri end_task ile kapat`);
    const task = { id: this.#seq + 1, title, budget, createdAt: this.#now() };
    this.#store.saveTask(task, task.id); // önce kalıcı yaz, sonra belleğe al
    this.#seq = task.id;
    this.#tasks.set(task.id, { task, allocations: new Map() });
    return { ...task };
  }

  /** Görevi kapatır. Sonuçlanmamış ödemeleri sonradan gelirse yok sayılır. */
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

  /** Açık görevler (en eski önce). */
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
    if (!s) throw new BookError(`açık görev yok: #${taskId} (kapanmış ya da hiç başlamamış; start_task ile yeni görev başlat)`);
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

  // Bir alt agent'ın payını belirtilen miktar kadar ARTIRIR (yoksa oluşturur). Dağıtılmamış kısmı aşamaz.
  allocate(taskId: number, agent: string, amount: bigint): Allocation {
    const s = this.#state(taskId);
    if (!agent.trim()) throw new BookError("agent adı boş olamaz");
    if (amount <= 0n) throw new BookError("miktar sıfırdan büyük olmalı");
    const free = this.unallocated(taskId);
    if (amount > free) throw new BookError(`dağıtılmamış bütçe yetersiz: kalan ${free}, istenen ${amount}`);
    const a = s.allocations.get(agent) ?? { agent, allocated: 0n, spent: 0n, pending: 0n };
    a.allocated += amount;
    s.allocations.set(agent, a);
    this.#persist(taskId, a);
    return { ...a };
  }

  // Alt agent'ın SERBEST payını havuza geri verir; harcanan ve beklemedeki kısım kayıtta kalır.
  release(taskId: number, agent: string): bigint {
    const a = this.#state(taskId).allocations.get(agent);
    if (!a) throw new BookError(`görev #${taskId} içinde böyle bir agent yok: ${agent}`);
    const freed = a.allocated - a.spent - a.pending;
    a.allocated = a.spent + a.pending;
    this.#persist(taskId, a);
    return freed;
  }

  remaining(taskId: number, agent: string): bigint {
    const a = this.#tasks.get(taskId)?.allocations.get(agent);
    return a ? a.allocated - a.spent - a.pending : 0n;
  }

  // Ödeme İMZALANMADAN önce çağrılır: pay yetmiyorsa ödeme yapılmaz. Yetiyorsa tutar "beklemede" olur.
  charge(taskId: number, agent: string, amount: bigint): void {
    const a = this.#state(taskId).allocations.get(agent);
    if (!a) throw new BookError(`${agent} için pay ayrılmamış: önce allocate_budget`);
    const free = a.allocated - a.spent - a.pending;
    if (amount > free) throw new BookError(`${agent} payı yetersiz: kalan ${free}, istenen ${amount}`);
    a.pending += amount;
    this.#persist(taskId, a); // imzadan ÖNCE kalıcı: çökerse beklemedeki tutar unutulmaz
  }

  // Beklemedeki tutar kesin harcandı (makbuz geldi ya da zincirde çek kullanılmış).
  settle(agent: string, amount: bigint, taskId: number): void {
    const a = this.#tasks.get(taskId)?.allocations.get(agent);
    if (!a) return; // görev kapanmış: geç sonuç başka göreve karışmaz
    const x = amount <= a.pending ? amount : a.pending;
    a.pending -= x;
    a.spent += x;
    this.#persist(taskId, a);
  }

  // Beklemedeki tutar geri döner: imza hiç atılmadı ya da süresi dolan çek zincirde kullanılmadı.
  refund(agent: string, amount: bigint, taskId: number): void {
    const a = this.#tasks.get(taskId)?.allocations.get(agent);
    if (!a) return;
    a.pending -= amount <= a.pending ? amount : a.pending;
    this.#persist(taskId, a);
  }

  list(taskId: number): Allocation[] {
    return [...this.#state(taskId).allocations.values()].map((a) => ({ ...a }));
  }
}
