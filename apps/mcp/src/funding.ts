// Root budget from several grants: a grant index (from the chain) + top-ups and refunds across grants.
//
// In the hosted version several wallets can be linked to an account and each gives the account's orchestrator its own
// SpendController grant. The orchestrator's spending wallet is fed from the TOTAL of these grants:
//   - Order: the user's wallet order (account setting), a wallet's grants from oldest to newest.
//   - Toppable = the sum of each grant's on-chain remaining (`available`, 0 if revoked/expired).
//   - A top-up is split across the grants in order; if one is rejected (e.g. the grant was just revoked) it moves on
//     to the next. Each successful part is kept in the credit as its grant's lot (credit.ts, LotCredit).
//   - What a grant can give is also clipped to what its owner's wallet can actually pay (USDC balance and allowance).
//   - A relay call whose outcome isn't known (no answer, or a transaction not confirmed in time) is never treated as failed:
//     the expected transfer is kept as an open operation and settled from the chain (see "Open operations" below).
//   - Refunds go through the lots FIFO, sending each part to ITS OWN grant's owner; it stops at the first error (returns the partial
//     refund amount, the remaining lots wait for the next refund).
// To find grants, all on-chain grants are read once and indexed in the database (GrantIndexer); later
// rounds only read new grants. The "revoked" flag in the index is only a filtering convenience: the real decision is
// the `available` read from the chain every time.

import type { Address } from "viem";
import type { GrantIndexStore, IndexedGrant } from "./sqlite.ts";
import type { LotCredit } from "./credit.ts";
import { MemoryKv, type KvStore } from "./store.ts";

/**
 * Binds the database to a single SpendController address. The grant index, credit lots and refunds are kept by grant id
 * (`spend:<id>`); ids are contract-specific. In a database opened with another contract, old ids would get mixed up with the new
 * contract's grants (refund to the wrong owner, top-up from the wrong grant). So it won't open if the address changed.
 * On first open the address is saved.
 */
export function bindSpendController(kv: { get(ns: string, key: string): string | undefined; set(ns: string, key: string, value: string): void }, address: Address) {
  const stored = kv.get("meta", "spend-controller");
  if (!stored) return kv.set("meta", "spend-controller", address.toLowerCase());
  if (stored !== address.toLowerCase())
    throw new Error(
      `This database was used with another SpendController contract (${stored}, now ${address.toLowerCase()}). ` +
        "Grant ids are contract-specific so it won't open: refund the remaining buffer on the old contract and start with a new database.",
    );
}

/** Reading grants from the chain (with viem in main; fake in tests). */
export interface GrantReader {
  count(): Promise<bigint>;
  grants(ids: bigint[]): Promise<{ owner: Address; agent: Address; parent: bigint; expiry: number; revoked: boolean }[]>;
}

export class GrantIndexer {
  readonly #reader: GrantReader;
  readonly #store: GrantIndexStore;
  readonly #batch: number;
  #running: Promise<number> | undefined;

  constructor(o: { reader: GrantReader; store: GrantIndexStore; batch?: number }) {
    this.#reader = o.reader;
    this.#store = o.store;
    this.#batch = o.batch ?? 200;
  }

  /** Adds new grants to the index; returns how many were added. Concurrent calls share one read. */
  sync(): Promise<number> {
    this.#running ??= this.#sync().finally(() => (this.#running = undefined));
    return this.#running;
  }

  async #sync(): Promise<number> {
    const count = Number(await this.#reader.count());
    let cursor = this.#store.cursor();
    const start = cursor;
    while (cursor < count) {
      const ids = Array.from({ length: Math.min(this.#batch, count - cursor) }, (_, i) => BigInt(cursor + i + 1));
      const got = await this.#reader.grants(ids);
      const rows: IndexedGrant[] = got.map((g, i) => ({
        id: Number(ids[i]), owner: g.owner, agent: g.agent, parent: Number(g.parent), expiry: g.expiry, revoked: g.revoked,
      }));
      cursor += ids.length;
      this.#store.upsert(rows, cursor); // each batch in its own transaction: if interrupted it resumes where it left off
    }
    return cursor - start;
  }

  /**
   * Refreshes from the chain the revoked status of this agent's grants that still look live in the index. `sync` only adds NEW grants;
   * if a grant is revoked later (from the panel, the relay or a block explorer) the index only learns it here.
   * Returns the number changed. Throws on a read error; the caller may swallow it (the old state stays, a top-up is still rejected on-chain).
   */
  async refresh(agent: Address, now: number): Promise<number> {
    const live = this.#store.byAgent(agent).filter((g) => !g.revoked && g.expiry >= now);
    let changed = 0;
    for (let i = 0; i < live.length; i += this.#batch) {
      const part = live.slice(i, i + this.#batch);
      const got = await this.#reader.grants(part.map((g) => BigInt(g.id)));
      got.forEach((g, j) => {
        if (g.revoked) (this.#store.setRevoked(part[j]!.id, true), changed++);
      });
    }
    return changed;
  }

  /** Grants given to this address whose owner is in `owners`, not revoked and not expired, in `owners` order. */
  grantsFor(agent: Address, owners: Address[], now: number): FundingGrant[] {
    const rank = new Map(owners.map((o, i) => [o.toLowerCase(), i]));
    return this.#store
      .byAgent(agent)
      .filter((g) => rank.has(g.owner) && !g.revoked && g.expiry >= now)
      .sort((a, b) => rank.get(a.owner)! - rank.get(b.owner)! || a.id - b.id)
      .map((g) => ({ id: BigInt(g.id), owner: g.owner as Address }));
  }

  /**
   * Every grant `owner` gave this agent, usable ones first, then the newest. Revoked and expired grants count too: the relay
   * sends a refund from a grant's agent to its owner whatever the grant's state, so they still name where money may go back.
   */
  grantsOf(agent: Address, owner: Address, now: number): FundingGrant[] {
    const live = (g: IndexedGrant) => !g.revoked && g.expiry >= now;
    return this.#store
      .byAgent(agent)
      .filter((g) => g.owner === owner.toLowerCase())
      .sort((a, b) => Number(live(b)) - Number(live(a)) || b.id - a.id)
      .map((g) => ({ id: BigInt(g.id), owner: g.owner as Address }));
  }
}

export type FundingGrant = { id: bigint; owner: Address };

/**
 * A grant's daily limit: the periodic limit converted to a day (e.g. 1 per hour → 24 per day, 7 per week → 1 per day). Without a periodic
 * limit the total limit (all of it can be spent in one day), without either 0 (unknown).
 */
export function dailyLimitOf(g: { periodLimit: bigint; period: number; totalLimit: bigint }): bigint {
  if (g.periodLimit > 0n && g.period > 0) return (g.periodLimit * 86_400n) / BigInt(g.period);
  return g.totalLimit;
}

export type BufferCapRule = { ratioPct: number; min: bigint; max: bigint };

/**
 * Buffer cap = ratioPct% of the grants' total daily limit, within [min, max]. The buffer isn't a daily limit
 * (it refills during the day); it's the money waiting in the orchestrator wallet, at risk if the server is compromised. For large grants
 * fewer top-ups, for small ones a small risk.
 */
export function bufferCap(daily: bigint, r: BufferCapRule): bigint {
  const v = (daily * BigInt(Math.round(r.ratioPct * 100))) / 10_000n;
  return v < r.min ? r.min : v > r.max ? r.max : v;
}

/** Chain actions on a single grant (via the relay; with spend-controller helpers in main). */
export interface GrantOps {
  available(id: bigint): Promise<bigint>;
  // Also covers the remaining on-chain fee (amount + fee ≤ remaining): the largest amount toppable after the fee is deducted.
  // If omitted, the fee is ignored.
  net?(gross: bigint): Promise<bigint>;
  dailyLimit?(id: bigint): Promise<bigint>; // the grant's daily limit (for the buffer cap; 0 if revoked/expired)
  topUp(g: FundingGrant, amount: bigint): Promise<{ txHash: string; via?: string; fee?: bigint }>;
  // fee: the accumulated usage fee going to the fee recipient before the refund (if given, the relay sends it first)
  refund(g: FundingGrant, amount: bigint, fee?: { amount: bigint; recipient: Address }): Promise<{ txHash: string }>;
  // The accumulated usage fee to deduct on refund (omitted or 0 if the relay has no usage tariff)
  /** `surcharge`: the refund-minimum part of `fee` (not a usage fee: not reported to `feePaid`). */
  /** `min`: the refund minimum at usual gas prices. `maxSurcharge`: the most the user agreed to (default: the fee source's own cap, which throws above it). */
  refundFee?(maxSurcharge?: bigint): Promise<{ fee: bigint; recipient: Address | null; surcharge?: bigint; min?: bigint }>;
  // A usage fee paid at a refund was confirmed (the fee source counts it toward its cap across calls)
  feePaid?(fee: bigint): void;
  /**
   * What the owner's wallet can pay right now: min(USDC balance, allowance to the SpendController). A grant's on-chain remainder
   * says nothing about it, and several grants of one wallet share it. If omitted (or the read fails) nothing is clipped: the
   * relay's simulation still rejects a top-up the wallet can't pay.
   */
  ownerFunds?(owner: Address): Promise<bigint>;
  /**
   * The fee when it's one flat amount taken by the first top-up that goes through (the usage debt), instead of a share of every
   * amount. With it `net` isn't used: the debt is deducted once, not from every grant. null = the fee depends on the amount.
   */
  flatFee?(): Promise<bigint | null>;
  /**
   * Did this exact USDC transfer happen? true = yes (seen on-chain); false = no, and it no longer can (the signature expired);
   * null = can't tell yet. Without it a relay call with an unknown outcome counts as failed, as before.
   */
  confirm?(t: TransferCheck): Promise<boolean | null>;
}

export const grantKey = (id: bigint) => `spend:${id}`;

// ── Open operations ─────────────────────────────────────────────────────
//
// A top-up or refund is one or two USDC transfers the relay sends for us. If the relay doesn't answer, answers "sent but not
// confirmed", or the server stops mid-call, the transfer may still happen. Counting it as failed would leave money in the agent
// wallet that no lot covers (never refunded) or, for a refund, a lot for money that already left. So every expected transfer is
// written down BEFORE the relay is called and removed once its outcome is certain; one that stays is settled from the chain
// later (by the minute job and before the next top-up/refund). While one is open the account's wallet isn't topped up from that
// owner again and no further refund is sent.

/**
 * An expected USDC transfer. `since`/`until`: the time window (unix s) in which the signed authorization could be used.
 * `auth`: the signed message behind it, once the relay client reported it: its single-use nonce decides exactly (used = the
 * transfer happened; unused after `validUntil` = it never will). `via`: where the nonce lives (the SpendController's
 * `nonceUsed` for a top-up, USDC's `authorizationState` for a refund or fee transfer). Without `auth` (the server stopped before
 * the relay answered) only a transfer of that amount inside the window can tell; `exclude`: transactions that are known to be
 * something else (already counted for this account).
 */
export type TransferCheck = {
  txHash?: string; from: Address; to: Address; amount: bigint; since: number; until: number; exclude?: string[];
  auth?: { via: "spend" | "usdc"; signer: Address; nonce: string; validUntil: number };
};

/**
 * `topup`: owner → agent (a lot when confirmed; `fee` = the relay fee signed with it, once known); `refund`: agent → owner;
 * `fee`: agent → fee recipient (`usage` = its usage-fee part).
 */
// `extra`: part of a withdrawal of money no lot covers (withdrawExtra); confirming it never changes the credit.
export type OpenOp = TransferCheck & { id: string; kind: "topup" | "refund" | "fee"; grant: string; owner: string; usage?: bigint; fee?: bigint; extra?: true };

export type ResolvedOp = { kind: "topup" | "refund"; grant: string; amount: bigint; fee: bigint; txHash?: string; extra?: true };
/** Result of withdrawExtra: what is confirmed so far; `pending` = a transfer's outcome isn't known yet (it stays an open operation). */
export type ExtraWithdrawal = { amount: bigint; fee: bigint; txHash?: string; pending: boolean };

// What the relay client says about a call with an unknown outcome (RelayOutcomeUnknown.details in @allotrxyz/spend-controller).
type UnknownDetails =
  | { kind: "topup"; agent: Address; amount: bigint; fee: bigint; nonce: string; validUntil: bigint }
  | { kind: "refund"; agent: Address; amount: bigint; nonce: string; fee?: { amount: bigint; nonce: string }; validUntil: bigint; leg?: "fee" | "refund" };
type Unknown = { txHash?: string; details?: UnknownDetails };

/** `fee`: everything a refund pays right now; `surcharge`: the part that isn't the usage fee; `min`: what that part is at usual gas prices, at most. */
export type RefundQuote = { fee: bigint; surcharge: bigint; min: bigint };
const ANY_FEE = 1n << 128n;
/**
 * Does `agreed` still pay for a refund that now costs `fee` (of it `surcharge` not a usage fee)? The gas price moves while the user
 * reads the figure: the relay lets a rise of up to a quarter go (spend.ts), but the usage fee has to be paid whole.
 */
export const withinAgreed = (fee: bigint, surcharge: bigint, agreed: bigint) => fee * 4n <= agreed * 5n && agreed >= fee - surcharge;

const OPEN_NS = "open-ops";
// How long after the call starts a signature made in it can still be valid, when we never learn more (the server stopped
// mid-call): fee reads and one retry before signing, then the signature's own lifetime (top-up 120 s, refund 600 s).
const TOPUP_WINDOW_SECONDS = 600;
const REFUND_WINDOW_SECONDS = 1500;
// Once the relay answered (or timed out), the signature was made at most this long ago plus its lifetime.
const TOPUP_VALID_SECONDS = 180;
const REFUND_VALID_SECONDS = 660;

/**
 * A relay call that may or may not have moved money: only the relay client's own RelayOutcomeUnknown (it wraps a signed
 * request that timed out or wasn't answered clearly). Any other error, a timed-out fee read included, happened before anything
 * was signed and is a plain failure.
 */
function outcomeUnknown(e: unknown): Unknown | null {
  if ((e as { name?: unknown } | null)?.name !== "RelayOutcomeUnknown") return null;
  const { txHash: h, details: d } = e as { txHash?: unknown; details?: unknown };
  const nonce = (x: unknown) => typeof x === "string" && /^0x[0-9a-fA-F]{64}$/.test(x);
  const k = (d as { kind?: unknown } | undefined)?.kind;
  const ok = !!d && typeof d === "object" && (k === "topup" || k === "refund") && nonce((d as { nonce?: unknown }).nonce) && typeof (d as { validUntil?: unknown }).validUntil === "bigint";
  return { ...(nonce(h) ? { txHash: h as string } : {}), ...(ok ? { details: d as UnknownDetails } : {}) };
}

export class GrantFunding {
  readonly #grants: () => Promise<FundingGrant[]>;
  readonly #ops: GrantOps;
  readonly #credit: LotCredit;
  readonly #log: (line: string) => void;
  readonly #agent: Address | undefined;
  readonly #kv: KvStore;
  readonly #now: () => number;
  readonly #wait: (ms: number) => Promise<void>;
  readonly #confirmWaitMs: number;
  readonly #onResolved: (r: ResolvedOp) => void;
  readonly #knownTxs: (since: number) => string[];
  readonly #live = new Set<string>(); // open operations whose relay call is still running in this process
  readonly #reported = new Set<string>(); // open operations already logged as waiting (one line each, not one per minute)
  #seq = 0;
  #resolving: Promise<string[]> | undefined;

  /**
   * `agent` (the spending wallet's address) + `ops.confirm` turn on open-operation tracking; `kv` keeps the open operations
   * (the account's own store). `onResolved`: an operation left open was settled later (for the history). `knownTxs`: the
   * transactions already recorded for this account since a time (its history): never taken for an open operation's transfer.
   */
  constructor(o: {
    grants: () => Promise<FundingGrant[]>; ops: GrantOps; credit: LotCredit; log?: (line: string) => void;
    agent?: Address; kv?: KvStore; now?: () => number; wait?: (ms: number) => Promise<void>; confirmWaitMs?: number; onResolved?: (r: ResolvedOp) => void;
    knownTxs?: (since: number) => string[];
  }) {
    this.#knownTxs = o.knownTxs ?? (() => []);
    this.#grants = o.grants;
    this.#ops = o.ops;
    this.#credit = o.credit;
    this.#log = o.log ?? (() => {});
    this.#agent = o.agent;
    this.#kv = o.kv ?? new MemoryKv();
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.#wait = o.wait ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.#confirmWaitMs = o.confirmWaitMs ?? 20_000;
    this.#onResolved = o.onResolved ?? (() => {});
  }

  /**
   * The grants in order and the largest amount toppable from each. `gross`: what can leave the owner's wallet through this grant
   * (the grant's on-chain remainder, clipped to the owner's balance and allowance; grants of one wallet share those, so each takes
   * from what the earlier ones left). `available`: after the fee. `flat`: the one-time fee (see `flatFee`), deducted from the
   * first grant that can cover it; whichever grant ends up giving first pays it.
   */
  async #plan(): Promise<{ plan: { grant: FundingGrant; gross: bigint; available: bigint }[]; flat: bigint | null }> {
    const grants = await this.#grants();
    const owners = [...new Set(grants.map((g) => g.owner.toLowerCase()))];
    const read = this.#ops.ownerFunds;
    const [remaining, funds, flat] = await Promise.all([
      Promise.all(grants.map((g) => this.#ops.available(g.id).catch(() => 0n))),
      Promise.all(owners.map((o) => (read ? read(o as Address).catch(() => null) : null))), // null: not clipped
      this.#ops.flatFee ? this.#ops.flatFee().catch(() => null) : null,
    ]);
    const ownerLeft = new Map(owners.map((o, i) => [o, funds[i]!]));
    const gross = grants.map((g, i) => {
      const left = ownerLeft.get(g.owner.toLowerCase()) ?? null;
      const x = left !== null && left < remaining[i]! ? left : remaining[i]!;
      if (left !== null) ownerLeft.set(g.owner.toLowerCase(), left - x);
      return x;
    });
    const net = this.#ops.net;
    let debt = flat;
    const available = await Promise.all(
      gross.map(async (x) => {
        if (flat === null) return net ? net(x).catch(() => 0n) : x;
        if (debt === null || x <= debt) return debt === null ? x : 0n; // the debt is carried to the first grant that covers it
        const a = x - debt;
        debt = null;
        return a;
      }),
    );
    return { plan: grants.map((grant, i) => ({ grant, gross: gross[i]!, available: available[i]! })), flat };
  }

  /** The grants in order and the largest amount toppable from each (after the fee is deducted). */
  async plan(): Promise<{ grant: FundingGrant; available: bigint }[]> {
    return (await this.#plan()).plan.map(({ grant, available }) => ({ grant, available }));
  }

  // ── Open operations (see the note above OpenOp) ──────────────────────────

  get #tracking(): boolean {
    return !!this.#agent && !!this.#ops.confirm;
  }

  /** Operations whose outcome isn't known yet. */
  openOps(): OpenOp[] {
    return this.#kv.keys(OPEN_NS).flatMap((k) => {
      const raw = this.#kv.get(OPEN_NS, k);
      if (!raw) return [];
      const j = JSON.parse(raw) as Omit<OpenOp, "amount" | "usage" | "fee"> & { amount: string; usage?: string; fee?: string };
      return [{ ...j, amount: BigInt(j.amount), ...(j.usage !== undefined ? { usage: BigInt(j.usage) } : {}), ...(j.fee !== undefined ? { fee: BigInt(j.fee) } : {}) } as OpenOp];
    });
  }

  #save(op: OpenOp) {
    this.#kv.set(OPEN_NS, op.id, JSON.stringify(op, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
  }

  // Written BEFORE the relay is called, so a server that stops mid-call doesn't forget a transfer that may still happen.
  #open(o: Omit<OpenOp, "id" | "since" | "until">, windowSeconds: number): OpenOp | undefined {
    if (!this.#tracking) return undefined;
    const since = this.#now();
    const op: OpenOp = { ...o, id: `${since}-${Date.now().toString(36)}-${++this.#seq}`, since, until: since + windowSeconds };
    this.#save(op);
    this.#live.add(op.id);
    return op;
  }

  #close(op: OpenOp | undefined) {
    if (!op) return;
    this.#kv.delete(OPEN_NS, op.id);
    this.#live.delete(op.id);
    this.#reported.delete(op.id);
  }

  // Asks the chain about operations, again every 2 s for up to `waitMs` while any is undecided. A read error = undecided.
  async #outcomes(ops: OpenOp[], waitMs: number): Promise<(boolean | null)[]> {
    const out: (boolean | null)[] = ops.map(() => null);
    for (let waited = 0; ; waited += 2000) {
      for (let i = 0; i < ops.length; i++) {
        if (out[i] !== null) continue;
        const op = ops[i]!;
        // Only a search by amount needs to know what else moved: transfers this account already counted aren't this one
        const exclude = op.auth ? op.exclude : [...(op.exclude ?? []), ...this.#knownTxs(op.since)];
        out[i] = await this.#ops.confirm!({ ...op, ...(exclude ? { exclude } : {}) }).catch(() => null);
      }
      if (!out.includes(null) || waited >= waitMs) return out;
      await this.#wait(2000);
    }
  }

  // The relay's answer left these transfers undecided: note what we learned, look on-chain for a bounded time, and leave the
  // undecided ones open for the minute job. A `true` is applied by the caller (as part of its normal success path), which
  // then removes the operation; one that didn't happen is removed here.
  async #settleUnknown(ops: OpenOp[], u: Unknown, validSeconds: number, what: string): Promise<(boolean | null)[]> {
    const d = u.details;
    for (const op of ops) {
      // What was signed for this transfer, if the relay client told us and it is this very transfer (same amount)
      const signed =
        d?.kind === "topup" && op.kind === "topup" && d.amount === op.amount ? { via: "spend" as const, nonce: d.nonce }
        : d?.kind === "refund" && op.kind === "refund" && d.amount === op.amount ? { via: "usdc" as const, nonce: d.nonce }
        : d?.kind === "refund" && op.kind === "fee" && d.fee?.amount === op.amount ? { via: "usdc" as const, nonce: d.fee.nonce }
        : undefined;
      if (signed) op.auth = { ...signed, signer: d!.agent, validUntil: Number(d!.validUntil) };
      if (d?.kind === "topup" && signed) op.fee = d.fee;
      // A refund is two transfers; when the relay names the one it couldn't confirm, the hash belongs to that one only
      const leg = d?.kind === "refund" ? d.leg : undefined;
      if (u.txHash && (!leg || leg === op.kind)) op.txHash = u.txHash;
      op.until = signed ? Number(d!.validUntil) : this.#now() + validSeconds;
      this.#save(op);
    }
    this.#log(`!!! ${what}: the relay didn't confirm the outcome${u.txHash ? ` (tx ${u.txHash})` : ""}; checking on-chain`);
    const out = await this.#outcomes(ops, this.#confirmWaitMs);
    ops.forEach((op, i) => {
      if (out[i] === null) (this.#live.delete(op.id), this.#reported.add(op.id));
      else if (out[i] === false) this.#close(op);
    });
    if (out.includes(null)) this.#log(`!!! ${what}: still not known; kept as an open operation and checked again every minute (no further top-up from this wallet / refund until then)`);
    return out;
  }

  /**
   * Settles operations left open (by an earlier call or an earlier process) from the chain: a confirmed top-up becomes its
   * grant's lot, a confirmed refund or fee comes off the credit, one that can no longer happen is dropped. Returns log lines.
   * Concurrent calls share one round.
   */
  resolveOpen(): Promise<string[]> {
    this.#resolving ??= this.#resolveOpen().finally(() => (this.#resolving = undefined));
    return this.#resolving;
  }

  async #resolveOpen(): Promise<string[]> {
    const lines: string[] = [];
    if (!this.#tracking) return lines;
    const open = this.openOps();
    this.#credit.keepApplied(open.map((op) => op.id));
    for (const op of open) {
      if (this.#live.has(op.id)) continue; // its own call is still running and will decide
      const what = `${op.kind} of ${op.amount} (${op.grant}${op.txHash ? `, tx ${op.txHash}` : ""})`;
      const [r] = await this.#outcomes([op], 0);
      if (this.#live.has(op.id) || this.#kv.get(OPEN_NS, op.id) === undefined) continue;
      if (r === null) {
        if (!this.#reported.has(op.id)) (this.#reported.add(op.id), lines.push(`!!! open ${what}: outcome not known yet; checked again every minute`));
        continue;
      }
      if (!r) {
        this.#close(op);
        lines.push(`open ${what}: didn't happen (the signature expired unused); dropped`);
        continue;
      }
      // Counted under the operation's id (one write with the lots), then the operation is removed: if the server stops in
      // between, the next round finds it already counted and adds or deducts nothing. The history row and the fee count come
      // after the removal, so an operation found already counted never got them: they're written now.
      // Money no lot covered never was in the credit: its transfers change nothing there.
      const first = !!op.extra || !this.#credit.applied(op.id);
      if (op.kind === "topup") this.#credit.addLot(op.grant, op.owner, op.amount, op.id);
      else if (!op.extra) this.#credit.sub(op.amount, op.id);
      this.#close(op);
      const paid = op.kind === "fee" ? (op.usage ?? 0n) : op.kind === "topup" ? (op.fee ?? 0n) : 0n;
      if (paid > 0n) this.#ops.feePaid?.(paid);
      this.#onResolved({
        kind: op.kind === "topup" ? "topup" : "refund", grant: op.grant, amount: op.kind === "fee" ? 0n : op.amount, fee: op.kind === "fee" ? op.amount : (op.fee ?? 0n),
        ...(op.txHash ? { txHash: op.txHash } : {}), ...(op.extra ? { extra: true as const } : {}),
      });
      lines.push(first ? `!!! open ${what}: confirmed on-chain, now counted` : `open ${what}: confirmed on-chain; the credit already had it (counted before a restart)`);
    }
    return lines;
  }

  async available(): Promise<bigint> {
    return (await this.plan()).reduce((s, p) => s + p.available, 0n);
  }

  /** Total daily limit of usable grants (an unreadable grant counts as 0). */
  async dailyLimit(): Promise<bigint> {
    const read = this.#ops.dailyLimit;
    if (!read) return 0n;
    const grants = await this.#grants();
    const limits = await Promise.all(grants.map((g) => read(g.id).catch(() => 0n)));
    return limits.reduce((s, x) => s + x, 0n);
  }

  /**
   * Tries to top up `amount`; returns what was actually transferred. Error if nothing could be transferred from any grant.
   * A grant whose top-up was rejected is skipped; one whose outcome isn't known stops the round (the money may still arrive:
   * taking it from the next grant too would fill the wallet twice).
   */
  async topUp(amount: bigint): Promise<{ txHash: string; via: string; amount: bigint; fee: bigint }> {
    for (const line of await this.resolveOpen()) this.#log(line);
    const waiting = new Set(this.openOps().filter((op) => op.kind === "topup").map((op) => op.owner.toLowerCase()));
    let left = amount;
    let fee = 0n;
    const txs: string[] = [];
    const errors: string[] = [];
    let unknown = false;
    const { plan, flat } = await this.#plan();
    let flatLeft = flat; // the one-time fee, until a top-up went through (that one paid it)
    for (const { grant, gross } of plan) {
      if (left <= 0n) break;
      // With a flat fee the grant that gives first pays it, whichever that turns out to be
      const available = flat === null ? plan.find((p) => p.grant === grant)!.available : flatLeft !== null ? (gross > flatLeft ? gross - flatLeft : 0n) : gross;
      if (available <= 0n) continue;
      if (waiting.has(grant.owner.toLowerCase())) {
        errors.push(`#${grant.id}: an earlier top-up from this wallet isn't confirmed yet (checked on-chain every minute)`);
        continue;
      }
      const part = available < left ? available : left;
      const op = this.#open({ kind: "topup", grant: grantKey(grant.id), owner: grant.owner.toLowerCase(), from: grant.owner, to: this.#agent!, amount: part, exclude: [...txs] }, TOPUP_WINDOW_SECONDS);
      let sent: Awaited<ReturnType<GrantOps["topUp"]>>;
      try {
        sent = await this.#ops.topUp(grant, part);
      } catch (e) {
        const u = op ? outcomeUnknown(e) : null;
        if (!u) {
          this.#close(op);
          errors.push(`#${grant.id}: ${(e as Error).message}`);
          this.#log(`grant #${grant.id} top-up error, moving to the next: ${(e as Error).message}`);
          continue;
        }
        const [r] = await this.#settleUnknown([op!], u, TOPUP_VALID_SECONDS, `grant #${grant.id} top-up of ${part}`);
        if (r) {
          this.#credit.addLot(grantKey(grant.id), grant.owner, part, op!.id);
          this.#close(op);
          // The fee signed with it was paid too (known when the relay client reported what it signed)
          if (op!.fee && op!.fee > 0n) (this.#ops.feePaid?.(op!.fee), (fee += op!.fee));
          txs.push(u.txHash ?? "unknown");
          left -= part;
          flatLeft = null;
        } else if (r === false) {
          errors.push(`#${grant.id}: ${(e as Error).message}`);
        } else {
          errors.push(`#${grant.id}: the top-up was sent but isn't confirmed yet; it's checked on-chain every minute, try again shortly`);
          unknown = true;
          break;
        }
        continue;
      }
      // Money arrived: write the lot right away (the fee isn't part of the lot). Under the operation's id, so if the server
      // stops before the operation is removed, settling it later doesn't add the lot again.
      this.#credit.addLot(grantKey(grant.id), grant.owner, part, op?.id);
      this.#close(op);
      fee += sent.fee ?? 0n;
      txs.push(sent.txHash);
      left -= part;
      flatLeft = null;
    }
    const got = amount - left;
    if (got === 0n) throw new Error(errors.length ? `couldn't top up from any grant (${errors.join("; ")})` : "no grant to top up from");
    if (unknown) this.#log(`partial top-up: ${got} transferred, stopped (${errors[errors.length - 1]})`);
    return { txHash: txs[txs.length - 1]!, via: txs.length > 1 ? `${txs.length} grants` : "1 grant", amount: got, fee };
  }

  /**
   * Out of the wallet up to `amount`: lots FIFO, each part to its own grant's owner. If there's an accumulated usage fee
   * (bps% of spent, not yet paid) the WHOLE debt (capped by `amount`, which never exceeds the wallet balance) is paid on the
   * FIRST refund call, independent of lot size: the relay asks that the debt be covered before anything is refunded, so splitting it
   * across small lots would 402 forever. In FIFO terms the fee consumes the oldest lots first; the refund parts follow.
   * On a 402 from the first call (the debt grew meanwhile; the body carries `owed`) the plan is rebuilt once with the new debt.
   * `agreedFee`: the figure the user saw and agreed to; the fee is never above it. If the relay needs more, nothing is sent.
   * The returned `amount` is what was refunded to owners, `fee` what went to the fee recipient (only from confirmed calls). DOESN'T
   * change the credit: the caller deducts the sum of both with `credit.sub` (same FIFO order, same lots). Stops at the first error.
   */
  async refund(amount: bigint, agreedFee?: bigint): Promise<{ txHash: string; amount: bigint; fee: bigint }> {
    const readFee = async () => {
      const q = await this.#ops.refundFee!(agreedFee === undefined ? undefined : ANY_FEE);
      const surcharge = q.surcharge ?? 0n;
      if (agreedFee === undefined || q.fee <= agreedFee) return { ...q, surcharge };
      if (!withinAgreed(q.fee, surcharge, agreedFee)) throw new Error("the refund's fee went up meanwhile; ask for the refund again to see the new one");
      return { ...q, fee: agreedFee, surcharge: agreedFee - (q.fee - surcharge) };
    };
    for (const line of await this.resolveOpen()) this.#log(line);
    // The lots still hold the money of a refund whose outcome isn't known: sending another one could pay the same lot twice.
    if (this.openOps().some((op) => op.kind !== "topup")) throw new Error("an earlier refund isn't confirmed yet (checked on-chain every minute); try again shortly");
    let owed = 0n;
    let surcharge = 0n;
    let feeTo: Address | null = null;
    if (this.#ops.refundFee) {
      const q = await readFee();
      feeTo = q.recipient;
      owed = feeTo ? q.fee : 0n;
      surcharge = feeTo ? q.surcharge : 0n;
    }
    const lots = mergeByGrant(this.#credit.lots());
    // Calls in order: the fee (≤ amount) eats the head of the FIFO, the rest is refunded lot by lot. The first call carries the fee.
    const plan = (debt: bigint) => {
      const fee = debt < amount ? debt : amount;
      let feeLeft = fee;
      let left = amount - fee;
      const calls: { lot: (typeof lots)[number]; value: bigint }[] = [];
      let lastConsumed: (typeof lots)[number] | undefined;
      let budget = amount;
      for (const lot of lots) {
        if (budget <= 0n) break;
        const take = lot.amount < budget ? lot.amount : budget;
        budget -= take;
        const toFee = feeLeft < take ? feeLeft : take;
        feeLeft -= toFee;
        const value = take - toFee < left ? take - toFee : left;
        left -= value;
        if (value > 0n) calls.push({ lot, value });
        else lastConsumed = lot;
      }
      if (calls.length === 0 && fee > 0n && lastConsumed) calls.push({ lot: lastConsumed, value: 0n }); // fee only
      return { fee: fee - feeLeft, calls };
    };
    let { fee, calls } = plan(owed);
    let feePaid = 0n;
    let refunded = 0n;
    const txs: string[] = [];
    let failure: string | undefined;
    let retried = false;
    for (let i = 0; i < calls.length; i++) {
      const { lot, value } = calls[i]!;
      const callFee = i === 0 ? fee : 0n;
      // The refund-minimum surcharge rides on the fee but isn't a usage fee (the client's usage cap must not count it).
      const usagePaid = callFee > surcharge ? callFee - surcharge : 0n;
      const opOf = (kind: "refund" | "fee", to: Address, x: bigint) =>
        x > 0n ? this.#open({ kind, grant: lot.grant, owner: lot.owner, from: this.#agent!, to, amount: x, exclude: [...txs], ...(kind === "fee" ? { usage: usagePaid } : {}) }, REFUND_WINDOW_SECONDS) : undefined;
      const feeOp = opOf("fee", feeTo!, callFee);
      const refundOp = opOf("refund", lot.owner as Address, value);
      try {
        const g = { id: BigInt(lot.grant.slice("spend:".length)), owner: lot.owner as Address };
        const r = await this.#ops.refund(g, value, callFee > 0n ? { amount: callFee, recipient: feeTo! } : undefined);
        this.#close(feeOp);
        this.#close(refundOp);
        txs.push(r.txHash);
        refunded += value;
        feePaid += callFee;
        if (usagePaid > 0n) this.#ops.feePaid?.(usagePaid);
      } catch (e) {
        const open = [feeOp, refundOp].filter((x): x is OpenOp => !!x);
        const u = open.length ? outcomeUnknown(e) : null;
        if (u) {
          // The relay sends the fee first, then the refund; either, both or neither may have gone through.
          const out = await this.#settleUnknown(open, u, REFUND_VALID_SECONDS, `refund of ${value}${callFee > 0n ? ` + fee ${callFee}` : ""} (${lot.grant})`);
          const went = (op: OpenOp | undefined) => !!op && out[open.indexOf(op)] === true;
          for (const op of open) if (went(op)) this.#close(op);
          if (went(feeOp)) {
            feePaid += callFee;
            if (usagePaid > 0n) this.#ops.feePaid?.(usagePaid);
          }
          if (went(refundOp)) refunded += value;
          if (went(feeOp) || went(refundOp)) txs.push(u.txHash ?? "unknown");
          if (out.every((x) => x === true)) continue;
          failure = `${lot.grant}: ${out.includes(null) ? "the refund was sent but isn't confirmed yet (checked on-chain every minute)" : (e as Error).message}`;
          break;
        }
        this.#close(feeOp);
        this.#close(refundOp);
        const newOwed = (e as { owed?: unknown }).owed;
        if (i === 0 && !retried && typeof newOwed === "bigint" && feeTo) {
          // The relay asks for a larger fee than we read (a payment settled meanwhile): rebuild once with its figure, but never
          // above what the fee source accepts under the client's cap (a fresh read of the debt).
          retried = true;
          let debt = newOwed;
          if (this.#ops.refundFee) {
            const fresh = await readFee().catch(() => null);
            if (!fresh) {
              failure = `${lot.grant}: ${(e as Error).message}`;
              break;
            }
            if (fresh.fee < debt) debt = fresh.fee;
            surcharge = fresh.surcharge;
          }
          ({ fee, calls } = plan(debt));
          i = -1;
          continue;
        }
        failure = `${lot.grant}: ${(e as Error).message}`;
        break;
      }
    }
    if (refunded + feePaid === 0n) throw new Error(failure ? `refund failed (${failure})` : "no lot to refund");
    if (failure) this.#log(`partial refund: ${refunded} sent, stopped (${failure})`);
    return { txHash: txs[txs.length - 1]!, amount: refunded, fee: feePaid };
  }

  /** What a refund right now would pay in fees, whatever that is (nothing is signed). null: this relay takes no fee on refunds. */
  async refundQuote(): Promise<RefundQuote | null> {
    const q = await this.#ops.refundFee?.(ANY_FEE);
    return q?.recipient ? { fee: q.fee, surcharge: q.surcharge ?? 0n, min: q.min ?? 0n } : null;
  }

  /**
   * Sends `amount` of the agent wallet's money that NO lot covers (it arrived from outside the grants) to `grant`'s owner, through
   * the relay's refund for that grant. The relay's fee (usage debt + refund minimum) comes out of it first; when the fee is at
   * least the amount, everything goes to the fee and nothing is refunded. The credit is never changed: not here, and not when
   * a transfer left undecided is settled later (its operations carry `extra`). Nothing is sent while any operation is open:
   * the wallet's balance, which the caller's amount came from, isn't trustworthy then.
   */
  async withdrawExtra(grant: FundingGrant, amount: bigint): Promise<ExtraWithdrawal> {
    for (const line of await this.resolveOpen()) this.#log(line);
    if (this.openOps().length) return { amount: 0n, fee: 0n, pending: true };
    const quote = async () => {
      const q = this.#ops.refundFee ? await this.#ops.refundFee() : null;
      return q?.recipient ? { owed: q.fee, surcharge: q.surcharge ?? 0n, to: q.recipient } : { owed: 0n, surcharge: 0n, to: null };
    };
    let q = await quote();
    const key = grantKey(grant.id);
    for (let retried = false; ; ) {
      const fee = q.owed < amount ? q.owed : amount;
      const value = amount - fee;
      // The refund-minimum surcharge rides on the fee but isn't a usage fee (the client's usage cap must not count it).
      const usagePaid = fee > q.surcharge ? fee - q.surcharge : 0n;
      const opOf = (kind: "refund" | "fee", to: Address, x: bigint) =>
        x > 0n ? this.#open({ kind, grant: key, owner: grant.owner.toLowerCase(), from: this.#agent!, to, amount: x, extra: true, ...(kind === "fee" ? { usage: usagePaid } : {}) }, REFUND_WINDOW_SECONDS) : undefined;
      const feeOp = opOf("fee", q.to!, fee);
      const refundOp = opOf("refund", grant.owner, value);
      try {
        const r = await this.#ops.refund(grant, value, fee > 0n ? { amount: fee, recipient: q.to! } : undefined);
        this.#close(feeOp);
        this.#close(refundOp);
        if (usagePaid > 0n) this.#ops.feePaid?.(usagePaid);
        return { amount: value, fee, txHash: r.txHash, pending: false };
      } catch (e) {
        const open = [feeOp, refundOp].filter((x): x is OpenOp => !!x);
        const u = open.length ? outcomeUnknown(e) : null;
        if (u) {
          // The relay sends the fee first, then the refund; either, both or neither may have gone through.
          const out = await this.#settleUnknown(open, u, REFUND_VALID_SECONDS, `withdrawal of ${value}${fee > 0n ? ` + fee ${fee}` : ""} not covered by any lot (${key})`);
          const went = (op: OpenOp | undefined) => !!op && out[open.indexOf(op)] === true;
          for (const op of open) if (went(op)) this.#close(op);
          if (went(feeOp) && usagePaid > 0n) this.#ops.feePaid?.(usagePaid);
          if (out.every((x) => x === false)) throw e;
          return { amount: went(refundOp) ? value : 0n, fee: went(feeOp) ? fee : 0n, ...(u.txHash ? { txHash: u.txHash } : {}), pending: out.includes(null) };
        }
        this.#close(feeOp);
        this.#close(refundOp);
        // The relay asks for a larger fee than we read (a payment settled meanwhile): once more with a fresh, cap-checked read,
        // never above it.
        const newOwed = (e as { owed?: unknown }).owed;
        if (retried || typeof newOwed !== "bigint" || !q.to) throw e;
        retried = true;
        const fresh = await quote();
        q = { ...fresh, owed: fresh.owed < newOwed ? fresh.owed : newOwed };
      }
    }
  }

  /** Owners of grants with credit (informational). */
  owners(): Address[] {
    return [...new Set(this.#credit.lots().map((l) => l.owner))] as Address[];
  }
}

// Merges consecutive lots of the same grant (FIFO order kept; doesn't merge if another grant is in between).
function mergeByGrant(lots: { grant: string; owner: string; amount: bigint }[]) {
  const out: typeof lots = [];
  for (const l of lots) {
    const last = out[out.length - 1];
    if (last && last.grant === l.grant) last.amount += l.amount;
    else out.push({ ...l });
  }
  return out;
}
