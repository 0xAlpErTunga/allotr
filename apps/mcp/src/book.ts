// Pay defteri: orkestratörün görev bütçesini alt agent'lara dağıtması.
//
// Önemli: bu bir DÜZEN aracıdır, güvenlik sınırı değil. Claude'un alt agent'ları aynı MCP bağlantısını
// paylaştığı için sunucu "hangi alt agent çağırdı?" sorusunu kriptografik olarak bilemez (bkz. CLAUDE.md 7b).
// Asıl sınırlar: (1) görev bütçesi sunucunun üst sınırını aşamaz, (2) zincirdeki kullanıcı izni aşılamaz.
//
//   görev bütçesi ─┬─ araştırmacı-1: ayrılan 0.15, harcanan 0.03, beklemede 0.01
//                  ├─ araştırmacı-2: ayrılan 0.15, harcanan 0.00
//                  └─ dağıtılmamış:  0.10
//
// Bir ödemenin yaşamı (istemci defterindeki "ayır ve uzlaştır" ile aynı):
//   charge  → beklemede: imzadan ÖNCE paydan ayrılır (pay yetmiyorsa imza yok)
//   settle  → harcandı: makbuz geldi ya da süre dolunca zincirde çekin kullanıldığı görüldü
//   refund  → geri döndü: imza hiç atılmadı ya da süre dolunca zincirde çekin KULLANILMADIĞI görüldü
// Başarısız istekte hemen geri verilmez: imzalı çek validBefore'a kadar bozdurulabilir.

export type Allocation = { agent: string; allocated: bigint; spent: bigint; pending: bigint };
export type Task = { id: number; title: string; budget: bigint; createdAt: number };

export class BookError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BookError";
  }
}

export class AllocationBook {
  #task: Task | null = null;
  #seq = 0;
  #allocations = new Map<string, Allocation>();
  readonly maxTaskBudget: bigint;
  #now: () => number;

  constructor(opts: { maxTaskBudget: bigint; now?: () => number }) {
    this.maxTaskBudget = opts.maxTaskBudget;
    this.#now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  }

  // Yeni görev: önceki görevin payları kapanır. Önceki görevden sonuçlanmamış ödemeler (settle/refund)
  // görev numarası tutmadığı için yeni göreve karışmaz.
  startTask(title: string, budget: bigint): Task {
    if (budget <= 0n) throw new BookError("bütçe sıfırdan büyük olmalı");
    if (budget > this.maxTaskBudget) throw new BookError(`görev bütçesi en fazla ${this.maxTaskBudget} olabilir`);
    this.#task = { id: ++this.#seq, title, budget, createdAt: this.#now() };
    this.#allocations.clear();
    return { ...this.#task };
  }

  // Görevi kapatır. Sonuçlanmamış ödemeler (görev numarası tutmadığı için) yeni göreve karışmaz.
  endTask(): { task: Task; spent: bigint; pending: bigint } {
    const task = this.#requireTask();
    const out = { task: { ...task }, spent: this.spentTotal, pending: this.pendingTotal };
    this.#task = null;
    this.#allocations.clear();
    return out;
  }

  get task(): Task | null {
    return this.#task ? { ...this.#task } : null;
  }

  #requireTask(): Task {
    if (!this.#task) throw new BookError("aktif görev yok: önce start_task ile görev ve bütçe belirle");
    return this.#task;
  }

  #sum(field: "allocated" | "spent" | "pending"): bigint {
    let sum = 0n;
    for (const a of this.#allocations.values()) sum += a[field];
    return sum;
  }
  get allocatedTotal(): bigint {
    return this.#sum("allocated");
  }
  get spentTotal(): bigint {
    return this.#sum("spent");
  }
  get pendingTotal(): bigint {
    return this.#sum("pending");
  }

  get unallocated(): bigint {
    return this.#requireTask().budget - this.allocatedTotal;
  }

  // Bir alt agent'ın payını belirtilen miktar kadar ARTIRIR (yoksa oluşturur). Dağıtılmamış kısmı aşamaz.
  allocate(agent: string, amount: bigint): Allocation {
    this.#requireTask();
    if (!agent.trim()) throw new BookError("agent adı boş olamaz");
    if (amount <= 0n) throw new BookError("miktar sıfırdan büyük olmalı");
    if (amount > this.unallocated) throw new BookError(`dağıtılmamış bütçe yetersiz: kalan ${this.unallocated}, istenen ${amount}`);
    const a = this.#allocations.get(agent) ?? { agent, allocated: 0n, spent: 0n, pending: 0n };
    a.allocated += amount;
    this.#allocations.set(agent, a);
    return { ...a };
  }

  // Alt agent'ın SERBEST payını havuza geri verir; harcanan ve beklemedeki kısım kayıtta kalır.
  release(agent: string): bigint {
    const a = this.#allocations.get(agent);
    if (!a) throw new BookError(`böyle bir agent yok: ${agent}`);
    const freed = a.allocated - a.spent - a.pending;
    a.allocated = a.spent + a.pending;
    return freed;
  }

  remaining(agent: string): bigint {
    const a = this.#allocations.get(agent);
    return a ? a.allocated - a.spent - a.pending : 0n;
  }

  // Ödeme İMZALANMADAN önce çağrılır: pay yetmiyorsa ödeme yapılmaz. Yetiyorsa tutar "beklemede" olur.
  // Dönen görev numarası settle/refund'a verilir.
  charge(agent: string, amount: bigint): number {
    const task = this.#requireTask();
    const a = this.#allocations.get(agent);
    if (!a) throw new BookError(`${agent} için pay ayrılmamış: önce allocate_budget`);
    const free = a.allocated - a.spent - a.pending;
    if (amount > free) throw new BookError(`${agent} payı yetersiz: kalan ${free}, istenen ${amount}`);
    a.pending += amount;
    return task.id;
  }

  // Beklemedeki tutar kesin harcandı (makbuz geldi ya da zincirde çek kullanılmış).
  settle(agent: string, amount: bigint, taskId: number): void {
    const a = this.#current(agent, taskId);
    if (!a) return;
    const x = amount <= a.pending ? amount : a.pending;
    a.pending -= x;
    a.spent += x;
  }

  // Beklemedeki tutar geri döner: imza hiç atılmadı ya da süresi dolan çek zincirde kullanılmadı.
  refund(agent: string, amount: bigint, taskId: number): void {
    const a = this.#current(agent, taskId);
    if (!a) return;
    a.pending -= amount <= a.pending ? amount : a.pending;
  }

  #current(agent: string, taskId: number): Allocation | undefined {
    return this.#task?.id === taskId ? this.#allocations.get(agent) : undefined;
  }

  list(): Allocation[] {
    return [...this.#allocations.values()].map((a) => ({ ...a }));
  }
}
