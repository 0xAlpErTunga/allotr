// Kullanım ücreti defteri: relay doldurma ücretini doldurulan tutardan değil agent'ın HARCADIĞINDAN alır.
//
//   harcanan = agent cüzdanından çıkan USDC; iznin sahiplerine (iade) ve ücret alıcısına giden hariç
//   borç     = taban(%bps × harcanan) − ödenen ücretler (doldurmalarda izinden + iadelerde cüzdandan)
//
// Çıkan transferler zincirden okunur: relay arka planda (`tick`, ~15 sn'de bir) tanıdığı agent'lardan çıkan USDC
// Transfer olaylarını tek getLogs çağrısıyla tarar. Bu yüzden kimin gönderdiği fark etmez: relay'i atlayıp sahibe
// kendi gönderilen iade de iade sayılır; kendi gönderilen doldurmalar hiç karışmaz (sadece çıkışlar sayılır).
// Tamponda bekleyen ve iade edilen paraya ücret düşmez.
//
// Neden sürekli tarama: bazı RPC'ler (ör. herkese açık sepolia.base.org) eth_getLogs'u 200 blokla sınırlıyor; geçmişi
// sonradan taramak milyonlarca blok demek. Sürekli taramada her çağrı sadece son birkaç bloğu kapsar.
//
// Toplamlı: eksik alınan ücret silinmez, sonraki doldurmaya/iadeye devreder; aşağı yuvarlanır, fazla alınamaz.
// Tarama birkaç saniye geride kalabilir: o anki ödeme sonraki işlemde ücretlenir (kullanıcı lehine gecikme).
// İlk görüş: agent'ın kaydı o bloktan başlar (geçmişe dönük borç yok). Kayıt kaybolursa yeniden başlar.
// Sahipler: relay'in bu agent için taşıdığı izinlerin sahipleri. Sadece relay'siz kullanılan bir iznin sahibine giden
// para harcanan sayılır (o izin relay'den hiç geçmediyse relay onu bilemez).

import { getAddress, type Address, type PublicClient } from "viem";

/** Agent başına kayıt. `out`: kime ne kadar çıktı (adres küçük harf → toplam). */
export type UsageRecord = {
  since: bigint; // bu bloktan SONRAKİ transferler sayılır
  feesPaid: bigint;
  owners: Address[];
  out: Record<string, bigint>;
};

export type ScanDelta = { agent: Address; to: Address; value: bigint };

export interface UsageStore {
  get(agent: Address): UsageRecord | undefined;
  set(agent: Address, r: UsageRecord): void;
  agents(): { agent: Address; since: bigint }[];
  cursor(): bigint | undefined;
  /** Bir aralığın transferlerini ve yeni imleci TEK seferde yazar (yarıda kalırsa ikisi de yazılmaz: çift sayım yok). */
  applyScan(cursor: bigint, deltas: ScanDelta[]): void;
}

const key = (a: Address) => a.toLowerCase();
const clone = (r: UsageRecord): UsageRecord => ({ ...r, owners: [...r.owners], out: { ...r.out } });

export class MemoryUsageStore implements UsageStore {
  readonly #m = new Map<string, UsageRecord>();
  #cursor: bigint | undefined;
  get(agent: Address) {
    const r = this.#m.get(key(agent));
    return r && clone(r);
  }
  set(agent: Address, r: UsageRecord) {
    this.#m.set(key(agent), clone(r));
  }
  agents() {
    return [...this.#m].map(([a, r]) => ({ agent: getAddress(a), since: r.since }));
  }
  cursor() {
    return this.#cursor;
  }
  applyScan(cursor: bigint, deltas: ScanDelta[]) {
    for (const d of deltas) {
      const r = this.#m.get(key(d.agent));
      if (r) r.out[key(d.to)] = (r.out[key(d.to)] ?? 0n) + d.value;
    }
    this.#cursor = cursor;
  }
}

export type UsageFee = { spent: bigint; paid: bigint; owed: bigint };

/** Toplam harcanan ve ödenmiş ücretten borç (aşağı yuvarlanır: kullanıcıdan asla fazla alınmaz). */
export function usageFeeOwed(spent: bigint, paid: bigint, bps: number): bigint {
  const due = (spent * BigInt(bps)) / 10_000n;
  return due > paid ? due - paid : 0n;
}

export type AgentTransfer = { from: Address; to: Address; value: bigint; block: bigint };

/** Zincir okuma (viem uygulaması `viemUsageLogs`; testlerde sahte). Aralık uçlar dahil. */
export interface UsageLogs {
  latestBlock(): Promise<bigint>;
  /** USDC Transfer olayları, from ∈ agents. */
  transfersFrom(agents: Address[], fromBlock: bigint, toBlock: bigint): Promise<AgentTransfer[]>;
}

export function usageFeeLedger(o: {
  store: UsageStore;
  logs: UsageLogs;
  bps: number;
  recipient: Address;
  chunk?: bigint; // tek getLogs isteğinin blok aralığı (200 sınırlı sağlayıcılar için varsayılan 200)
  maxChunksPerTick?: number; // uzun kesintiden sonra yetişirken tek turda en fazla bu kadar istek
  agentsPerCall?: number; // tek istekteki agent adresi sayısı (topic listesi)
}) {
  const recipient = getAddress(o.recipient);
  const chunk = o.chunk ?? 200n;
  const maxChunks = o.maxChunksPerTick ?? 50;
  const perCall = o.agentsPerCall ?? 100;
  let ticking: Promise<number> | undefined;

  const usage = (r: UsageRecord): UsageFee => {
    const skip = new Set([...r.owners.map(key), key(recipient)]);
    let spent = 0n;
    for (const [to, v] of Object.entries(r.out)) if (!skip.has(to)) spent += v;
    return { spent, paid: r.feesPaid, owed: usageFeeOwed(spent, r.feesPaid, o.bps) };
  };
  const ensure = async (agent: Address): Promise<UsageRecord> => {
    let r = o.store.get(agent);
    if (!r) o.store.set(agent, (r = { since: await o.logs.latestBlock(), feesPaid: 0n, owners: [], out: {} }));
    return r;
  };
  const note = (agent: Address, owner: Address | undefined, fee: bigint) => {
    const a = getAddress(agent);
    const r = o.store.get(a) ?? { since: 0n, feesPaid: 0n, owners: [], out: {} };
    r.feesPaid += fee;
    if (owner && !r.owners.some((x) => key(x) === key(owner))) r.owners.push(getAddress(owner));
    o.store.set(a, r);
  };

  /** Bir tarama turu: imleçten son bloğa kadar (en fazla maxChunks aralık). Taranan aralık sayısını döner. */
  async function scanOnce(): Promise<number> {
    const latest = await o.logs.latestBlock();
    const saved = o.store.cursor();
    if (saved === undefined) {
      // İlk açılış: geçmiş taranmaz (agent'ların kaydı ilk görüldükleri bloktan başlar).
      o.store.applyScan(latest, []);
      return 0;
    }
    if (!o.store.agents().length) {
      o.store.applyScan(latest, []); // izlenen agent yok: imleç doğrudan ileri
      return 0;
    }
    let cursor: bigint = saved;
    let n = 0;
    while (cursor < latest && n < maxChunks) {
      const from: bigint = cursor + 1n;
      const to: bigint = from + chunk - 1n < latest ? from + chunk - 1n : latest;
      const agents = o.store.agents();
      const since = new Map(agents.map((a) => [key(a.agent), a.since]));
      const deltas: ScanDelta[] = [];
      for (let i = 0; i < agents.length; i += perCall) {
        const logs = await o.logs.transfersFrom(agents.slice(i, i + perCall).map((a) => a.agent), from, to);
        for (const t of logs) if (t.block > (since.get(key(t.from)) ?? to)) deltas.push({ agent: t.from, to: t.to, value: t.value });
      }
      o.store.applyScan(to, deltas);
      cursor = to;
      n++;
    }
    return n;
  }

  return {
    bps: o.bps,
    recipient,
    /** Agent'ın şu anki borcu. Kaydı yoksa bu bloktan itibaren izlenmeye başlar (doldurmadan ÖNCE çağrılmalı). */
    async owed(agent: Address): Promise<UsageFee> {
      return usage(await ensure(getAddress(agent)));
    },
    /** Relay'in gönderip onaylanan doldurması: izinden ödenen ücret; iznin sahibi iade adresi olarak öğrenilir. */
    recordTopUp(agent: Address, owner: Address, fee: bigint): void {
      note(agent, owner, fee);
    },
    /** Relay'in gönderip onaylanan iadesi ve/veya iadede kesilen ücret. */
    recordRefund(agent: Address, owner: Address, fee: bigint): void {
      note(agent, owner, fee);
    },
    /** Arka plan taraması (aynı anda tek tur). Hata fırlatır; çağıran günlüğe yazar, imleç ilerlemez. */
    tick(): Promise<number> {
      ticking ??= scanOnce().finally(() => (ticking = undefined));
      return ticking;
    },
  };
}

export type UsageFeeLedger = ReturnType<typeof usageFeeLedger>;

// ── viem uygulaması ─────────────────────────────────────────────────────

const transferEvent = {
  type: "event", name: "Transfer",
  inputs: [
    { name: "from", type: "address", indexed: true },
    { name: "to", type: "address", indexed: true },
    { name: "value", type: "uint256", indexed: false },
  ],
} as const;

export function viemUsageLogs(pub: Pick<PublicClient, "getBlockNumber" | "getLogs">, usdc: Address): UsageLogs {
  return {
    latestBlock: () => pub.getBlockNumber(),
    async transfersFrom(agents, fromBlock, toBlock) {
      if (!agents.length) return [];
      const logs = await pub.getLogs({ address: usdc, event: transferEvent, args: { from: agents }, fromBlock, toBlock });
      return logs.map((l) => ({ from: getAddress(l.args.from!), to: getAddress(l.args.to!), value: l.args.value!, block: l.blockNumber! as bigint }));
    },
  };
}

