// In-memory settlement store. For tests and embedded use.
// Since JavaScript is single-threaded, the "check and write" inside claim() runs without other code interleaving.

import type { SettlementRecord, SettlementStatus, SettlementStore } from "./ports.ts";

export class MemorySettlementStore implements SettlementStore {
  readonly records = new Map<string, SettlementRecord>();

  async get(key: string) {
    const r = this.records.get(key);
    return r ? { ...r } : undefined;
  }

  async claim(record: SettlementRecord) {
    const existing = this.records.get(record.key);
    if (existing && existing.status !== "failed") return false;
    this.records.set(record.key, { ...record });
    return true;
  }

  async update(key: string, patch: Partial<Omit<SettlementRecord, "key">>) {
    const r = this.records.get(key);
    if (r) this.records.set(key, { ...r, ...patch });
  }

  async transition(key: string, from: SettlementStatus, patch: Partial<Omit<SettlementRecord, "key">>) {
    const r = this.records.get(key);
    if (!r || r.status !== from) return false;
    this.records.set(key, { ...r, ...patch });
    return true;
  }
}
