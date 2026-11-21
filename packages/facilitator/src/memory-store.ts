// Bellekte çalışan tahsilat kaydı. Testler ve gömülü kullanım için.
// JavaScript tek iş parçacıklı olduğundan claim() içindeki "kontrol et ve yaz" araya başka kod girmeden çalışır.

import type { SettlementRecord, SettlementStore } from "./ports.ts";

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
}
