// Usage fee ledger: the relay charges its top-up fee on what the agent SPENDS, not on the amount topped up.
//
//   spent = USDC leaving the agent's wallet, excluding transfers to the grant owners (refunds) and to the fee recipient
//   owed  = floor(bps% × spent) − fees paid (from the grant at top-ups + from the wallet at refunds)
//
// Outgoing transfers are read from the chain: in the background (`tick`, every ~15 s) the relay scans USDC Transfer
// events leaving the agents it knows with a single getLogs call. So it doesn't matter who sent them: a refund sent to
// the owner by bypassing the relay still counts as a refund; self-sent top-ups never interfere (only outflows count).
// No fee falls on money waiting in the buffer or refunded.
//
// Why continuous scanning: some RPCs (e.g. the public sepolia.base.org) cap eth_getLogs at 200 blocks; scanning history
// after the fact would mean millions of blocks. With continuous scanning each call only covers the last few blocks.
//
// Cumulative: an under-collected fee isn't dropped but carries over to the next top-up/refund; rounded down, never over-collected.
// The scan may lag by a few seconds: a payment made just now is charged on the next operation (a delay in the user's favour).
// First sight: the agent's record starts at that block (no retroactive debt). If the record is lost, it starts again.
// Owners: the owners of the grants the relay has carried for this agent. Only money sent to the owner of a grant used
// without the relay counts as spent (if that grant never went through the relay, the relay can't know about it).

import { getAddress, type Address, type PublicClient } from "viem";

/** Per-agent record. `out`: how much went to whom (lowercase address → total). */
export type UsageRecord = {
  since: bigint; // transfers AFTER this block are counted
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
  /** Writes a range's transfers and the new cursor in ONE go (if interrupted, neither is written: no double counting). */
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

/** Debt from total spent and fees paid (rounded down: the user is never over-charged). */
export function usageFeeOwed(spent: bigint, paid: bigint, bps: number): bigint {
  const due = (spent * BigInt(bps)) / 10_000n;
  return due > paid ? due - paid : 0n;
}

export type AgentTransfer = { from: Address; to: Address; value: bigint; block: bigint };

/** Chain reads (viem implementation `viemUsageLogs`; a fake in tests). Ranges are inclusive. */
export interface UsageLogs {
  latestBlock(): Promise<bigint>;
  /** USDC Transfer events, from ∈ agents. */
  transfersFrom(agents: Address[], fromBlock: bigint, toBlock: bigint): Promise<AgentTransfer[]>;
}

export function usageFeeLedger(o: {
  store: UsageStore;
  logs: UsageLogs;
  bps: number;
  recipient: Address;
  chunk?: bigint; // block range of a single getLogs request (default 200 for providers capped at 200)
  maxChunksPerTick?: number; // at most this many requests per round when catching up after a long outage
  agentsPerCall?: number; // number of agent addresses per request (topic list)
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

  /** One scan round: from the cursor to the latest block (at most maxChunks ranges). Returns the number of ranges scanned. */
  async function scanOnce(): Promise<number> {
    const latest = await o.logs.latestBlock();
    const saved = o.store.cursor();
    if (saved === undefined) {
      // First start: history isn't scanned (agents' records start at the block where they were first seen).
      o.store.applyScan(latest, []);
      return 0;
    }
    if (!o.store.agents().length) {
      o.store.applyScan(latest, []); // no agents tracked: the cursor jumps straight ahead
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
    /** The agent's current debt. If it has no record, tracking starts from this block (call BEFORE a top-up). */
    async owed(agent: Address): Promise<UsageFee> {
      return usage(await ensure(getAddress(agent)));
    },
    /** A top-up sent by the relay and confirmed: the fee paid from the grant; the grant owner is learned as a refund address. */
    recordTopUp(agent: Address, owner: Address, fee: bigint): void {
      note(agent, owner, fee);
    },
    /** A refund sent by the relay and confirmed, and/or the fee deducted at the refund. */
    recordRefund(agent: Address, owner: Address, fee: bigint): void {
      note(agent, owner, fee);
    },
    /** Background scan (one round at a time). Throws; the caller logs it and the cursor doesn't move. */
    tick(): Promise<number> {
      ticking ??= scanOnce().finally(() => (ticking = undefined));
      return ticking;
    },
  };
}

export type UsageFeeLedger = ReturnType<typeof usageFeeLedger>;

// ── viem implementation ────────────────────────────────────────────────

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

