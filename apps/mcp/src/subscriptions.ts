// Pro subscription: a monthly price pulled from the user's own wallet with a SpendController grant, no card.
//
// The user gives the subscription collector (a key only this service holds, MCP_SUBSCRIPTION_COLLECTOR_PRIVATE_KEY) a grant
// whose periodic limit covers the price; the collector `topUp`s itself once per billing period. The grant is the user's
// off switch: revoking it stops every future charge, on-chain, whatever this service does.
//
// Lifecycle (decisions 2026-12-04):
//   subscribe  → first charge right away; confirmed → active for `period` (30 days)
//   renewal    → at period end; failed → grace (3 days, retried daily, email) → expired (free plan); paid late → a new
//                period starts at the payment (the gap isn't billed)
//   cancel     → Pro until the period ends, no renewal (subscribing again with time left resumes without a charge)
//
// Money safety, as in the facilitator's fee collection: a charge row is written BEFORE the transaction is sent; while an
// account has a charge awaiting confirmation no other one starts; a charge whose outcome can't be established (no hash after
// 2 min, no receipt after 1 h) becomes `unknown` and blocks automatic charges for that account until reviewed: better to
// miss a payment than to take it twice. The receipt must show exactly `price` moving from the grant owner to the collector.
//
// Plans aren't enforced on testnet (MCP_PLANS_ENFORCED): the flow can be tried with test USDC while Pro features stay open.

import type { DatabaseSync } from "node:sqlite";
import { formatUnits, getAddress, type Address, type Hex } from "viem";
import { API_ERRORS, ApiError, failedBeforeBroadcast, formatApiError, type ApiErrorCode, type ApiErrorParams } from "@allotrxyz/shared";

export type SubStatus = "pending" | "active" | "grace" | "canceled" | "expired";
export type ChargeStatus = "pending" | "sent" | "success" | "failed" | "unknown";
export type ChargeKind = "first" | "renewal";

export interface Subscription {
  account: string;
  grantId: bigint;
  owner: Address;
  status: SubStatus;
  periodStart: number;
  periodEnd: number;
  graceUntil: number | null;
  nextAttempt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface Charge {
  id: number;
  account: string;
  grantId: bigint;
  owner: Address;
  amount: bigint;
  kind: ChargeKind;
  status: ChargeStatus;
  tx: Hex | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface SubscriptionStore {
  get(account: string): Subscription | undefined;
  byGrant(grantId: bigint): Subscription | undefined;
  put(s: Subscription): void;
  /** Subscriptions the job may need to act on (everything except expired). */
  live(): Subscription[];
  addCharge(c: Omit<Charge, "id">): number;
  updateCharge(id: number, patch: Partial<Pick<Charge, "status" | "tx" | "error" | "updatedAt">>): void;
  charges(account: string, limit: number): Charge[];
  /** Charges whose outcome isn't final yet (pending/sent), oldest first. */
  open(): Charge[];
  /** Does the account have a charge awaiting confirmation or with an unknown outcome? */
  blocked(account: string): Charge | undefined;
}

/** The chain operations the service needs (viem adapter in main.ts; a fake in tests). */
export interface SubscriptionChain {
  collector: Address;
  usdc: Address;
  grant(id: bigint): Promise<
    { owner: Address; agent: Address; token: Address; revoked: boolean; expiry: number; periodLimit: bigint; period: number; canDelegate: boolean } | null
  >;
  available(id: bigint): Promise<bigint>;
  balance(owner: Address): Promise<bigint>;
  topUp(id: bigint, amount: bigint): Promise<Hex>;
  /** true: exactly `amount` moved from `from` to the collector; false: reverted or wrong transfer; null: no receipt yet. */
  confirm(tx: Hex, from: Address, amount: bigint): Promise<boolean | null>;
}

export type SubscriptionEvent = "subscribed" | "renewed" | "payment_failed" | "expired";

export class SubscriptionError extends ApiError {}

/** Why a charge failed, as an API error code so the panel can show it in the user's language. */
export type Failure = { code: ApiErrorCode; params: ApiErrorParams };
/** A failure as people see it: the English text plus the code and params (absent for rows written as plain text). */
export type FailureView = { error: string; code?: ApiErrorCode; params?: ApiErrorParams };

const encodeFailure = (f: Failure) => JSON.stringify(f);
/** Stored reasons are `{code, params}` JSON; rows from before the codes hold plain English text. */
export function decodeFailure(raw: string | null): FailureView | null {
  if (raw === null) return null;
  try {
    const f = JSON.parse(raw) as Partial<Failure>;
    if (typeof f?.code === "string" && f.code in API_ERRORS) {
      const params = f.params && typeof f.params === "object" ? f.params : {};
      return { error: formatApiError(API_ERRORS[f.code], params), code: f.code, params };
    }
  } catch {
    /* plain text */
  }
  return { error: raw };
}
const failureText = (f: Failure) => formatApiError(API_ERRORS[f.code], f.params);

const DAY = 86_400;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS subscriptions (
  account TEXT PRIMARY KEY REFERENCES accounts(id),
  grant_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  status TEXT NOT NULL,
  period_start INTEGER NOT NULL,
  period_end INTEGER NOT NULL,
  grace_until INTEGER,
  next_attempt INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS subscriptions_grant ON subscriptions(grant_id);
CREATE TABLE IF NOT EXISTS subscription_charges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  amount TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  tx TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS subscription_charges_account ON subscription_charges(account, id);
CREATE INDEX IF NOT EXISTS subscription_charges_status ON subscription_charges(status, id);
CREATE INDEX IF NOT EXISTS subscriptions_status ON subscriptions(status);
`;

type SubRow = {
  account: string; grant_id: string; owner: string; status: string; period_start: number; period_end: number; grace_until: number | null;
  next_attempt: number | null; last_error: string | null; created_at: number; updated_at: number;
};
type ChargeRow = {
  id: number; account: string; grant_id: string; owner: string; amount: string; kind: string; status: string; tx: string | null;
  error: string | null; created_at: number; updated_at: number;
};

/** SQLite store (schema v7: tables created here with CREATE IF NOT EXISTS, like the seller directory). */
export function sqliteSubscriptionStore(db: DatabaseSync): SubscriptionStore {
  db.exec(SCHEMA);
  const sub = (r: SubRow): Subscription => ({
    account: r.account, grantId: BigInt(r.grant_id), owner: getAddress(r.owner), status: r.status as SubStatus,
    periodStart: Number(r.period_start), periodEnd: Number(r.period_end), graceUntil: r.grace_until === null ? null : Number(r.grace_until),
    nextAttempt: r.next_attempt === null ? null : Number(r.next_attempt), lastError: r.last_error, createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
  });
  const charge = (r: ChargeRow): Charge => ({
    id: Number(r.id), account: r.account, grantId: BigInt(r.grant_id), owner: getAddress(r.owner), amount: BigInt(r.amount), kind: r.kind as ChargeKind,
    status: r.status as ChargeStatus, tx: r.tx as Hex | null, error: r.error, createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
  });
  const getSub = db.prepare("SELECT * FROM subscriptions WHERE account = ?");
  const getByGrant = db.prepare("SELECT * FROM subscriptions WHERE grant_id = ?");
  const putSub = db.prepare(`INSERT INTO subscriptions (account, grant_id, owner, status, period_start, period_end, grace_until, next_attempt, last_error, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(account) DO UPDATE SET grant_id = excluded.grant_id, owner = excluded.owner, status = excluded.status, period_start = excluded.period_start,
      period_end = excluded.period_end, grace_until = excluded.grace_until, next_attempt = excluded.next_attempt, last_error = excluded.last_error,
      updated_at = excluded.updated_at`);
  const liveSubs = db.prepare("SELECT * FROM subscriptions WHERE status != 'expired'");
  const addCharge = db.prepare(`INSERT INTO subscription_charges (account, grant_id, owner, amount, kind, status, tx, error, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const getCharge = db.prepare("SELECT * FROM subscription_charges WHERE id = ?");
  const setCharge = db.prepare("UPDATE subscription_charges SET status = ?, tx = ?, error = ?, updated_at = ? WHERE id = ?");
  const listCharges = db.prepare("SELECT * FROM subscription_charges WHERE account = ? ORDER BY id DESC LIMIT ?");
  const openCharges = db.prepare("SELECT * FROM subscription_charges WHERE status IN ('pending', 'sent') ORDER BY id");
  const blockedCharge = db.prepare("SELECT * FROM subscription_charges WHERE account = ? AND status IN ('pending', 'sent', 'unknown') ORDER BY id DESC LIMIT 1");
  return {
    get: (account) => {
      const r = getSub.get(account) as SubRow | undefined;
      return r && sub(r);
    },
    byGrant: (grantId) => {
      const r = getByGrant.get(grantId.toString()) as SubRow | undefined;
      return r && sub(r);
    },
    put: (s) =>
      void putSub.run(s.account, s.grantId.toString(), s.owner.toLowerCase(), s.status, s.periodStart, s.periodEnd, s.graceUntil, s.nextAttempt, s.lastError, s.createdAt, s.updatedAt),
    live: () => (liveSubs.all() as SubRow[]).map(sub),
    addCharge: (c) =>
      Number(addCharge.run(c.account, c.grantId.toString(), c.owner.toLowerCase(), c.amount.toString(), c.kind, c.status, c.tx, c.error, c.createdAt, c.updatedAt).lastInsertRowid),
    updateCharge: (id, patch) => {
      const cur = getCharge.get(id) as ChargeRow | undefined;
      if (!cur) return;
      setCharge.run(patch.status ?? cur.status, patch.tx ?? cur.tx, patch.error ?? cur.error, patch.updatedAt ?? cur.updated_at, id);
    },
    charges: (account, limit) => (listCharges.all(account, limit) as ChargeRow[]).map(charge),
    open: () => (openCharges.all() as ChargeRow[]).map(charge),
    blocked: (account) => {
      const r = blockedCharge.get(account) as ChargeRow | undefined;
      return r && charge(r);
    },
  };
}

export interface PlanView {
  plan: "free" | "pro";
  price: string; // USDC, human-readable
  periodDays: number;
  graceDays: number;
  collector: Address;
  enforced: boolean;
  subscription: (Omit<Subscription, "grantId" | "account" | "lastError"> & { grantId: string; lastError: FailureView | null }) | null;
  charges: { id: number; amount: string; kind: ChargeKind; status: ChargeStatus; tx: Hex | null; error: FailureView | null; at: number }[];
}

type ChargeOutcome = { ok: true; tx: Hex } | { ok: false; fail: Failure } | { ok: "pending"; tx: Hex | null };

export class SubscriptionService {
  readonly #store: SubscriptionStore;
  readonly #chain: SubscriptionChain;
  readonly #linked: (account: string) => Address[];
  readonly #price: bigint;
  readonly #period: number;
  readonly #grace: number;
  readonly #retry: number;
  readonly #enforced: boolean;
  readonly #now: () => number;
  readonly #log: (line: string) => void;
  readonly #notify: (account: string, event: SubscriptionEvent, s: Subscription, detail?: string) => void;
  readonly #onChange: () => void;
  readonly #paused: () => boolean;
  readonly #renewable: (account: string) => boolean;
  #busy = false;
  readonly #charging = new Set<string>(); // accounts with a charge being prepared or sent (one at a time per account)

  constructor(o: {
    store: SubscriptionStore;
    chain: SubscriptionChain;
    /** Wallets linked to the account (lowercase or checksummed). */
    linked: (account: string) => Address[];
    price: bigint;
    periodSeconds?: number;
    graceSeconds?: number;
    retrySeconds?: number;
    enforced?: boolean;
    now?: () => number;
    log?: (line: string) => void;
    notify?: (account: string, event: SubscriptionEvent, s: Subscription, detail?: string) => void;
    /** Called after any subscription row changes (e.g. to push the Pro list to the relay at once). */
    onChange?: () => void;
    /** May this account be charged for another period? (not while it can't use the service: regions.ts) */
    renewable?: (account: string) => boolean;
    /** Is no money taken at all right now (the security engine, guard.ts)? What is due waits. */
    paused?: () => boolean;
  }) {
    this.#store = o.store;
    this.#chain = o.chain;
    this.#linked = o.linked;
    this.#price = o.price;
    this.#period = o.periodSeconds ?? 30 * DAY;
    this.#grace = o.graceSeconds ?? 3 * DAY;
    this.#retry = o.retrySeconds ?? DAY;
    this.#enforced = !!o.enforced;
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.#log = o.log ?? (() => {});
    this.#notify = o.notify ?? (() => {});
    this.#onChange = o.onChange ?? (() => {});
    this.#renewable = o.renewable ?? (() => true);
    this.#paused = o.paused ?? (() => false);
  }

  #put(s: Subscription) {
    this.#store.put(s);
    try {
      this.#onChange();
    } catch (e) {
      this.#log(`subscription change hook error: ${(e as Error).message}`);
    }
  }

  get price() {
    return this.#price;
  }
  get periodSeconds() {
    return this.#period;
  }
  get collector() {
    return this.#chain.collector;
  }
  get enforced() {
    return this.#enforced;
  }

  /** Does the account have Pro right now? (active, in grace, or canceled with time left.) */
  isPro(account: string): boolean {
    const s = this.#store.get(account);
    if (!s) return false;
    const now = this.#now();
    // Time-bounded even when the job can't move the record on (e.g. charges paused behind an "unknown" charge): an unpaid
    // period never turns into Pro for free beyond the grace window.
    if (s.status === "active") return now < s.periodEnd + this.#grace;
    if (s.status === "grace") return now < (s.graceUntil ?? s.periodEnd + this.#grace);
    return s.status === "canceled" && now < s.periodEnd;
  }

  /**
   * Accounts that have Pro right now and until when it is certain (for the relay's Pro usage fee rate). Canceled: the end of
   * the period. Active or in grace: open-ended (a renewal or the grace job decides), so `now + horizon`; the list is pushed
   * again every minute and on every change, so it never goes stale by more than that.
   */
  proAccounts(horizonSeconds = 3600): { account: string; until: number }[] {
    const now = this.#now();
    return this.#store.live().filter((s) => this.isPro(s.account))
      .map((s) => ({ account: s.account, until: s.status === "canceled" ? s.periodEnd : now + horizonSeconds }));
  }

  /** Is a charge being prepared or sent for this account right now? */
  charging(account: string): boolean {
    return this.#charging.has(account);
  }

  /** Should a Pro-only feature be allowed? Always on testnet (plans not enforced). */
  allows(account: string): boolean {
    return !this.#enforced || this.isPro(account);
  }

  view(account: string): PlanView {
    const s = this.#store.get(account);
    return {
      plan: this.isPro(account) ? "pro" : "free",
      price: formatUnits(this.#price, 6),
      periodDays: Math.round(this.#period / DAY),
      graceDays: Math.round(this.#grace / DAY),
      collector: this.#chain.collector,
      enforced: this.#enforced,
      subscription: s ? { ...s, grantId: s.grantId.toString(), lastError: decodeFailure(s.lastError) } : null,
      charges: this.#store.charges(account, 24).map((c) => ({ id: c.id, amount: formatUnits(c.amount, 6), kind: c.kind, status: c.status, tx: c.tx, error: decodeFailure(c.error), at: c.createdAt })),
    };
  }

  /** Checks that the grant can pay the subscription for this account; the grant's owner. */
  async #checkGrant(account: string, grantId: bigint): Promise<Address> {
    const g = await this.#chain.grant(grantId);
    const id = grantId.toString();
    if (!g) throw new SubscriptionError("plan_grant_missing", { id });
    if (getAddress(g.agent) !== getAddress(this.#chain.collector)) throw new SubscriptionError("plan_grant_agent", { id });
    if (getAddress(g.token) !== getAddress(this.#chain.usdc)) throw new SubscriptionError("plan_grant_token", { id });
    if (g.revoked || g.expiry <= this.#now()) throw new SubscriptionError("plan_grant_dead", { id });
    if (!this.#linked(account).some((w) => getAddress(w) === getAddress(g.owner))) throw new SubscriptionError("plan_grant_owner", { id, owner: g.owner });
    // The periodic limit must cover the price and refresh at least once per billing period, or a renewal could be refused.
    if (g.periodLimit < this.#price || g.period <= 0 || g.period > this.#period)
      throw new SubscriptionError("plan_grant_limit", { id, price: formatUnits(this.#price, 6), days: Math.round(this.#period / DAY) });
    if (g.expiry < this.#now() + this.#period) throw new SubscriptionError("plan_grant_expiry", { id, days: Math.round(this.#period / DAY) });
    const other = this.#store.byGrant(grantId);
    if (other && other.account !== account) throw new SubscriptionError("plan_grant_taken", { id }, 409);
    return getAddress(g.owner);
  }

  /** Subscribes (or switches to a new grant / resumes). The first period is charged right away unless time is left. */
  async subscribe(account: string, grantId: bigint): Promise<PlanView> {
    if (this.#paused()) throw new SubscriptionError("paused", {}, 503);
    // One subscribe/charge per account at a time: a double click (or the minute job) must not send two topUps for one period.
    if (this.#charging.has(account)) throw new SubscriptionError("plan_charge_open", {}, 409);
    this.#charging.add(account);
    try {
      return await this.#subscribe(account, grantId);
    } finally {
      this.#charging.delete(account);
    }
  }

  async #subscribe(account: string, grantId: bigint): Promise<PlanView> {
    const owner = await this.#checkGrant(account, grantId);
    const now = this.#now();
    const cur = this.#store.get(account);
    const blocked = this.#store.blocked(account);
    if (blocked) throw new SubscriptionError("plan_charge_open", {}, 409);
    // Time left (active, or canceled before the end): switch the grant / resume, no charge until the period ends.
    if (cur && (cur.status === "active" || (cur.status === "canceled" && now < cur.periodEnd))) {
      this.#put({ ...cur, grantId, owner, status: "active", lastError: null, updatedAt: now });
      this.#log(`subscription: ${account} → grant #${grantId}${cur.status === "canceled" ? " (resumed)" : ""}`);
      return this.view(account);
    }
    const base: Subscription = {
      account, grantId, owner, status: cur?.status === "grace" ? "grace" : "pending",
      periodStart: cur?.periodStart ?? now, periodEnd: cur?.periodEnd ?? now, graceUntil: cur?.graceUntil ?? null, nextAttempt: null,
      lastError: null, createdAt: cur?.createdAt ?? now, updatedAt: now,
    };
    this.#put(base);
    const kind: ChargeKind = cur?.status === "grace" ? "renewal" : "first";
    const out = await this.#charge(base, kind);
    if (out.ok === false) {
      // Nothing was taken: a brand-new subscription doesn't stay around; a grace one keeps its state. A cancel made while the
      // charge was being prepared wins (read again: the state may have changed during the chain reads).
      const lastError = encodeFailure(out.fail);
      const now2 = this.#now();
      const latest = this.#store.get(account);
      if (latest && (latest.status === "expired" || latest.status === "canceled")) this.#put({ ...latest, lastError, updatedAt: now2 });
      else if (kind === "first") this.#put({ ...base, status: cur ? cur.status : "expired", lastError, updatedAt: now2 });
      else this.#put({ ...base, lastError, updatedAt: now2 });
      throw new SubscriptionError(out.fail.code, out.fail.params, 402);
    }
    if (out.ok === true) this.#applySuccess(account, kind);
    return this.view(account);
  }

  /** Stops renewals. Pro stays until the period ends; in grace (unpaid) it ends now. */
  cancel(account: string): PlanView {
    const s = this.#store.get(account);
    const now = this.#now();
    if (!s || (s.status !== "active" && s.status !== "grace")) throw new SubscriptionError("plan_not_active");
    this.#put({ ...s, status: s.status === "grace" ? "expired" : "canceled", nextAttempt: null, updatedAt: now });
    this.#log(`subscription: ${account} canceled`);
    return this.view(account);
  }

  /** The minute job: settles charges in flight, renews due subscriptions, ends expired ones. */
  async tick(): Promise<void> {
    if (this.#busy) return;
    this.#busy = true;
    try {
      await this.#reconcile();
      for (const s of this.#store.live()) {
        try {
          await this.#due(s);
        } catch (e) {
          this.#log(`subscription: ${s.account} job error: ${(e as Error).message}`);
        }
      }
    } finally {
      this.#busy = false;
    }
  }

  async #due(listed: Subscription) {
    if (this.#paused()) return;
    // The list was read before the loop and an earlier account's charge may have taken a while: the user can have paid,
    // canceled or resubscribed meanwhile. Decide on the row as it is now.
    const s = this.#store.get(listed.account);
    if (!s) return;
    const now = this.#now();
    if (s.status === "canceled" && now >= s.periodEnd) {
      this.#put({ ...s, status: "expired", updatedAt: now });
      this.#log(`subscription: ${s.account} ended (canceled)`);
      return;
    }
    if (s.status === "grace" && s.graceUntil !== null && now >= s.graceUntil && !this.#store.blocked(s.account)) {
      const e = { ...s, status: "expired" as const, nextAttempt: null, updatedAt: now };
      this.#put(e);
      this.#log(`subscription: ${s.account} expired after the grace period`);
      this.#notify(s.account, "expired", e);
      return;
    }
    const renew = (s.status === "active" && now >= s.periodEnd) || (s.status === "grace" && s.nextAttempt !== null && now >= s.nextAttempt);
    if (!renew || this.#store.blocked(s.account) || this.#charging.has(s.account)) return;
    if (!this.#renewable(s.account)) {
      this.#put({ ...s, status: "expired", nextAttempt: null, updatedAt: now });
      this.#log(`subscription: ${s.account} not renewed (Allotr isn't available in the account's country)`);
      return;
    }
    // The grant may have been revoked or changed since: a revoked grant is a cancellation by the user.
    this.#charging.add(s.account);
    let out: ChargeOutcome;
    try {
      out = await this.#charge(s, "renewal");
    } finally {
      this.#charging.delete(s.account);
    }
    if (out.ok === true) this.#applySuccess(s.account, "renewal");
    // Not payment failures: the subscription changed during the charge's chain reads (nothing was sent), or a charge's outcome
    // isn't known yet (it may have been paid). Neither moves the subscription into grace or emails the user.
    else if (out.ok === false && out.fail.code !== "plan_canceled_meanwhile" && out.fail.code !== "plan_charge_open") this.#applyFailure(s.account, out.fail);
  }

  /** Pre-checks, then sends the topUp and records it. */
  async #charge(s: Subscription, kind: ChargeKind): Promise<ChargeOutcome> {
    const now = this.#now();
    const fail = (code: ApiErrorCode, params: ApiErrorParams = {}): ChargeOutcome => ({ ok: false, fail: { code, params } });
    if (this.#store.blocked(s.account)) return fail("plan_charge_open");
    // Cheap checks first so a charge that would revert doesn't cost gas.
    const id0 = s.grantId.toString();
    const price = formatUnits(this.#price, 6);
    const g = await this.#chain.grant(s.grantId);
    if (!g || g.revoked || g.expiry <= now) return fail("plan_grant_dead", { id: id0 });
    // The grant must still be the one subscribed with: same owner, our collector, USDC. A number that now names another
    // grant (a redeployed contract restarts at 1) must never be charged, even if that grant's agent is our collector.
    if (getAddress(g.owner) !== s.owner) return fail("plan_grant_owner", { id: id0, owner: g.owner });
    if (getAddress(g.agent) !== getAddress(this.#chain.collector)) return fail("plan_grant_agent", { id: id0 });
    if (getAddress(g.token) !== getAddress(this.#chain.usdc)) return fail("plan_grant_token", { id: id0 });
    if ((await this.#chain.available(s.grantId)) < this.#price) return fail("plan_fail_limit", { id: id0, price });
    if ((await this.#chain.balance(s.owner)) < this.#price) return fail("plan_fail_balance", { owner: s.owner, price });
    // The chain reads above take a moment: a cancel in the meantime means no charge.
    const latest = this.#store.get(s.account);
    if (latest && latest.status !== s.status) return fail("plan_canceled_meanwhile");
    const id = this.#store.addCharge({ account: s.account, grantId: s.grantId, owner: s.owner, amount: this.#price, kind, status: "pending", tx: null, error: null, createdAt: now, updatedAt: now });
    let tx: Hex;
    try {
      tx = await this.#chain.topUp(s.grantId, this.#price);
    } catch (e) {
      const raw = (e as Error).message.split("\n")[0].slice(0, 200);
      // The collector out of gas is our problem, not the user's: a plain message for them, a loud line for us.
      const noGas = /exceeds the balance of the account|insufficient funds/i.test(raw);
      if (noGas) this.#log(`!!! subscription collector ${this.#chain.collector} has no ETH for gas: send it ETH (charge for ${s.account} not sent)`);
      const f: Failure = noGas ? { code: "plan_fail_service", params: {} } : { code: "plan_fail_send", params: { detail: raw } };
      if (!failedBeforeBroadcast(e)) {
        // A timeout or a dropped connection: the charge may be on-chain. Marked unknown (automatic charges pause for this
        // account) instead of failed, so the next attempt can't take the same period twice.
        this.#store.updateCharge(id, { status: "unknown", error: encodeFailure(f), updatedAt: this.#now() });
        this.#log(`!!! subscription charge #${id} (${s.account}): send outcome unknown (${raw}); review it; automatic charges for this account are paused`);
        return { ok: false, fail: { code: "plan_charge_open", params: {} } };
      }
      this.#store.updateCharge(id, { status: "failed", error: encodeFailure(f), updatedAt: this.#now() });
      return { ok: false, fail: f };
    }
    this.#store.updateCharge(id, { status: "sent", tx, updatedAt: this.#now() });
    const ok = await this.#chain.confirm(tx, s.owner, this.#price).catch(() => null);
    if (ok === null) return { ok: "pending", tx };
    if (!ok) {
      const f: Failure = { code: "plan_fail_reverted", params: {} };
      this.#store.updateCharge(id, { status: "failed", error: encodeFailure(f), updatedAt: this.#now() });
      return { ok: false, fail: f };
    }
    this.#store.updateCharge(id, { status: "success", updatedAt: this.#now() });
    this.#log(`subscription: ${s.account} paid ${formatUnits(this.#price, 6)} USDC (${kind}, grant #${s.grantId}, ${tx})`);
    return { ok: true, tx };
  }

  /** Charges whose outcome wasn't known at send time. */
  async #reconcile() {
    const now = this.#now();
    for (const c of this.#store.open()) {
      // A subscribe/renewal for this account is sending or confirming its own charge right now: it applies the result itself.
      // Applying it here too would extend the period twice for one payment.
      if (this.#charging.has(c.account)) continue;
      if (!c.tx) {
        // Written but no hash recorded (crash between the row and the send): the outcome can't be known.
        if (now - c.createdAt > 120) {
          this.#store.updateCharge(c.id, { status: "unknown", error: encodeFailure({ code: "plan_fail_no_hash", params: {} }), updatedAt: now });
          this.#log(`!!! subscription charge #${c.id} (${c.account}) has no transaction hash: review it; automatic charges for this account are paused`);
        }
        continue;
      }
      const ok = await this.#chain.confirm(c.tx, c.owner, c.amount).catch(() => null);
      if (ok === true) {
        this.#store.updateCharge(c.id, { status: "success", updatedAt: now });
        this.#applySuccess(c.account, c.kind);
      } else if (ok === false) {
        const f: Failure = { code: "plan_fail_reverted", params: {} };
        this.#store.updateCharge(c.id, { status: "failed", error: encodeFailure(f), updatedAt: now });
        if (c.kind === "renewal") this.#applyFailure(c.account, f);
        else {
          const s = this.#store.get(c.account);
          if (s?.status === "pending") this.#put({ ...s, status: "expired", lastError: encodeFailure(f), updatedAt: now });
        }
      } else if (now - c.createdAt > 3600) {
        this.#store.updateCharge(c.id, { status: "unknown", error: encodeFailure({ code: "plan_fail_no_receipt", params: {} }), updatedAt: now });
        this.#log(`!!! subscription charge #${c.id} (${c.account}, ${c.tx}) has no receipt after an hour: review it; automatic charges for this account are paused`);
      }
    }
  }

  #applySuccess(account: string, kind: ChargeKind) {
    const s = this.#store.get(account);
    if (!s) return;
    const now = this.#now();
    // On time: the new period follows the old one. Late (grace) or first: it starts now.
    const start = (s.status === "active" || s.status === "canceled") && kind === "renewal" ? s.periodEnd : now;
    // Canceled while the charge was in flight: the paid period is kept, renewals stay off.
    const canceled = s.status === "canceled" || s.status === "expired";
    const next = { ...s, status: canceled ? ("canceled" as const) : ("active" as const), periodStart: start, periodEnd: start + this.#period, graceUntil: null, nextAttempt: null, lastError: null, updatedAt: now };
    this.#put(next);
    this.#notify(account, kind === "first" && s.status === "pending" ? "subscribed" : "renewed", next);
  }

  #applyFailure(account: string, f: Failure) {
    const s = this.#store.get(account);
    if (!s) return;
    const now = this.#now();
    const error = failureText(f);
    const lastError = encodeFailure(f);
    if (s.status === "active") {
      const g = { ...s, status: "grace" as const, graceUntil: s.periodEnd + this.#grace, nextAttempt: now + this.#retry, lastError, updatedAt: now };
      this.#put(g);
      this.#log(`subscription: ${account} renewal failed (${error}); grace until ${new Date(g.graceUntil * 1000).toISOString()}`);
      this.#notify(account, "payment_failed", g, error);
    } else if (s.status === "grace") {
      this.#put({ ...s, nextAttempt: now + this.#retry, lastError, updatedAt: now });
    }
  }
}
