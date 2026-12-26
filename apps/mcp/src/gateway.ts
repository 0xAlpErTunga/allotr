// An account's Circle Gateway balance: pocket money at Circle from which payments below 0.01 USDC are made without a transaction
// each (packages/shared gateway.ts). Off unless the user turns it on in the panel.
//
//   when a deposit is made   in the background, after the 3rd payment that could have gone through Gateway (a single tiny payment would
//                            cost more to prepare than it saves), then again when the balance falls below 0.20 USDC. A payment never
//                            waits for one: until the money is usable (13–19 minutes on Base) payments go the ordinary way.
//   how much                 at most 1 USDC and at most half of the buffer, taken from the buffer (the wallet is then refilled to less).
//   how it comes back        to the agent's own wallet; from there the normal refund sends it to the grant owners (whose money it is,
//                            the usage fee and the refund minimum are decided in one place). Circle takes about 0.01 USDC for it,
//                            so less than 0.05 USDC stays there and is used by later payments.
//
// What is at Circle is kept in our own book (`balance`), not asked: only this service signs for it. The credit lots (credit.ts) cover
// both pockets, so the part of the credit that is in the wallet = credit − balance. Circle's own figure is only asked to know whether
// a deposit is usable yet, and before a withdrawal.
//
// A deposit or withdrawal whose outcome isn't known is kept and settled from the chain, like the top-ups in funding.ts:
//   deposit      its USDC authorization nonce: used = arrived, unused after expiry = never
//   withdrawal   the id of Circle's transfer spec: used = the money is in the wallet; Circle's attestation lives 10 minutes, and money
//                nobody took out by then is back in the balance

import type { Address, Hex } from "viem";
import {
  GATEWAY_BURN_DOMAIN, GatewayRequestError, gatewayBurnTypes, gatewayDepositTypedData, gatewaySpecHash, gatewayWithdrawalSpec, randomNonce,
  type GatewayAccountApi, type NetworkInfo,
} from "@allotrxyz/shared";
import type { GatewayRelay, SpendSigner } from "@allotrxyz/spend-controller";
import type { KvStore } from "./store.ts";

/** Most that is ever kept at Circle for one account. */
export const GATEWAY_MAX = 1_000_000n;
/** Refilled when the balance falls below this. */
export const GATEWAY_REFILL_BELOW = 200_000n;
/** Smallest deposit worth its gas (the relay refuses smaller ones). */
const MIN_DEPOSIT = 250_000n;
/** Below this a withdrawal isn't worth Circle's fee: it stays for later payments. */
export const GATEWAY_DUST = 50_000n;
/** A withdrawal isn't signed when Circle asks for more than this. */
const MAX_WITHDRAWAL_FEE = 50_000n;
const OFFERS_BEFORE_DEPOSIT = 3;
const DEPOSIT_VALID_SECONDS = 300;
/** Circle's attestation expires after 10 minutes; twice that before we say the money never left. */
const WITHDRAWAL_WINDOW_SECONDS = 1200;
const RETRY_SECONDS = 3600; // after a failed deposit or withdrawal
const NOT_YET_SECONDS = 900; // Circle can't pay a fresh deposit out yet
const FIRST_LOOK_MS = 3_000; // how long a payment waits for Circle's balance figure before going the ordinary way

type DepositOp = { amount: bigint; nonce: Hex; since: number; until: number };
type WithdrawalOp = { value: bigint; fee: bigint; specHash: Hex; until: number };
type State = {
  balance: bigint;
  active: boolean; // a deposit was made and not taken back: refills need no further offers
  offers: number; // payments that could have gone through Gateway since the last withdrawal
  fees: bigint; // Circle's withdrawal fees not shown in a refund's history row yet
  deposit?: DepositOp;
  withdrawal?: WithdrawalOp;
};

export type RecallOutcome =
  | { status: "nothing" } // nothing there worth a withdrawal
  | { status: "later" } // a deposit made a short while ago: Circle doesn't pay it out yet
  | { status: "done"; value: bigint; fee: bigint }
  | { status: "pending" } // a deposit's or withdrawal's outcome isn't known yet
  | { status: "failed"; reason: string };

export type PurseDeps = {
  network: NetworkInfo;
  signer: SpendSigner;
  kv: KvStore;
  circle: GatewayAccountApi;
  relay: GatewayRelay;
  /** One of the grants given to this agent (the relay looks the agent up by it). */
  grantId: () => bigint | undefined;
  /** Did this USDC authorization of the agent land (true), or can it no longer (false)? null = not known yet. */
  depositLanded: (d: { to: Address; amount: bigint; nonce: Hex; since: number; until: number }) => Promise<boolean | null>;
  /** Is this withdrawal's id used on-chain? Throws when the chain can't be read. */
  withdrawalLanded: (specHash: Hex) => Promise<boolean>;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
};

const NS = "gateway";
const OPEN_NS = "gateway-open";

export class GatewayPurse {
  readonly #d: PurseDeps;
  readonly #now: () => number;
  readonly #wait: (ms: number) => Promise<void>;
  readonly #log: (line: string) => void;
  #s: State;
  #held = 0n; // payments being made right now
  #seen: { value: bigint; at: number } | undefined; // Circle's own figure
  #running: Promise<unknown> | undefined; // a deposit or a withdrawal (never both at once)
  #retryAt = 0;
  #onChange: () => void = () => {};
  #onFee: (fee: bigint) => void = () => {};

  constructor(d: PurseDeps) {
    this.#d = d;
    this.#now = d.now ?? (() => Math.floor(Date.now() / 1000));
    this.#wait = d.wait ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.#log = d.log ?? (() => {});
    const raw = d.kv.get(NS, "state");
    const j = raw ? (JSON.parse(raw) as { balance: string; active: boolean; offers: number; fees: string; deposit?: { amount: string } & Omit<DepositOp, "amount">; withdrawal?: { value: string; fee: string } & Omit<WithdrawalOp, "value" | "fee"> }) : undefined;
    this.#s = j
      ? {
          ...j, balance: BigInt(j.balance), fees: BigInt(j.fees),
          deposit: j.deposit && { ...j.deposit, amount: BigInt(j.deposit.amount) },
          withdrawal: j.withdrawal && { ...j.withdrawal, value: BigInt(j.withdrawal.value), fee: BigInt(j.withdrawal.fee) },
        }
      : { balance: 0n, active: false, offers: 0, fees: 0n };
  }

  // One write for everything a step changes (the balance and the operation that changed it can't get apart).
  #save(change: Partial<State>) {
    const next = { ...this.#s, ...change };
    this.#d.kv.set(NS, "state", JSON.stringify(next, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
    const before = this.placed();
    this.#s = next;
    const moved = this.placed() !== before;
    if (moved) this.#onChange();
  }

  /** `change`: the balance changed (the wallet's refill target depends on it). `fee`: Circle took a withdrawal fee out of the credit's money. */
  on(o: { change: () => void; fee: (fee: bigint) => void }): void {
    this.#onChange = o.change;
    this.#onFee = o.fee;
  }

  // ── Figures ─────────────────────────────────────────────────────────

  /** The account's money at Circle (deposits on their way in included). */
  balance = (): bigint => this.#s.balance;
  /** The same with a deposit whose outcome isn't known yet: what the wallet's refill target is lowered by. */
  placed = (): bigint => this.#s.balance + (this.#s.deposit?.amount ?? 0n);
  /** Signed payments without an outcome yet: that much stays at Circle until they're settled (up to 7 days). */
  openTotal = (): bigint => this.#open().reduce((s, [, v]) => s + v, 0n);
  /** What a withdrawal could bring back; 0 when it isn't worth Circle's fee. */
  recallable(): bigint {
    const free = this.#s.balance - this.openTotal() - this.#held;
    return free >= GATEWAY_DUST ? free : 0n;
  }
  /** Is a withdrawal nobody asked for due (there's something to bring back, and the last try wasn't moments ago)? */
  recallDue = (): boolean => !this.#running && !this.unsettled() && this.recallable() > 0n && this.#now() >= this.#retryAt;
  /** A deposit's or withdrawal's outcome isn't known: which pocket the money is in can't be said. */
  unsettled = (): boolean => !!this.#s.deposit || !!this.#s.withdrawal;
  /** Something of ours is running right now. */
  busy = (): boolean => !!this.#running || this.#held > 0n;
  /** Withdrawal fees since the last refund row in the history; asking takes them. */
  takeFees(): bigint {
    const f = this.#s.fees;
    if (f > 0n) this.#save({ fees: 0n });
    return f;
  }

  // ── Payments ────────────────────────────────────────────────────────

  #open(): [string, bigint][] {
    return this.#d.kv.keys(OPEN_NS).map((id) => [id, BigInt(this.#d.kv.get(OPEN_NS, id) ?? "0")]);
  }
  isOpen = (id: string): boolean => this.#d.kv.get(OPEN_NS, id) !== undefined;
  /** A payment was signed / got its outcome (`paid`: the money left). */
  signed = (id: string, amount: bigint): void => this.#d.kv.set(OPEN_NS, id, amount.toString());
  settled(id: string, paid?: bigint): void {
    if (paid) {
      if (this.#seen) this.#seen.value = this.#seen.value > paid ? this.#seen.value - paid : 0n;
      this.#save({ balance: this.#s.balance > paid ? this.#s.balance - paid : 0n });
    }
    this.#d.kv.delete(OPEN_NS, id);
  }
  /** Marks of payments that aren't pending any more (`known`: the ids that still are). */
  forgetExcept(known: (id: string) => boolean): void {
    for (const [id] of this.#open()) if (!known(id)) this.#d.kv.delete(OPEN_NS, id);
  }

  /** Sets money aside for a payment; null = not enough usable money there, pay the ordinary way. */
  async reserve(amount: bigint): Promise<(() => void) | null> {
    const wanted = () => amount + this.#held + this.openTotal();
    if (this.#s.withdrawal || this.#running || this.#s.balance < wanted()) return null;
    if (!(await this.#usable(wanted()))) return null;
    if (this.#s.withdrawal || this.#running || this.#s.balance < wanted() || this.#seen!.value < wanted()) return null; // changed while asking
    this.#held += amount;
    let done = false;
    return () => {
      if (!done) (done = true), (this.#held -= amount);
    };
  }

  // Does Circle's own figure cover this much? Asked at most once a minute, and trusted for ten while it does.
  async #usable(amount: bigint): Promise<boolean> {
    const age = this.#now() - (this.#seen?.at ?? -Infinity);
    if (this.#seen && (this.#seen.value >= amount ? age < 600 : age < 60)) return this.#seen.value >= amount;
    const value = await Promise.race([
      this.#d.circle.balance(this.#d.signer.address).catch(() => undefined),
      this.#wait(FIRST_LOOK_MS).then(() => undefined),
    ]);
    this.#seen = { value: value ?? 0n, at: this.#now() }; // no answer: the ordinary way for the next minute
    return this.#seen.value >= amount;
  }

  /** A payment went the ordinary way that the seller would also have taken through Gateway. */
  offered(): void {
    if (this.#s.offers < OFFERS_BEFORE_DEPOSIT) this.#save({ offers: this.#s.offers + 1 });
  }

  // ── Deposit ─────────────────────────────────────────────────────────

  /**
   * Starts a deposit in the background if one is due. `room`: the most it may take from the wallet right now; `hold`: sets that
   * amount aside in the wallet while the deposit runs (so a payment can't sign for the same money).
   */
  depositIfDue(o: { max: bigint; room: () => Promise<bigint>; hold: (amount: bigint) => Promise<(() => void) | null>; defer?: () => Promise<boolean> }): void {
    if (this.#running || this.unsettled() || this.#now() < this.#retryAt) return;
    if (!this.#s.active && this.#s.offers < OFFERS_BEFORE_DEPOSIT) return;
    if (this.#s.balance >= GATEWAY_REFILL_BELOW) return;
    this.#run(async () => {
      try {
        if (await o.defer?.()) return;
        const full = o.max < GATEWAY_MAX ? o.max : GATEWAY_MAX;
        const wanted = full - this.#s.balance;
        const room = await o.room();
        const amount = wanted < room ? wanted : room;
        const grantId = this.#d.grantId();
        if (amount < MIN_DEPOSIT || grantId === undefined) return;
        const release = await o.hold(amount);
        if (!release) return; // a payment took the money meanwhile
        try {
          await this.#deposit(grantId, amount);
        } finally {
          release();
        }
      } catch (e) {
        this.#retryAt = this.#now() + RETRY_SECONDS;
        this.#log(`Circle Gateway deposit failed (payments go the ordinary way): ${(e as Error).message}`);
      }
    });
  }

  async #deposit(grantId: bigint, amount: bigint): Promise<void> {
    const since = this.#now();
    const td = gatewayDepositTypedData(this.#d.network, { from: this.#d.signer.address, value: amount, validBefore: BigInt(since + DEPOSIT_VALID_SECONDS), nonce: randomNonce() });
    const signature = await this.#d.signer.signTypedData(td);
    const op: DepositOp = { amount, nonce: td.message.nonce, since, until: since + DEPOSIT_VALID_SECONDS };
    this.#save({ deposit: op }); // before the relay is called: a server that stops mid-call doesn't forget it
    try {
      const { txHash } = await this.#d.relay.deposit({ grantId, value: amount, validBefore: td.message.validBefore, nonce: op.nonce, signature });
      this.#deposited(op);
      this.#log(`Circle Gateway deposit of ${amount} (${txHash}); usable in about 20 minutes`);
    } catch (e) {
      if ((e as Error).name !== "RelayOutcomeUnknown") {
        this.#save({ deposit: undefined });
        throw e;
      }
      this.#log(`!!! Circle Gateway deposit of ${amount}: the relay didn't confirm the outcome; checked on-chain every minute`);
    }
  }
  #deposited(op: DepositOp) {
    this.#save({ balance: this.#s.balance + op.amount, active: true, deposit: undefined });
  }

  // ── Withdrawal ──────────────────────────────────────────────────────

  /** Brings the money back to the agent's wallet. */
  async recall(): Promise<RecallOutcome> {
    while (this.#running) await this.#running.catch(() => {});
    if (this.unsettled()) await this.settle();
    if (this.unsettled()) return { status: "pending" };
    if (this.recallable() === 0n) return { status: "nothing" };
    if (this.#running) return { status: "pending" };
    return this.#run(async (): Promise<RecallOutcome> => {
      try {
        return await this.#withdraw();
      } catch (e) {
        this.#retryAt = this.#now() + RETRY_SECONDS;
        this.#log(`Circle Gateway withdrawal failed: ${(e as Error).message}`);
        return { status: "failed", reason: (e as Error).message };
      }
    });
  }

  async #withdraw(): Promise<RecallOutcome> {
    const { circle, network, signer, relay } = this.#d;
    const grantId = this.#d.grantId();
    if (grantId === undefined) throw new Error("no grant to send it through");
    const there = await circle.balance(signer.address);
    this.#seen = { value: there, at: this.#now() };
    // What Circle can pay out now (a fresh deposit isn't in it yet), never more than our own book, minus payments still open
    const free = (there < this.#s.balance ? there : this.#s.balance) - this.openTotal() - this.#held;
    if (free < GATEWAY_DUST) {
      this.#retryAt = this.#now() + NOT_YET_SECONDS;
      return { status: "later" };
    }
    const limit = (await circle.quote(gatewayWithdrawalSpec(network, signer.address, free, randomNonce()))).maxFee;
    if (limit > MAX_WITHDRAWAL_FEE || limit >= free) throw new Error(`Circle asks for a fee of up to ${limit}, more than this server accepts`);
    const intent = await circle.quote(gatewayWithdrawalSpec(network, signer.address, free - limit, randomNonce()));
    if (intent.maxFee > limit) throw new Error("Circle's fee changed meanwhile");
    const signature = await signer.signTypedData({ domain: GATEWAY_BURN_DOMAIN, types: gatewayBurnTypes, primaryType: "BurnIntent", message: intent });
    let op: WithdrawalOp = { value: intent.spec.value, fee: intent.maxFee, specHash: gatewaySpecHash(intent.spec), until: this.#now() + WITHDRAWAL_WINDOW_SECONDS };
    this.#save({ withdrawal: op });
    let att: Awaited<ReturnType<GatewayAccountApi["withdraw"]>>;
    try {
      att = await circle.withdraw(intent, signature);
    } catch (e) {
      if (e instanceof GatewayRequestError) {
        this.#save({ withdrawal: undefined }); // refused: nothing was taken
        throw e;
      }
      this.#log(`!!! Circle Gateway withdrawal of ${op.value}: no clear answer from Circle; checked on-chain, the money stays in the balance if it wasn't paid out`);
      return { status: "pending" };
    }
    op = { ...op, fee: att.fee };
    this.#save({ withdrawal: op });
    try {
      const { txHash } = await relay.withdraw({ grantId, attestation: att.attestation, signature: att.signature });
      this.#withdrawn(op);
      this.#log(`Circle Gateway withdrawal of ${op.value} to the agent wallet (Circle's fee ${op.fee}, ${txHash})`);
      return { status: "done", value: op.value, fee: op.fee };
    } catch (e) {
      // Refused or unclear, the attestation is out: only the chain says whether it was used
      this.#log(`!!! Circle Gateway withdrawal of ${op.value} not confirmed (${(e as Error).message}); checked on-chain`);
      for (let i = 0; i < 5; i++) {
        if (await this.#d.withdrawalLanded(op.specHash).catch(() => false)) {
          this.#withdrawn(op);
          return { status: "done", value: op.value, fee: op.fee };
        }
        await this.#wait(2_000);
      }
      return { status: "pending" };
    }
  }
  #withdrawn(op: WithdrawalOp) {
    const out = op.value + op.fee;
    this.#seen = undefined;
    this.#save({ balance: this.#s.balance > out ? this.#s.balance - out : 0n, fees: this.#s.fees + op.fee, active: false, offers: 0, withdrawal: undefined });
    this.#onFee(op.fee);
  }

  // ── Settling ────────────────────────────────────────────────────────

  /** Decides a deposit or withdrawal left open from the chain. */
  async settle(): Promise<void> {
    if (this.#running) return; // its own call will decide
    const { deposit, withdrawal } = this.#s;
    if (deposit) {
      const r = await this.#d.depositLanded({ to: this.#d.network.gateway!.wallet, ...deposit }).catch(() => null);
      if (this.#s.deposit !== deposit || r === null) return;
      if (r) this.#deposited(deposit);
      else this.#save({ deposit: undefined });
      this.#log(`open Circle Gateway deposit of ${deposit.amount}: ${r ? "confirmed on-chain, now counted" : "didn't happen; dropped"}`);
    } else if (withdrawal) {
      const expired = this.#now() > withdrawal.until;
      const used = await this.#d.withdrawalLanded(withdrawal.specHash).catch(() => null);
      if (this.#s.withdrawal !== withdrawal || used === null || (!used && !expired)) return;
      if (used) this.#withdrawn(withdrawal);
      else this.#save({ withdrawal: undefined });
      this.#log(`open Circle Gateway withdrawal of ${withdrawal.value}: ${used ? "confirmed on-chain, now counted" : "didn't happen; the money is still in the balance"}`);
    }
  }

  #run<T>(job: () => Promise<T>): Promise<T> {
    const p = job().finally(() => {
      if (this.#running === p) this.#running = undefined;
    });
    this.#running = p;
    return p;
  }
}
