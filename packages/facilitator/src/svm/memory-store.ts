// In-memory SvmSettlementStore for tests and quick trials: a restart forgets everything, so never settle real money with it.

import type { SolAddress } from "@allotrxyz/shared";
import { SVM_ERR } from "@allotrxyz/shared";
import type { SvmSent, SvmSettlementRecord, SvmSettlementStore, SvmStatus, SvmTerms } from "./ports.ts";

export class MemorySvmSettlementStore implements SvmSettlementStore {
  readonly records = new Map<string, SvmSettlementRecord>();
  #claims = 0;
  readonly #now: () => number;
  constructor(opts: { now?: () => number } = {}) {
    this.#now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  }

  async get(key: string) {
    const r = this.records.get(key);
    return r && { ...r };
  }
  async claim(terms: SvmTerms, staleSeconds: number) {
    const cur = this.records.get(terms.key);
    if (cur && !(cur.status === "submitting" && this.#now() - cur.updatedAt >= staleSeconds)) return null;
    const claim = ++this.#claims;
    this.records.set(terms.key, { ...terms, status: "submitting", claim, updatedAt: this.#now() });
    return claim;
  }
  async release(key: string, claim: number) {
    const r = this.records.get(key);
    if (r?.status === "submitting" && r.claim === claim) this.records.delete(key);
  }
  async sent(key: string, claim: number, s: SvmSent) {
    const r = this.records.get(key);
    if (r?.status !== "submitting" || r.claim !== claim) return false;
    this.records.set(key, { ...r, ...s, status: "pending", updatedAt: this.#now() });
    return true;
  }
  async transition(key: string, from: SvmStatus, to: { status: SvmStatus; errorReason?: string; errorMessage?: string }) {
    const r = this.records.get(key);
    if (r?.status !== from) return false;
    this.records.set(key, { ...r, ...to, updatedAt: this.#now() });
    return true;
  }
  async open(payer?: SolAddress) {
    return [...this.records.values()].filter((r) => (r.status === "submitting" || r.status === "pending") && (!payer || r.payer === payer)).sort((a, b) => a.claim - b.claim).map((r) => ({ ...r }));
  }
  async onChainFailures(payer: SolAddress, since: number) {
    return [...this.records.values()].filter((r) => r.payer === payer && r.status === "failed" && r.errorReason === SVM_ERR.txFailed && r.updatedAt >= since).map((r) => r.updatedAt).sort((a, b) => a - b);
  }
}
