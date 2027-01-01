// Shared reputation.
//
// Source: the blocklist of every account on the hosted MCP (blocklist table). Every strike there is an ON-CHAIN PROVEN
// event: the MCP sent the request to the seller itself, no receipt came, the check was cashed on-chain (a proven late settlement gets no strike).
// Since the request is sent from the server, a user can't produce fake strikes about a rival seller; a strike requires actually
// paying that seller and the seller actually not giving a receipt.
//
// Decisions (project owner, 2026-11-29):
//   - Applies to everyone: servers and payTo addresses not registered in the directory can be flagged too.
//   - Threshold: strikes from at least 10 DIFFERENT accounts within 30 days (several strikes from the same account count as one).
//   - A flag DOESN'T clear by itself: the seller appeals (must have proven the domain in the directory) or an admin reviews it
//     on their own; the admin decides (admin section in the panel, wallet signature). When a flag is cleared, the strikes up to that point
//     are never counted again.
//   - payTo strikes count ONLY when the request went to a directory domain verified for that payTo (2026-12-08, after an
//     external audit): the 402 is written by whoever runs the server, so a server can name any payTo, e.g. a real seller's,
//     settle a tiny check to it and withhold the receipt. Host strikes can't be aimed elsewhere (the MCP itself connects to
//     the URL's host and never follows redirects). Sellers outside the directory are flagged by host only.
//   - Effect (tools.ts sellerRule): a flagged seller is treated like "suspended": in open mode the user's suspension setting (warn / approval /
//     block), in verified mode rejected.

import type { DatabaseSync } from "node:sqlite";
import { getAddress, isAddress } from "viem";
import { ApiError, normalizeHost } from "@allotrxyz/shared";
import { OPEN_HISTORY, type HistorySeal } from "./history-seal.ts";

export const REPORT_WINDOW_SECONDS = 30 * 24 * 3600;
// 10 since 2026-12-12 (was 5): a flag reaches everyone and doesn't clear by itself, so a handful of accounts hitting one
// seller's outage shouldn't be enough; each account is still protected by its own blocklist after two strikes.
export const REPORT_THRESHOLD = 10;

export type FlagKind = "host" | "payTo";
export type ReportFlag = {
  kind: FlagKind;
  value: string; // host (lowercase) or checksummed address
  status: "flagged" | "cleared";
  flaggedAt: number;
  accounts: number; // number of distinct accounts at flagging time (or at the last calculation); 0: an admin flagged it
  countFrom: number; // strikes before this time aren't counted (last clearing)
  clearedAt: number | null;
  clearedBy: string | null; // admin account that decided
  note: string | null; // the admin's note
  appealText: string | null;
  appealAt: number | null;
  appealAccount: string | null;
};
/** Public view. */
export type PublicFlag = { kind: FlagKind; value: string; since: number; admin?: true }; // admin: flagged by hand, not by proven strikes

export type Evidence = { account: string; at: number; reason: string; url?: string; amount?: string; nonce?: string };

export class ReputationError extends ApiError {}

export const normalizeTarget = (kind: FlagKind, value: string): string => {
  if (kind === "payTo") {
    if (!isAddress(value, { strict: false })) throw new ReputationError("address_invalid");
    return getAddress(value);
  }
  return normalizeHost(value.trim()); // "evil.com." is the same host as "evil.com"
};

export const REPUTATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS reputation_flags (
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  status TEXT NOT NULL,
  flagged_at INTEGER NOT NULL,
  accounts INTEGER NOT NULL,
  count_from INTEGER NOT NULL DEFAULT 0,
  cleared_at INTEGER,
  cleared_by TEXT,
  note TEXT,
  appeal_text TEXT,
  appeal_at INTEGER,
  appeal_account TEXT,
  PRIMARY KEY (kind, value)
);
`;

type FlagRow = {
  kind: string; value: string; status: string; flagged_at: number; accounts: number; count_from: number; cleared_at: number | null;
  cleared_by: string | null; note: string | null; appeal_text: string | null; appeal_at: number | null; appeal_account: string | null;
};
const toFlag = (r: FlagRow): ReportFlag => ({
  kind: r.kind as FlagKind, value: r.value, status: r.status as ReportFlag["status"], flaggedAt: r.flagged_at, accounts: r.accounts,
  countFrom: r.count_from, clearedAt: r.cleared_at, clearedBy: r.cleared_by, note: r.note, appealText: r.appeal_text, appealAt: r.appeal_at, appealAccount: r.appeal_account,
});

type StoredStrike = { at: number; reason: string; soft?: boolean; evidence?: { nonce: string; url: string; amount: string } };

export class Reputation {
  readonly #db: DatabaseSync;
  readonly #seal: HistorySeal;
  readonly #now: () => number;
  readonly #threshold: number;
  readonly #window: number;
  readonly #notify: (f: ReportFlag) => void;
  readonly #verifiedPair: (host: string, payTo: string) => boolean;
  readonly #answered: (f: ReportFlag, decision: "clear" | "keep", appellant: string) => void;

  constructor(o: {
    db: DatabaseSync; seal?: HistorySeal; now?: () => number; threshold?: number; windowSeconds?: number; notify?: (f: ReportFlag) => void;
    /** Is `host` a directory domain verified for `payTo`? Without it no payTo strike counts (safe default). */
    verifiedPair?: (host: string, payTo: string) => boolean;
    /** An admin decided about a flag that had an open appeal: whoever appealed is told. */
    answered?: (f: ReportFlag, decision: "clear" | "keep", appellant: string) => void;
  }) {
    this.#db = o.db;
    this.#seal = o.seal ?? OPEN_HISTORY;
    this.#db.exec(REPUTATION_SCHEMA);
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.#threshold = o.threshold ?? REPORT_THRESHOLD;
    this.#window = o.windowSeconds ?? REPORT_WINDOW_SECONDS;
    this.#notify = o.notify ?? (() => {});
    this.#verifiedPair = o.verifiedPair ?? (() => false);
    this.#answered = o.answered ?? (() => {});
  }

  get(kind: FlagKind, value: string): ReportFlag | undefined {
    const r = this.#db.prepare("SELECT * FROM reputation_flags WHERE kind = ? AND value = ?").get(kind, normalizeTarget(kind, value)) as FlagRow | undefined;
    return r && toFlag(r);
  }

  /** From all accounts' blocklists (kind, value) → accounts that gave strikes and evidence. Nothing before `since` counts. */
  // `only`: one target. Its name is encrypted differently for each account, so the names are opened one by one; what was done there only for it.
  #reports(only?: { kind: FlagKind; value: string }): Map<string, { kind: FlagKind; value: string; evidence: Evidence[] }> {
    const from = this.#now() - this.#window;
    const out = new Map<string, { kind: FlagKind; value: string; evidence: Evidence[] }>();
    type R = { account: string; kind: string; value: string; data: string };
    const rows = only
      ? this.#db.prepare("SELECT account, kind, value, data FROM blocklist WHERE kind = ? AND account != 'local'").all(only.kind) as R[]
      : this.#db.prepare("SELECT account, kind, value, data FROM blocklist WHERE account != 'local'").all() as R[];
    for (const r of rows) {
      r.value = this.#seal.open(r.account, "text", r.value);
      if (only && r.value.toLowerCase() !== only.value.toLowerCase()) continue;
      if (r.kind !== "host" && r.kind !== "payTo") continue;
      let strikes: StoredStrike[];
      try {
        strikes = (JSON.parse(this.#seal.open(r.account, "record", r.data)) as { strikes?: StoredStrike[] }).strikes ?? [];
      } catch {
        continue;
      }
      let value: string;
      try {
        value = normalizeTarget(r.kind, r.value);
      } catch {
        continue;
      }
      const key = `${r.kind}|${value}`;
      for (const s of strikes) {
        if (!(s.at >= from)) continue;
        // A soft strike (the request failed at the transport level: timeout, reset, response too large) isn't proof the seller
        // didn't deliver; our own network or the 1 MB / 20 s caps can cause it. It never feeds the shared reputation.
        if (s.soft || s.reason === "transport_error") continue;
        if (r.kind === "payTo" && !this.#pairVerified(s.evidence?.url, value)) continue;
        const e = out.get(key) ?? { kind: r.kind as FlagKind, value, evidence: [] };
        e.evidence.push({ account: r.account, at: s.at, reason: s.reason, ...(s.evidence ? { url: s.evidence.url, amount: s.evidence.amount, nonce: s.evidence.nonce } : {}) });
        out.set(key, e);
      }
    }
    return out;
  }

  #pairVerified(url: string | undefined, payTo: string): boolean {
    if (!url) return false;
    try {
      return this.#verifiedPair(normalizeHost(new URL(url).hostname), payTo);
    } catch {
      return false;
    }
  }

  /** Evidence affecting the flag (after the last clearing). */
  evidence(kind: FlagKind, value: string): Evidence[] {
    const v = normalizeTarget(kind, value);
    const cf = this.get(kind, v)?.countFrom ?? 0;
    return (this.#reports({ kind, value: v }).get(`${kind}|${v}`)?.evidence ?? []).filter((e) => e.at >= cf).sort((a, b) => b.at - a.at);
  }

  /**
   * Flags those over the threshold (returns new flags). Flagged ones don't clear by themselves; only the account count
   * is updated. Cleared ones are flagged again if strikes AFTER the clearing push them over the threshold again.
   */
  recompute(): ReportFlag[] {
    const now = this.#now();
    const fresh: ReportFlag[] = [];
    for (const { kind, value, evidence } of this.#reports().values()) {
      const cur = this.get(kind, value);
      const cf = cur?.countFrom ?? 0;
      const accounts = new Set(evidence.filter((e) => e.at >= cf).map((e) => e.account)).size;
      if (cur?.status === "flagged") {
        // One flagged by hand becomes a flag from proven strikes only once they alone would have flagged it
        if (accounts > cur.accounts && (cur.accounts > 0 || accounts >= this.#threshold)) this.#db.prepare("UPDATE reputation_flags SET accounts = ? WHERE kind = ? AND value = ?").run(accounts, kind, value);
        continue;
      }
      if (accounts < this.#threshold) continue;
      this.#db.prepare(
        `INSERT INTO reputation_flags (kind, value, status, flagged_at, accounts, count_from) VALUES (?, ?, 'flagged', ?, ?, ?)
         ON CONFLICT(kind, value) DO UPDATE SET status = 'flagged', flagged_at = excluded.flagged_at, accounts = excluded.accounts,
           cleared_at = NULL, cleared_by = NULL, note = NULL, appeal_text = NULL, appeal_at = NULL, appeal_account = NULL`,
      ).run(kind, value, now, accounts, cf);
      const f = this.get(kind, value)!;
      fresh.push(f);
      this.#notify(f);
    }
    return fresh;
  }

  /** Is this host or payTo flagged right now? (At payment time; cheap, only the flag table.) */
  check(host: string | undefined, payTo?: string): PublicFlag[] {
    const out: PublicFlag[] = [];
    const add = (kind: FlagKind, value: string) => {
      const f = this.get(kind, value);
      if (f?.status === "flagged") out.push({ kind, value: f.value, since: f.flaggedAt, ...(f.accounts === 0 ? { admin: true as const } : {}) });
    };
    if (host) add("host", host);
    if (payTo && isAddress(payTo, { strict: false })) add("payTo", payTo);
    return out;
  }

  /** Seller appeal. The caller (panel) must have verified that the domain/address belongs to this account. */
  appeal(account: string, kind: FlagKind, value: string, text: string): ReportFlag {
    const f = this.get(kind, value);
    if (!f || f.status !== "flagged") throw new ReputationError("flag_none", {}, 404);
    const t = text.trim();
    if (t.length < 10 || t.length > 2000) throw new ReputationError("appeal_length");
    this.#db.prepare("UPDATE reputation_flags SET appeal_text = ?, appeal_at = ?, appeal_account = ? WHERE kind = ? AND value = ?").run(t, this.#now(), account, f.kind, f.value);
    return this.get(kind, value)!;
  }

  /**
   * Admin decision. "clear": the flag is removed, strikes up to that point are never counted again. "keep": the flag stays, the note and
   * the appeal reply are recorded (the appeal closes). Can be given without an appeal too (the admin reviews on their own).
   */
  decide(admin: string, kind: FlagKind, value: string, decision: "clear" | "keep", note: string): ReportFlag {
    const f = this.get(kind, value);
    if (!f || f.status !== "flagged") throw new ReputationError("flag_none", {}, 404);
    const n = note.trim().slice(0, 1000) || null;
    const now = this.#now();
    if (decision === "clear")
      this.#db.prepare("UPDATE reputation_flags SET status = 'cleared', cleared_at = ?, cleared_by = ?, note = ?, count_from = ?, appeal_text = NULL, appeal_at = NULL, appeal_account = NULL WHERE kind = ? AND value = ?")
        .run(now, admin, n, now + 1, f.kind, f.value);
    else this.#db.prepare("UPDATE reputation_flags SET note = ?, cleared_by = ?, appeal_text = NULL, appeal_at = NULL, appeal_account = NULL WHERE kind = ? AND value = ?").run(n, admin, f.kind, f.value);
    const after = this.get(kind, value)!;
    if (f.appealAccount) this.#answered(after, decision, f.appealAccount);
    return after;
  }

  /**
   * An admin flags a host or payment address by hand, with a reason the seller can read (findings about the data, buyers' reports, a
   * look-alike domain). Works like any other flag: agents are warned, asked or stopped as their user chose, and the seller can appeal.
   */
  flag(admin: string, kind: FlagKind, value: string, note: string): ReportFlag {
    const v = normalizeTarget(kind, value), n = note.trim().slice(0, 1000);
    if (kind === "host" && !/^(?=.{4,253}$)[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(v)) throw new ReputationError("bad_request", { detail: "not a host name" });
    if (n.length < 10) throw new ReputationError("bad_request", { detail: "a reason of at least 10 characters is needed" });
    if (this.get(kind, v)?.status === "flagged") throw new ReputationError("bad_request", { detail: "already flagged" });
    this.#db.prepare(
      `INSERT INTO reputation_flags (kind, value, status, flagged_at, accounts, count_from, note, cleared_by) VALUES (?, ?, 'flagged', ?, 0, 0, ?, ?)
       ON CONFLICT(kind, value) DO UPDATE SET status = 'flagged', flagged_at = excluded.flagged_at, accounts = 0, note = excluded.note, cleared_by = excluded.cleared_by,
         cleared_at = NULL, appeal_text = NULL, appeal_at = NULL, appeal_account = NULL`,
    ).run(kind, v, this.#now(), n, admin);
    const f = this.get(kind, v)!;
    this.#notify(f);
    return f;
  }

  /** Admin list: appealed ones first, then the newest flags. */
  list(o: { status?: "flagged" | "cleared"; limit?: number } = {}): ReportFlag[] {
    const rows = this.#db
      .prepare(`SELECT * FROM reputation_flags WHERE status = ? ORDER BY (appeal_at IS NULL), appeal_at, flagged_at DESC LIMIT ?`)
      .all(o.status ?? "flagged", o.limit ?? 200) as FlagRow[];
    return rows.map(toFlag);
  }

  /** Those approaching the threshold (not flagged, at least 1 account): so the admin can review them proactively. */
  watchlist(limit = 50): { kind: FlagKind; value: string; accounts: number; last: number }[] {
    const out: { kind: FlagKind; value: string; accounts: number; last: number }[] = [];
    for (const { kind, value, evidence } of this.#reports().values()) {
      const cur = this.get(kind, value);
      if (cur?.status === "flagged") continue;
      const ev = evidence.filter((e) => e.at >= (cur?.countFrom ?? 0));
      if (!ev.length) continue;
      out.push({ kind, value, accounts: new Set(ev.map((e) => e.account)).size, last: Math.max(...ev.map((e) => e.at)) });
    }
    return out.sort((a, b) => b.accounts - a.accounts || b.last - a.last).slice(0, limit);
  }
}
