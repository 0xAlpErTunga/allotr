// In-memory settlement store. For tests and embedded use.
// Since JavaScript is single-threaded, the "check and write" inside claim() runs without other code interleaving.

import { isOthers, type SettlementRecord, type SettlementStatus, type SettlementStore } from "./ports.ts";

export class MemorySettlementStore implements SettlementStore {
  readonly records = new Map<string, SettlementRecord>();
  #now = () => Math.floor(Date.now() / 1000);

  async get(key: string) {
    const r = this.records.get(key);
    return r ? { ...r } : undefined;
  }

  async claim(record: SettlementRecord) {
    const existing = this.records.get(record.key);
    if (existing && existing.status !== "failed") return false;
    this.records.set(record.key, { ...record, updatedAt: this.#now() });
    return true;
  }

  async update(key: string, patch: Partial<Omit<SettlementRecord, "key">>) {
    const r = this.records.get(key);
    if (r) this.#write(r, patch);
  }

  async transition(key: string, from: SettlementStatus, patch: Partial<Omit<SettlementRecord, "key">>, owner?: string, txHash?: string) {
    const r = this.records.get(key);
    if (!r || r.status !== from || (owner !== undefined && isOthers(r, owner)) || (txHash !== undefined && r.txHash !== txHash)) return false;
    this.#write(r, patch);
    return true;
  }

  #write(r: SettlementRecord, patch: Partial<Omit<SettlementRecord, "key">>) {
    const { owner, ...rest } = { ...r, ...patch, updatedAt: this.#now() };
    this.records.set(r.key, { ...rest, ...(owner !== undefined && rest.status !== "failed" && { owner }) });
  }
}
