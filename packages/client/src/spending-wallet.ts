// Spending wallet (optional plugin): a small balance at the agent's own address ("pocket money").
//
// Before a payment it checks the balance; if it isn't enough or would drop below the threshold, it TOPS UP, then the
// payment is made from this balance with normal EIP-3009. It doesn't know HOW the top-up is done: it takes a function
// from outside (from the user's wallet via delegation, from a treasury, manually...). That way the client
// library depends on no service or wallet type.

import { formatUnits } from "viem";

// Amounts in error messages as USDC (6 decimals): they reach the agent/model and the user, and raw units ("1000") confuse.
const usd = (v: bigint) => `${formatUnits(v, 6)} USDC`;

export type SpendingWalletOptions = {
  balanceOf: () => Promise<bigint>; // the spending wallet's current balance (from the chain)
  // Top up and return once confirmed on-chain. If the source can transfer LESS than requested (e.g. in a top-up split across
  // several grants, one failed) it reports the amount actually transferred in `amount`; if that isn't enough the payment is rejected.
  // `fee`: the submission fee the source charged (informational; not added to the balance, passed on to onTopUp).
  topUp: (amount: bigint) => Promise<{ txHash: string; via?: string; amount?: bigint; fee?: bigint }>;
  threshold: bigint; // top up in advance if the balance would drop below this after the payment
  // Top-up amount (both can be given; the larger applies):
  //   target      bring the balance after the payment up to this level ("buffer target"; recommended: fewer top-ups and less gas)
  //   topUpAmount at least this much on every top-up
  target?: bigint;
  topUpAmount?: bigint;
  maxTopUp?: bigint; // maximum per top-up (safety cap)
  // Optional background top-up: if the balance after the payment stays above the threshold but drops below this, the payment
  // goes ahead WITHOUT WAITING and the top-up starts in the background (must be ≥ threshold). If omitted, top-ups only happen ahead of a payment.
  prefillBelow?: bigint;
  // Asked before a top-up the payment doesn't need (background prefill, buffer refresh). True = skip it this time (e.g. gas is
  // expensive right now); a later payment asks again. A top-up the payment needs never asks.
  deferBackground?: () => Promise<boolean>;
  // A top-up the payment didn't strictly need (background prefill, or a buffer refresh while the balance still covered the payment)
  // failed; the payment isn't affected.
  onBackgroundError?: (e: Error) => void;
  // Optional: the most that can be topped up from the source right now (e.g. the grant's remaining daily amount on-chain).
  // If given, top-ups are capped by it; if it isn't enough for the payment, it's rejected without trying a top-up.
  maxAvailable?: () => Promise<bigint>;
  onTopUp?: (info: { amount: bigint; txHash: string; via?: string; fee?: bigint; balanceBefore: bigint }) => void;
  // Optional: send the remaining money back to the owner (for refundAll). It doesn't know how it's sent.
  // If only a partial refund was possible, the amount actually refunded is reported in `amount`. If the source deducted a fee
  // from the refund (e.g. the relay's accumulated usage fee) it's in `fee`: out of the wallet = amount + fee.
  // `agreedFee`: what the caller of refundAll passed on, the fee the user agreed to for this refund.
  refund?: (amount: bigint, agreedFee?: bigint) => Promise<{ txHash: string; amount?: bigint; fee?: bigint }>;
};

export type RefundOutcome =
  | { refunded: true; amount: bigint; txHash: string; fee?: bigint }
  | { refunded: false; reason: string };

export class TopUpError extends Error {
  readonly cause: unknown;
  constructor(message: string, cause: unknown) {
    super(message);
    this.name = "TopUpError";
    this.cause = cause;
  }
}

// Releases the balance reserved for a payment (called when the payment finishes; repeated calls are harmless).
export type Release = () => void;

export type SpendingWalletLimits = Pick<SpendingWalletOptions, "threshold" | "target" | "topUpAmount" | "maxTopUp" | "prefillBelow">;

function checkLimits(l: SpendingWalletLimits) {
  if (l.threshold < 0n) throw new RangeError("the threshold can't be negative");
  if (l.prefillBelow !== undefined && l.prefillBelow < l.threshold) throw new RangeError("the background top-up threshold can't be below the top-up threshold");
  if (l.target !== undefined && l.target < l.threshold) throw new RangeError("the buffer target can't be below the threshold");
  if (l.maxTopUp !== undefined && l.target !== undefined && l.target > l.maxTopUp) throw new RangeError("the buffer target can't exceed the per-top-up cap");
}

// A chain node can be a moment behind the one that confirmed a top-up, and still tell the balance from before it.
const TOP_UP_SEEN_MS = 10_000; // how long after a top-up the old balance is doubted
const REREAD_MS = 1_500;

export function createSpendingWallet(options: SpendingWalletOptions) {
  checkLimits(options);
  // Settings can change while running (setLimits): e.g. the user raises the buffer target from the panel.
  const opts = { ...options };
  // Concurrent payments do their "check → top up → reserve" steps in turn.
  let lock: Promise<unknown> = Promise.resolve();
  // In-flight payments: amounts that are signed (or about to be) but whose result hasn't arrived yet.
  // The on-chain balance doesn't show them yet; without counting them, three concurrent payments see the same 0.019 as "enough"
  // and sign 0.03 together (this happened live: one insufficient_funds, one revert at settlement).
  let inFlight = 0n;
  // A top-up running in the background (at most one). Becomes undefined when it finishes (successfully or not).
  let background: Promise<void> | undefined;
  // The last confirmed top-up: when, and the balance read before it.
  let last: { at: number; before: bigint } | undefined;
  /** Does this balance look like one from before the last top-up? */
  const outdated = (balance: bigint) => last !== undefined && balance <= last.before && Date.now() - last.at < TOP_UP_SEEN_MS;
  // Operations queued on or holding the lock (ensure / refundAll), so a caller can tell the wallet is in the middle of something.
  let queued = 0;
  const locked = <T>(run: () => Promise<T>): Promise<T> => {
    queued++;
    const p = lock.then(run, run).finally(() => queued--);
    lock = p.catch(() => {});
    return p;
  };

  /**
   * Top-up amount: the balance after the payment (`after`) should be at least the threshold; with a target, fill up to the target.
   * Target model: no top-up until the buffer is used up → the number of top-ups (and gas) drops by the buffer/spending ratio.
   * `required`: the part needed for the payment itself (0 for a background top-up). TopUpError if the caps aren't enough.
   * `background`: a prefill while the balance is still above the threshold. It never overshoots the target: the amount is
   * target − after, and if that is below the smallest worthwhile top-up it's skipped (0) — the threshold path tops up later.
   * Smallest worthwhile = topUpAmount (the minimum per top-up), but never more than target − threshold: that is the most a
   * background top-up can ever be, so a minimum equal to the target wouldn't rule the background path out altogether.
   * The topUpAmount floor applies only in the threshold path (a top-up that has to happen anyway is at least that large).
   */
  async function topUpAmountFor(after: bigint, required: bigint, amount: bigint, background = false): Promise<bigint> {
    let need = opts.threshold - after;
    if (opts.target !== undefined && opts.target - after > need) need = opts.target - after;
    if (background) {
      if (need <= 0n) return 0n;
      if (opts.topUpAmount !== undefined) {
        const most = opts.target !== undefined ? opts.target - opts.threshold : opts.topUpAmount;
        if (need < (opts.topUpAmount < most ? opts.topUpAmount : most)) return 0n;
      }
    } else if (opts.topUpAmount !== undefined && need < opts.topUpAmount) need = opts.topUpAmount;
    if (opts.maxTopUp !== undefined && need > opts.maxTopUp) {
      if (opts.maxTopUp < required) throw new TopUpError(`the payment (${usd(amount)}) exceeds the per-top-up cap (${usd(opts.maxTopUp)})`, null);
      need = opts.maxTopUp;
    }
    if (opts.maxAvailable) {
      const cap = await opts.maxAvailable();
      if (need > cap) {
        if (cap < required) throw new TopUpError(`the grant limit isn't enough: at most ${usd(cap)} can be topped up right now, ${usd(required)} is needed for this payment`, null);
        need = cap;
      }
    }
    return need > 0n ? need : 0n;
  }

  async function runTopUp(need: bigint, balance: bigint): Promise<bigint> {
    const r = await opts.topUp(need);
    const got = r.amount ?? need;
    if (got > 0n) last = { at: Date.now(), before: balance };
    opts.onTopUp?.({ amount: got, txHash: r.txHash, via: r.via, ...(r.fee !== undefined ? { fee: r.fee } : {}), balanceBefore: balance });
    return got;
  }

  /** Starts a top-up without holding up the payment (does nothing if one is already running). */
  function startBackground(after: bigint, balance: bigint) {
    if (background) return;
    background = (async () => {
      try {
        if (await opts.deferBackground?.()) return;
        const need = await topUpAmountFor(after, 0n, 0n, true);
        if (need > 0n) await runTopUp(need, balance);
      } catch (e) {
        opts.onBackgroundError?.(e as Error);
      } finally {
        background = undefined;
      }
    })();
  }

  async function ensureUnlocked(amount: bigint): Promise<Release> {
    let balance = await opts.balanceOf();
    let available = balance - inFlight; // the part not promised to other payments
    let after = available - amount;
    if (after < opts.threshold && background) {
      // A top-up is already running in the background: wait for it instead of starting a second one, then re-read the balance.
      await background;
      balance = await opts.balanceOf();
      available = balance - inFlight;
      after = available - amount;
    }
    if (after < opts.threshold && outdated(balance)) {
      // Topped up a moment ago, but the balance doesn't show it: read it again before moving money a second time.
      await new Promise((r) => setTimeout(r, REREAD_MS));
      balance = await opts.balanceOf();
      available = balance - inFlight;
      after = available - amount;
    }
    if (after < opts.threshold) {
      const required = amount > available ? amount - available : 0n;
      if (required === 0n) {
        // The balance already covers this payment; the top-up only refreshes the buffer. If it can't happen (the grant has nothing
        // left right now, the relay is down...) the payment still goes ahead: the failure is reported, not thrown.
        try {
          const need = (await opts.deferBackground?.()) ? 0n : await topUpAmountFor(after, 0n, amount);
          if (need > 0n) await runTopUp(need, balance);
        } catch (e) {
          opts.onBackgroundError?.(e as Error);
        }
      } else {
        const need = await topUpAmountFor(after, required, amount);
        try {
          const got = await runTopUp(need, balance);
          if (got < required) throw new TopUpError(`the top-up was partial: ${usd(got)} transferred, ${usd(required)} needed for this payment`, null);
        } catch (e) {
          if (e instanceof TopUpError) throw e;
          throw new TopUpError(`top-up failed: ${(e as Error).message}`, e);
        }
      }
    } else if (opts.prefillBelow !== undefined && after < opts.prefillBelow && !outdated(balance)) {
      startBackground(after, balance); // the payment doesn't wait; the buffer is refreshed before the balance drops below the threshold
    }
    // Reserve this payment's amount; it's released when the result arrives (successful or not).
    // If successful, the money has already left the on-chain balance; if not, the balance is still there. Either way
    // there's no longer any need to count it as "in flight". (If a failed check is cashed later the balance drops on its
    // own; the worst outcome is a later payment topping up early, not a loss of money.)
    inFlight += amount;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      inFlight -= amount;
    };
  }

  return {
    // Guarantees enough balance for this amount (tops up if needed) and reserves the amount as "in flight".
    // The returned function must be called when the payment settles.
    ensure(amount: bigint): Promise<Release> {
      return locked(() => ensureUnlocked(amount));
    },
    // Sets money aside for something that isn't a payment, WITHOUT topping up: null if the balance wouldn't stay at the threshold.
    // Released like a payment's amount.
    hold(amount: bigint): Promise<Release | null> {
      return locked(async () => {
        if ((await opts.balanceOf()) - inFlight - amount < opts.threshold) return null;
        inFlight += amount;
        let done = false;
        return () => {
          if (!done) (done = true), (inFlight -= amount);
        };
      });
    },
    balance: () => opts.balanceOf(),
    limits: (): SpendingWalletLimits => ({ threshold: opts.threshold, target: opts.target, topUpAmount: opts.topUpAmount, maxTopUp: opts.maxTopUp, prefillBelow: opts.prefillBelow }),
    // Changes the settings (RangeError if invalid, the old settings stay). Applies from the next payments on.
    setLimits(l: Partial<SpendingWalletLimits>): void {
      const next = { threshold: opts.threshold, target: opts.target, topUpAmount: opts.topUpAmount, maxTopUp: opts.maxTopUp, prefillBelow: opts.prefillBelow, ...l };
      checkLimits(next);
      Object.assign(opts, next);
    },
    inFlight: () => inFlight,
    // Anything in progress: a payment awaiting its result, a queued/running ensure or refund, or a background top-up.
    active: () => inFlight > 0n || queued > 0 || background !== undefined,
    // Waits until a background top-up finishes (returns immediately if there's none).
    settled: async (): Promise<void> => {
      while (background) await background;
    },
    // Refunds the remaining balance to the owner; if `maxAmount` is given, at most that much (e.g. only the unspent amount that
    // came from this grant — so money arriving in the wallet from elsewhere doesn't go to the grant owner). Runs under the same lock:
    // while a refund is running, a new payment can't say "balance is enough" and sign; no refund while a payment is in flight.
    // `maxAmount` may be a function: it's then read AFTER any background top-up has finished (so a lot that top-up added counts).
    refundAll(maxAmount?: bigint | (() => bigint | undefined), agreedFee?: bigint): Promise<RefundOutcome> {
      const run = async (): Promise<RefundOutcome> => {
        if (!opts.refund) return { refunded: false, reason: "no refund method configured" };
        if (inFlight > 0n) return { refunded: false, reason: "a payment is awaiting its result" };
        while (background) await background; // the balance isn't read until the background top-up finishes (so it covers incoming money too)
        const balance = await opts.balanceOf();
        const max = typeof maxAmount === "function" ? maxAmount() : maxAmount;
        const amount = max !== undefined && max < balance ? max : balance;
        if (amount <= 0n) return { refunded: false, reason: balance <= 0n ? "wallet is empty" : "nothing to refund" };
        const r = await opts.refund(amount, agreedFee);
        return { refunded: true, amount: r.amount ?? amount, txHash: r.txHash, ...(r.fee ? { fee: r.fee } : {}) };
      };
      return locked(run);
    },
  };
}

export type SpendingWallet = ReturnType<typeof createSpendingWallet>;
