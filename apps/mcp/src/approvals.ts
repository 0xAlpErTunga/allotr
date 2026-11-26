// Büyük harcama onayı: onay LLM'in DIŞINDAN, iznin sahibinin cüzdan imzasıyla gelir.
//
// Neden imza? Orkestratör (LLM) "kullanıcı onayladı" diyerek kendi kendine onay veremez; aksi hâlde bir satıcının
// döndürdüğü metindeki prompt injection onayı da aşabilirdi. Onay ancak izin sahibinin cüzdanıyla imzalanmış bir
// karar (EIP-712) ile verilir; web paneli bu imzayı toplar.
//
// Akış: paid_fetch eşiği aşan bir ödeme görür → bekleyen onay oluşturulur, araç HEMEN "onay gerekiyor (#id)" döner →
// kullanıcı panelden imzalar → orkestratör aynı çağrıyı tekrar yapar → onay bir kez kullanılır.

import type { Address, Hex } from "viem";
import { MemoryApprovalStore, type ApprovalStore } from "./store.ts";

export type ApprovalStatus = "pending" | "approved" | "rejected" | "used" | "expired";

export type Approval = {
  id: number;
  agent: string;
  url: string;
  amount: bigint;
  reason: string; // neden onaya düştü (eşik / duraklatılmış agent)
  status: ApprovalStatus;
  createdAt: number;
  decidedAt?: number;
};

/** Kullanıcının panelde imzaladığı karar. action: "payment" (target "#id") ya da "resume" (target agent adı). */
export const decisionTypes = {
  Decision: [
    { name: "action", type: "string" },
    { name: "target", type: "string" },
    { name: "approve", type: "bool" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

export const decisionDomain = (chainId: number) => ({ name: "Allotr MCP", version: "1", chainId }) as const;

export type DecisionMessage = { action: string; target: string; approve: boolean; deadline: bigint };

/** İmza doğrulayıcı: ECDSA ve akıllı cüzdan (ERC-1271) için sunucuda publicClient.verifyTypedData kullanılır. */
export type DecisionVerifier = (owner: Address, message: DecisionMessage, signature: Hex) => Promise<boolean>;

export class ApprovalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApprovalError";
  }
}

export class ApprovalQueue {
  #items: Approval[] = [];
  #seq = 0;
  readonly #now: () => number;
  readonly pendingTtl: number; // karar verilmeyen istek bu sürede düşer
  readonly approvedTtl: number; // onaylanan istek bu sürede kullanılmazsa düşer

  readonly #store: ApprovalStore;

  constructor(opts: { now?: () => number; pendingTtl?: number; approvedTtl?: number; store?: ApprovalStore } = {}) {
    this.#now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.pendingTtl = opts.pendingTtl ?? 3600;
    this.approvedTtl = opts.approvedTtl ?? 900;
    this.#store = opts.store ?? new MemoryApprovalStore();
    this.#items = this.#store.load();
    this.#seq = this.#items.reduce((m, a) => (a.id > m ? a.id : m), 0);
  }

  #expire() {
    const t = this.#now();
    for (const a of this.#items) {
      if (a.status === "pending" && t - a.createdAt > this.pendingTtl) (a.status = "expired"), this.#store.save(a);
      if (a.status === "approved" && t - (a.decidedAt ?? a.createdAt) > this.approvedTtl) (a.status = "expired"), this.#store.save(a);
    }
  }

  /** Bu ödeme için kullanılabilir bir onay varsa harcar ve true döner (tutar onaylanandan büyük olamaz). */
  consume(agent: string, url: string, amount: bigint): boolean {
    this.#expire();
    const a = this.#items.find((x) => x.status === "approved" && x.agent === agent && x.url === url && amount <= x.amount);
    if (!a) return false;
    a.status = "used";
    this.#store.save(a);
    return true;
  }

  /** Bekleyen onay oluşturur (aynı agent + URL için bekleyen varsa onu döndürür). */
  request(agent: string, url: string, amount: bigint, reason: string): Approval {
    this.#expire();
    const existing = this.#items.find((x) => x.status === "pending" && x.agent === agent && x.url === url);
    if (existing) {
      if (amount > existing.amount) (existing.amount = amount), this.#store.save(existing);
      return { ...existing };
    }
    const a: Approval = { id: ++this.#seq, agent, url, amount, reason, status: "pending", createdAt: this.#now() };
    this.#store.save(a);
    this.#items.push(a);
    return { ...a };
  }

  /** İmzalı kararı uygular. İmzanın iznin sahibine ait olduğunu çağıran doğrular (verifyDecision). */
  decide(id: number, approve: boolean): Approval {
    this.#expire();
    const a = this.#items.find((x) => x.id === id);
    if (!a) throw new ApprovalError(`böyle bir onay isteği yok: #${id}`);
    if (a.status !== "pending") throw new ApprovalError(`#${id} artık beklemede değil (${a.status})`);
    a.status = approve ? "approved" : "rejected";
    a.decidedAt = this.#now();
    this.#store.save(a);
    return { ...a };
  }

  get(id: number): Approval | undefined {
    this.#expire();
    const a = this.#items.find((x) => x.id === id);
    return a ? { ...a } : undefined;
  }

  pending(): Approval[] {
    this.#expire();
    return this.#items.filter((x) => x.status === "pending").map((x) => ({ ...x }));
  }

  recent(limit = 20): Approval[] {
    this.#expire();
    return this.#items.slice(-limit).reverse().map((x) => ({ ...x }));
  }
}

/** Karar imzasını doğrular: süresi geçmemiş olmalı ve iznin sahibi imzalamış olmalı. */
export async function verifyDecision(
  verify: DecisionVerifier,
  owner: Address | Address[], // barındırılan sürümde hesaba bağlı cüzdanlardan herhangi biri
  message: DecisionMessage,
  signature: Hex,
  now: number,
): Promise<Address> {
  if (message.deadline < BigInt(now)) throw new ApprovalError("imzanın süresi geçmiş");
  const signer = await firstValidSigner(Array.isArray(owner) ? owner : [owner], (a) => verify(a, message, signature));
  if (!signer) throw new ApprovalError("imza iznin sahibine (bağlı bir cüzdana) ait değil");
  return signer;
}

/** İmzayı sırayla adaylarla dener; geçerli olan ilk adresi döner (doğrulayıcı hata atarsa geçersiz sayılır). */
export async function firstValidSigner(candidates: Address[], check: (a: Address) => Promise<boolean>): Promise<Address | undefined> {
  for (const a of candidates) if (await check(a).catch(() => false)) return a;
  return undefined;
}
