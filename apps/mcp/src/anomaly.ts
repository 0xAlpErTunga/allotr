// Unusual behavior monitor (always on). Two levels:
//   info/warning (warn)  shown to the orchestrator in the tool result and to the user in the panel; payments continue
//   pause (pause)        warning + that sub-agent is PAUSED: every payment needs approval until the user says "resume" in the panel
// Other sub-agents aren't affected. The money decision is still not in the LLM: the pause is enforced on the server.
//
// NO time-based pausing (decision 2026-11-22): the sub-agent's share is already a hard limit; spending fast creates no extra money
// risk, it would only punish a legitimate agent that works fast. The real risk is waste, and waste is understood by what was
// bought, not by time. Pausing is only for seller-caused or rule-breaking situations.
//
// Patterns (defaults are configurable):
//   budget     50% / 80% / 100% of the share spent (time-independent)   info        once per threshold
//   duplicate  same content bought again from different URLs           warning     ≥ 3 different URLs in 10 min
//   repeat     buying the same URL over and over                       warning     ≥ 5 in 10 min
//   burst      many paid requests in a short time                      warning     ≥ 30 in 60 s
//   share      consecutive payments trying to exceed the share         pause       ≥ 3 rejections in 10 min
//   unpaid     payments signed but not settled                         pause       ≥ 3 in 10 min (the seller may be collecting checks without delivering)
//   seller     a seller with strikes on the blocklist                  pause       ≥ 1 active strike

import { formatUnits } from "viem";
import { withoutInputs } from "@allotrxyz/shared";
import { MemoryAnomalyStore, type AnomalyStore } from "./store.ts";

export type AnomalyKind = "budget" | "duplicate" | "burst" | "repeat" | "share" | "unpaid" | "seller";
export type Severity = "warn" | "pause";
export type Alert = { agent: string; kind: AnomalyKind; severity: Severity; message: string; at: number };

type Rule = { count: number; windowSec: number };
export type AnomalyOptions = {
  now?: () => number;
  burst?: Rule;
  repeat?: Rule;
  duplicate?: Rule;
  milestones?: number[]; // share percentages, ascending
  store?: AnomalyStore; // paused agents, milestones and recent alerts persist (sliding windows don't)
  share?: Rule;
  unpaid?: Rule;
};

type Ev = { agent: string; kind: "attempt" | "paid" | "unpaid" | "share" | "content"; url?: string; hash?: string; at: number };

export class AnomalyMonitor {
  readonly #now: () => number;
  readonly #rules: { burst: Rule; repeat: Rule; duplicate: Rule; share: Rule; unpaid: Rule };
  readonly #milestones: number[];
  #crossed = new Map<string, number>(); // agent → highest share-percentage threshold crossed
  #events: Ev[] = [];
  #paused = new Map<string, Alert>();
  #alerts: Alert[] = [];
  #sellerSeen = new Map<string, number>(); // "agent|host" → strike count already alerted on
  readonly #store: AnomalyStore;

  constructor(o: AnomalyOptions = {}) {
    this.#store = o.store ?? new MemoryAnomalyStore();
    const snap = this.#store.load();
    if (snap) {
      this.#paused = new Map(snap.paused.map((a) => [a.agent, a]));
      this.#crossed = new Map(snap.crossed);
      this.#alerts = snap.alerts;
    }
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.#rules = {
      burst: o.burst ?? { count: 30, windowSec: 60 },
      repeat: o.repeat ?? { count: 5, windowSec: 600 },
      duplicate: o.duplicate ?? { count: 3, windowSec: 600 },
      share: o.share ?? { count: 3, windowSec: 600 },
      unpaid: o.unpaid ?? { count: 3, windowSec: 600 },
    };
    this.#milestones = o.milestones ?? [50, 80, 100];
  }

  #recent(agent: string, kind: Ev["kind"], windowSec: number, url?: string): Ev[] {
    const since = this.#now() - windowSec;
    return this.#events.filter((e) => e.agent === agent && e.kind === kind && e.at > since && (url === undefined || e.url === url));
  }

  #push(e: Omit<Ev, "at">) {
    const t = this.#now();
    this.#events.push({ ...e, at: t });
    // drop old events (older than the longest window)
    const keep = t - Math.max(...Object.values(this.#rules).map((r) => r.windowSec));
    if (this.#events.length > 2000) this.#events = this.#events.filter((x) => x.at > keep);
  }

  #raise(agent: string, kind: AnomalyKind, severity: Severity, message: string): Alert {
    const alert = { agent, kind, severity, message, at: this.#now() };
    this.#alerts.push(alert);
    if (this.#alerts.length > 200) this.#alerts = this.#alerts.slice(-200);
    if (severity === "pause" && !this.#paused.has(agent)) this.#paused.set(agent, alert);
    this.#save();
    return alert;
  }

  /** A payment attempt (before signing): burst check (warning only). */
  attempt(agent: string): Alert | null {
    this.#push({ agent, kind: "attempt" });
    const r = this.#rules.burst;
    const n = this.#recent(agent, "attempt", r.windowSec).length;
    return n === r.count ? this.#raise(agent, "burst", "warn", `${n} paid requests within ${r.windowSec} s`) : null;
  }

  /** A settled payment: buying the same URL again (warning). `sent`: what stands for the body of a POST, whose inputs aren't in the URL. */
  paid(agent: string, url: string, sent = ""): Alert | null {
    const what = `${url} ${sent}`;
    this.#push({ agent, kind: "paid", url: what });
    const r = this.#rules.repeat;
    const n = this.#recent(agent, "paid", r.windowSec, what).length;
    return n === r.count ? this.#raise(agent, "repeat", "warn", `the same URL was bought ${n} times within ${Math.round(r.windowSec / 60)} min: ${withoutInputs(url)}`) : null;
  }

  /** Content digest of the paid response: if the same content is bought again from different URLs, it's waste (warning). */
  content(agent: string, url: string, hash: string): Alert | null {
    const r = this.#rules.duplicate;
    const urlsWithSame = () => new Set(this.#recent(agent, "content", r.windowSec).filter((e) => e.hash === hash).map((e) => e.url));
    const before = urlsWithSame();
    this.#push({ agent, kind: "content", url, hash });
    // Warn once only when a new URL brings the count to the threshold (repeats of the same URL are the "repeat" rule's job).
    if (before.has(url) || before.size + 1 !== r.count) return null;
    return this.#raise(agent, "duplicate", "warn", `the same content was bought from ${r.count} different URLs within ${Math.round(r.windowSec / 60)} min (last: ${withoutInputs(url)})`);
  }

  /**
   * Share milestone: info if spent / share crossed a new threshold. Time-independent; the orchestrator decides "was this
   * expected?". If the share is enlarged and the ratio drops below the threshold, it's reported again when crossed again.
   */
  milestone(agent: string, spent: bigint, share: bigint, detail?: string): Alert | null {
    if (share <= 0n) return null;
    const pct = Number((spent * 100n) / share);
    const reached = this.#milestones.filter((m) => pct >= m).at(-1) ?? 0;
    const prev = this.#crossed.get(agent) ?? 0;
    if (reached !== prev) (this.#crossed.set(agent, reached), this.#save());
    if (reached <= prev) return null;
    return this.#raise(agent, "budget", "warn", `spent ${pct}% of its share (${formatUnits(spent, 6)} / ${formatUnits(share, 6)} USDC${detail ? `; ${detail}` : ""})`);
  }

  unpaid(agent: string, url: string): Alert | null {
    this.#push({ agent, kind: "unpaid", url });
    const r = this.#rules.unpaid;
    const n = this.#recent(agent, "unpaid", r.windowSec).length;
    return n === r.count ? this.#raise(agent, "unpaid", "pause", `${n} payments signed but not settled within ${Math.round(r.windowSec / 60)} min (last: ${withoutInputs(url)})`) : null;
  }

  shareRejected(agent: string): Alert | null {
    this.#push({ agent, kind: "share" });
    const r = this.#rules.share;
    const n = this.#recent(agent, "share", r.windowSec).length;
    return n === r.count ? this.#raise(agent, "share", "pause", `${n} payments trying to exceed the share were rejected within ${Math.round(r.windowSec / 60)} min`) : null;
  }

  /**
   * Once per agent + seller (host), not on every attempt: otherwise every retry adds an alert and, after the user resumes the
   * agent, the very next attempt pauses it again. Raised again only if the seller's strike count grows. (In memory: after a
   * restart it may be raised once more.)
   */
  seller(agent: string, url: string, strikes: number): Alert | null {
    if (strikes <= 0) return null;
    let host: string;
    try {
      host = new URL(url).hostname;
    } catch {
      host = url;
    }
    const k = `${agent}|${host}`;
    if ((this.#sellerSeen.get(k) ?? 0) >= strikes) return null;
    this.#sellerSeen.set(k, strikes);
    return this.#raise(agent, "seller", "pause", `the seller has ${strikes} active strikes on the blocklist: ${withoutInputs(url)}`);
  }

  /** A task ended: drops its agents' milestone and seller counters and their paused state (keys start with `prefix`, e.g.
   * "#3/"; a closed task's agent can't pay any more and task numbers aren't reused). Alerts stay: the panel still shows them. */
  forget(prefix: string): void {
    this.#drop((k) => k.startsWith(prefix));
  }

  /** Drops the state of every agent whose key starts with none of `prefixes` (the open tasks): leftovers of closed tasks. */
  forgetExcept(prefixes: string[]): void {
    this.#drop((k) => !prefixes.some((p) => k.startsWith(p)));
  }

  #drop(gone: (agent: string) => boolean): void {
    let changed = false;
    for (const k of [...this.#crossed.keys()]) if (gone(k)) (this.#crossed.delete(k), (changed = true));
    for (const k of [...this.#paused.keys()]) if (gone(k)) (this.#paused.delete(k), (changed = true));
    for (const k of [...this.#sellerSeen.keys()]) if (gone(k)) this.#sellerSeen.delete(k);
    if (changed) this.#save();
  }

  isPaused(agent: string): Alert | undefined {
    return this.#paused.get(agent);
  }

  resume(agent: string): boolean {
    const r = this.#paused.delete(agent);
    if (r) this.#save();
    return r;
  }

  #save() {
    this.#store.save({ paused: [...this.#paused.values()], crossed: [...this.#crossed], alerts: this.#alerts.slice(-50) });
  }

  paused(): Alert[] {
    return [...this.#paused.values()];
  }

  alerts(limit = 20): Alert[] {
    return this.#alerts.slice(-limit).reverse();
  }
}
