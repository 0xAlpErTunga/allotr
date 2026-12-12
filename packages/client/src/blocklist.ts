// Blocklist: strike points + escalating, time-limited bans.
//
// In x402's "exact" scheme a server can cash the signed check without sending the data (the fair exchange problem).
// We can't prevent this but we can detect it. Still, "no receipt but the check was used" isn't always
// fraud: the connection may have dropped or the chain may have been slow. So:
//
//   1. Late settlements with proof get no strike at all (ledger.reconcile separates them).
//   2. Every event without proof is a STRIKE. Strikes are counted within a time window; old ones drop off.
//   3. When the threshold is crossed within the window, a TIME-LIMITED ban starts; each new ban is longer than the last
//      (default: 24 hours → 7 days → permanent).
//   4. Bans can be lifted manually.
//
// The cost of a false positive is low: thanks to the per-request cap, the most lost in a single event is one request's fee.

import { getAddress, type Address } from "viem";
import { normalizeHost } from "@allotrxyz/shared";

export type StrikePolicy = {
  threshold: number; // how many strikes within the window start a ban (1 = ban on the first failure)
  windowSeconds: number; // window in which strikes are counted
  banDurations: number[]; // successive ban durations (s); Infinity = permanent. The last value repeats.
};

export const DEFAULT_STRIKE_POLICY: StrikePolicy = {
  threshold: 2,
  windowSeconds: 7 * 24 * 3600,
  banDurations: [24 * 3600, 7 * 24 * 3600, Infinity],
};

// `soft`: the request carrying the check failed at the transport level (timeout, reset, response too large), so there's no proof
// the seller didn't deliver. Kept as evidence; counts at half weight (two soft strikes = one strike) toward bans and the
// "seller with strikes" warning, and the shared reputation network ignores it.
export type Strike = { at: number; reason: string; soft?: true; evidence?: { nonce: string; url: string; amount: string } };

/** Strike reason for a cashed check whose request failed at the transport level (always a soft strike). */
export const TRANSPORT_ERROR_REASON = "transport_error";

export type BlockRecord = {
  kind: "host" | "payTo";
  value: string; // host name (lowercase) or checksummed address
  strikes: Strike[]; // full history (kept as evidence)
  countFrom: number; // strikes before this time aren't counted (consumed by the last ban or reset manually)
  banCount: number; // how many times it has been banned so far (for the escalating duration)
  bannedUntil: number | null; // unix s; null = not banned; -1 = permanent
};

export type StrikeOutcome = {
  record: BlockRecord;
  activeStrikes: number;
  banned: boolean; // whether this strike started a ban
  bannedUntil: number | null;
};

export interface BlocklistStore {
  load(): Promise<BlockRecord[]>;
  save(entries: BlockRecord[]): Promise<void>;
}

export class MemoryBlocklistStore implements BlocklistStore {
  #entries: BlockRecord[] = [];
  async load() {
    return structuredClone(this.#entries);
  }
  async save(entries: BlockRecord[]) {
    this.#entries = structuredClone(entries);
  }
}

const PERMANENT = -1;

export class Blocklist {
  #store: BlocklistStore;
  #records: BlockRecord[] | null = null;
  #now: () => number;
  readonly policy: StrikePolicy;

  constructor(opts: { store?: BlocklistStore; now?: () => number; policy?: Partial<StrikePolicy> } = {}) {
    this.#store = opts.store ?? new MemoryBlocklistStore();
    this.#now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.policy = { ...DEFAULT_STRIKE_POLICY, ...opts.policy };
  }

  // Concurrent first calls share one load: otherwise the later load would replace the array an earlier caller already changed
  // (a strike added in between would be lost). A failed load isn't cached.
  #loading: Promise<BlockRecord[]> | null = null;
  async #load() {
    if (this.#records) return this.#records;
    this.#loading ??= this.#store.load().then(
      (r) => (this.#records = r),
      (e) => {
        this.#loading = null;
        throw e;
      },
    );
    return this.#loading;
  }

  #normalize(kind: BlockRecord["kind"], value: string) {
    return kind === "payTo" ? getAddress(value) : normalizeHost(value);
  }

  #active(r: BlockRecord, now: number) {
    const since = Math.max(r.countFrom, now - this.policy.windowSeconds);
    const recent = r.strikes.filter((s) => s.at > since);
    const soft = recent.filter((s) => s.soft).length;
    return recent.length - soft + Math.floor(soft / 2);
  }

  #isBanned(r: BlockRecord, now: number) {
    return r.bannedUntil === PERMANENT || (r.bannedUntil !== null && now < r.bannedUntil);
  }

  async addStrike(kind: BlockRecord["kind"], value: string, strike: Omit<Strike, "at">): Promise<StrikeOutcome> {
    const records = await this.#load();
    const now = this.#now();
    const v = this.#normalize(kind, value);
    let r = records.find((x) => x.kind === kind && x.value === v);
    if (!r) {
      r = { kind, value: v, strikes: [], countFrom: 0, banCount: 0, bannedUntil: null };
      records.push(r);
    }
    // One strike per check: the same evidence (the check's nonce) reported again, e.g. by two overlapping reconcile rounds,
    // doesn't count twice.
    const nonce = strike.evidence?.nonce.toLowerCase();
    if (nonce && r.strikes.some((s) => s.evidence?.nonce.toLowerCase() === nonce))
      return { record: structuredClone(r), activeStrikes: this.#active(r, now), banned: false, bannedUntil: r.bannedUntil };
    r.strikes.push({ ...strike, at: now });

    let banned = false;
    const active = this.#active(r, now);
    if (!this.#isBanned(r, now) && active >= this.policy.threshold) {
      const d = this.policy.banDurations;
      const duration = d[Math.min(r.banCount, d.length - 1)];
      r.banCount += 1;
      r.bannedUntil = duration === Infinity ? PERMANENT : now + duration;
      r.countFrom = now; // these strikes were "consumed" by the ban; after it ends the threshold must fill up again
      banned = true;
    }
    await this.#store.save(records);
    return { record: structuredClone(r), activeStrikes: active, banned, bannedUntil: r.bannedUntil };
  }

  // The active strike score of this host / payTo within the window (the higher one), even if not banned. For the
  // "seller close to the blocklist" warning: 0 = clean, risk grows as it approaches the threshold.
  async activeStrikes(url: string, payTo?: string): Promise<number> {
    const records = await this.#load();
    const now = this.#now();
    let host: string | undefined;
    try {
      host = normalizeHost(new URL(url).hostname);
    } catch {
      host = undefined;
    }
    let addr: Address | undefined;
    try {
      addr = payTo ? getAddress(payTo) : undefined;
    } catch {
      addr = undefined;
    }
    let max = 0;
    for (const r of records) {
      if ((r.kind === "host" && r.value === host) || (r.kind === "payTo" && r.value === addr)) max = Math.max(max, this.#active(r, now));
    }
    return max;
  }

  // Is this URL's host or this payTo banned right now?
  async check(url: string, payTo?: string): Promise<BlockRecord | undefined> {
    const records = await this.#load();
    const now = this.#now();
    let host: string | undefined;
    try {
      host = normalizeHost(new URL(url).hostname);
    } catch {
      host = undefined;
    }
    let addr: Address | undefined;
    try {
      addr = payTo ? getAddress(payTo) : undefined;
    } catch {
      addr = undefined;
    }
    const hit = records.find(
      (r) => this.#isBanned(r, now) && ((r.kind === "host" && r.value === host) || (r.kind === "payTo" && r.value === addr)),
    );
    return hit ? structuredClone(hit) : undefined;
  }

  // Manual removal: ends the ban and resets the strikes (the history stays as evidence).
  async remove(value: string): Promise<boolean> {
    const records = await this.#load();
    const now = this.#now();
    let changed = false;
    for (const r of records) {
      const match = r.kind === "payTo" ? safeEq(r.value, value) : r.value === normalizeHost(value);
      if (match && (r.bannedUntil !== null || this.#active(r, now) > 0)) {
        r.bannedUntil = null;
        r.countFrom = now;
        changed = true;
      }
    }
    if (changed) await this.#store.save(records);
    return changed;
  }

  async entries(): Promise<(BlockRecord & { activeStrikes: number; banned: boolean })[]> {
    const now = this.#now();
    return (await this.#load()).map((r) => ({ ...structuredClone(r), activeStrikes: this.#active(r, now), banned: this.#isBanned(r, now) }));
  }
}

function safeEq(a: string, b: string) {
  try {
    return getAddress(a) === getAddress(b);
  } catch {
    return false;
  }
}

export function describeBan(bannedUntil: number | null, now = Math.floor(Date.now() / 1000)): string {
  if (bannedUntil === null) return "not banned";
  if (bannedUntil === PERMANENT) return "permanent";
  const h = Math.max(0, Math.round((bannedUntil - now) / 3600));
  return h >= 48 ? `${Math.round(h / 24)} more days` : `${h} more hours`;
}
