// /settle: take the check to the chain and move the money from the agent to the seller.
//
// A real transaction is sent and gas is paid here. We guard against three dangers:
//
//   1. DOUBLE SUBMISSION / DOUBLE DELIVERY: the same check may reach /settle twice (a network retry, or an agent
//      replaying one payment header on two requests to the same seller).
//      → For every check (payer + nonce) a record is "claimed" in the database; no second transaction is sent.
//        Only ONE request ever gets `success: true` for a check: the one that moves the record to "success".
//        Every other request for the same check gets `duplicate_settlement` (with the tx hash when known), so one
//        payment can never unlock two deliveries.
//
//   2. HALF-FINISHED TRANSACTION: the transaction was sent but the RPC dropped or timed out while waiting for the receipt.
//      → The transaction hash is saved and "settlement_pending" is returned (the caller got no success, so it delivered
//        nothing). If the same check comes again — with the payer's valid signature and exactly the recorded terms —
//        no new transaction is sent; the saved hash's receipt is checked and, if this request is the one that moves the
//        record from "pending" to "success" (atomic compare-and-set), it gets the final success.
//        Exactly one request gets it, and it's one of the caller that handed the check in: with `owner` (the service
//        passes the account behind the API key) every other caller gets `duplicate_settlement` and the record stays as
//        it is. Without `owner` (embedded in one server) all requests count as the same caller's.
//
//   2b. SENT OR NOT? Sending itself can fail in a way that doesn't say whether the node took the transaction (a timeout, a
//      dropped connection, "already known" on a retry), and the process can die between claiming a check and saving its hash.
//      → The transaction is signed first and its hash saved, then it is sent. Only an error that is sure to have happened before
//        the broadcast marks the record "failed". Otherwise the record stays claimed and the chain decides: the hash's receipt; once the token says the nonce is used, the transaction is found
//        through the token's AuthorizationUsed(payer, nonce) log and checked like any other, if one of our wallets sent it (a used
//        nonce alone proves nothing: cancelAuthorization uses it too, and so can anybody who holds the check); if the nonce is unused after the check has expired, nothing can move
//        any more and the record becomes "failed". Until one of the two, the answer is "settlement_pending" with the
//        hash ("settlement_in_progress" when there is none to give: the spec requires one with "settlement_pending").
//
//   2c. USED WHILE WAITING: a check can wait in the send queue, and its own nonce may be used or cancelled meanwhile.
//      → The nonce state is read again right before sending, together with the balance. Used means nothing is sent and the
//        answer is "nonce already used". The one exception is a transaction of our own from an earlier attempt at the same
//        check: if there was one (a record existed before this claim), it's looked up through the AuthorizationUsed log, and
//        when our wallet sent it the check ends the way it ends in 2b.
//
//   3. NONCE COLLISION: the facilitator's relayer wallet also uses the next nonce for every transaction
//      (this is the wallet's own transaction counter, separate from the nonce in the agent's check). If two
//      settlements get the same nonce at once, one of them drops.
//      → Sending is serialized with a queue (mutex). Waiting for the receipt isn't part of the queue,
//        so parallel settlements are still fast.
//      With `tills` there are many sender wallets, each with its own nonce and one check at a time; the queue is then only for
//      what they can't take.

import { getAddress, isAddress, isHex, type Hex } from "viem";
import { ERR, failedBeforeBroadcast, isGatewayRequirement, outOfGasFunds, type FacilitatorRequest, type SettleResponse } from "@allotrxyz/shared";
import { checkOffline, checkSignature, verify, type VerifyDeps } from "./verify.ts";
import { settleGateway } from "./gateway.ts";
import { PaymentFault, TillBusy, TillNotSent, TillReverted, TillUnknown, TillVoid, type Tills } from "./tills.ts";
import { isOthers, settlementKey, type Authorization, type ChainWriter, type Receipt, type RevertedSettlement, type SettlementRecord, type SettlementStore } from "./ports.ts";

export type SettleDeps = VerifyDeps & {
  writer: ChainWriter;
  store: SettlementStore;
  receiptTimeoutMs?: number; // default 30 s
  staleAfterSeconds?: number; // a "submitting" record untouched for this long is looked up on-chain (default 60)
  recoverPollMs?: number; // how often the chain is asked while waiting for a send with an unknown outcome (default 2 s)
  /** Send from many small wallets, with conditions (tills.ts). Without it every check goes out one by one from the writer's wallet. */
  tills?: Pick<Tills, "pay" | "ordinary" | "addresses"> & Partial<Pick<Tills, "settled" | "refuses">>;
  onReverted?: (r: RevertedSettlement) => void; // a transaction of ours reverted; may be told about the same one more than once
  onOutside?: (txHash: Hex) => void; // … and it wasn't the buyer's doing: a transaction somebody else sent had paid the seller with the same check. Told before or after `onReverted`.
};

// A request that claimed a check sends it within seconds. A record still "submitting" after this long was left behind (the
// process stopped, or saving the hash failed), so the chain is asked what happened to it.
const SUBMITTING_STALE_SECONDS = 60;
// A check counts as expired-unused only this long after its validBefore: the node we read may be a few blocks behind.
const EXPIRY_MARGIN_SECONDS = 60;
// The log search starts this long before the record's last write (time spent in the send queue and in RPC retries).
const LOG_LOOKBACK_SECONDS = 600;
const MAX_TIMER_MS = 2_147_483_647;

/** This check's own nonce was used or cancelled while it waited for its turn: nothing was sent. */
class CheckUsed extends PaymentFault {
  override readonly final = true;
}
/** The money is there, but promised to other checks of the same buyer that are on their way: an agent that buys several things at once. */
class Promised extends PaymentFault {}
/** Nothing of this check is on its way: the record becomes "failed" with this reason. */
class NotSent extends Error {
  readonly reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.reason = reason;
  }
}
// A check sent from a till must stay valid at least this long: it may be tried a few times.
const TILL_MARGIN_SECONDS = 5;

type Flight = { nonce: Hex; value: bigint; validBefore: bigint };
const flightKeyOf = (payer: string, asset: string) => `${payer}|${asset}`.toLowerCase();
const unixNow = (deps: Pick<VerifyDeps, "now">) => Math.floor(deps.now ? deps.now() : Date.now() / 1000);

// The simplest mutex: each job is appended to a Promise chain that waits for the previous one to finish.
export class SendQueue {
  #tail: Promise<unknown> = Promise.resolve();
  /**
   * Money already promised per (payer, asset): transfers sent but not yet settled. Checks from one payer arriving together
   * each pass verification against the same on-chain balance; without this, all would be sent with the fixed gas limit and
   * all but the first would revert on-chain, burning our gas with no fee. A pending transaction isn't in `balanceOf` yet.
   */
  readonly inFlight = new Map<string, Flight[]>();
  #expiry = new Map<string, NodeJS.Timeout>();
  /** A promised check is no longer in flight (mined, failed or expired). */
  forget(flightKey: string, nonce: Hex) {
    const timerKey = `${flightKey}|${nonce.toLowerCase()}`;
    clearTimeout(this.#expiry.get(timerKey));
    this.#expiry.delete(timerKey);
    const all = this.inFlight.get(flightKey);
    if (!all) return;
    const left = all.filter((x) => x.nonce.toLowerCase() !== nonce.toLowerCase());
    if (left.length) this.inFlight.set(flightKey, left);
    else this.inFlight.delete(flightKey);
  }
  /**
   * A check whose request ended without a final result stays promised, but not forever: past its validBefore it can't be
   * mined, so it's dropped then even if this payer never settles again (the timer doesn't keep the process alive).
   */
  forgetAfter(flightKey: string, nonce: Hex, ms: number) {
    const timerKey = `${flightKey}|${nonce.toLowerCase()}`;
    clearTimeout(this.#expiry.get(timerKey));
    this.#expiry.set(timerKey, setTimeout(() => this.forget(flightKey, nonce), Math.min(Math.max(ms, 0), MAX_TIMER_MS)).unref());
  }
  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(task, task);
    this.#tail = result.catch(() => {});
    return result;
  }
}

const defaultQueue = new SendQueue();

type Deps = SettleDeps & { owner: string | undefined };

/** `owner`: who hands the check in, when one facilitator serves several callers. The result goes to that caller only. */
export async function settle(req: FacilitatorRequest, common: SettleDeps, queue = defaultQueue, owner?: string): Promise<SettleResponse> {
  const deps: Deps = { ...common, owner };
  // Circle Gateway payments have no transaction of ours: their own path (gateway.ts), their own records.
  if (deps.gateway && isGatewayRequirement(req?.paymentRequirements)) return settleGateway(req, { ...deps, gateway: deps.gateway });
  const network = typeof req?.paymentRequirements?.network === "string" ? req.paymentRequirements.network : "";
  const auth = req?.paymentPayload?.payload?.authorization;
  const base = { network, transaction: "" };

  // ── 1. Has this check been seen before? ────────────────────────────────
  // Only well-formed fields make a key (verify rejects the rest right after)
  const key = isAddress(auth?.from ?? "") && typeof auth?.nonce === "string" && isHex(auth.nonce) ? settlementKey(auth!.from, auth!.nonce) : undefined;
  if (key) {
    const existing = await deps.store.get(key);
    if (existing && existing.status !== "failed") return reconcile(existing, req, deps, queue);
  }

  // ── 2. Verify again before sending (simulation included) ───────────────
  // Time may have passed between verify and settle: the balance may have dropped, the check may have been used elsewhere.
  const v = await verify(req, deps);
  if (!v.isValid || !key || !auth)
    return { ...base, success: false, errorReason: v.invalidReason === ERR.unexpectedVerify ? ERR.unexpectedSettle : v.invalidReason, errorMessage: v.invalidMessage, payer: v.payer };

  const r = req.paymentRequirements;
  const record: SettlementRecord = {
    key,
    network,
    payer: getAddress(auth.from),
    payTo: getAddress(r.payTo),
    asset: getAddress(r.asset),
    amount: r.amount,
    status: "submitting",
    ...(owner !== undefined && { owner }),
  };

  // ── 3. Claim the check (atomic) ─────────────────────────────────────────
  const earlier = await deps.store.get(key); // an earlier attempt that failed: the claim overwrites it
  if (!(await deps.store.claim(record))) {
    const current = await deps.store.get(key);
    if (current) return reconcile(current, req, deps, queue);
    return { ...base, success: false, errorReason: ERR.settlementInProgress, payer: record.payer };
  }

  // ── 4. Send the transaction (serialized) ────────────────────────────────
  // Inside the queue: the payer's balance must cover this check on top of their checks sent but not yet mined.
  const flightKey = flightKeyOf(record.payer, record.asset);
  const value = BigInt(auth.value);
  const mine: Flight = { nonce: auth.nonce as Hex, value, validBefore: BigInt(auth.validBefore) };
  let reserved = false;
  const hashes: Hex[] = []; // every transaction signed for this check
  let sentHash: Hex | undefined; // the transaction that is (perhaps) on its way
  // Saved before anything is sent, so the hash is known whatever happens next. If it can't be saved, or this request took so long that
  // another one moved the record on, nothing is sent.
  const signed = async (hash: Hex) => {
    const saved = await deps.store.transition(key, "submitting", { txHash: hash }, owner).catch(() => false);
    if (!saved) throw (unsaved = new NotSent(ERR.unexpectedSettle, "the transaction couldn't be recorded, so it wasn't sent; try again with the same payment"));
    sentHash = hash;
    hashes.push(hash);
  };
  let unsaved: NotSent | undefined;
  let ordinary: (() => void) | undefined; // our place on the ordinary way
  // The request ends without a final result: the check stays promised until its nonce shows up as used or it expires, so a
  // later check from this payer isn't sent against money that's about to leave.
  const hold = () => {
    reserved = false;
    queue.forgetAfter(flightKey, mine.nonce, (Number(mine.validBefore) - unixNow(deps) + 1) * 1000);
  };
  const unreserve = () => {
    if (!reserved) return;
    reserved = false;
    const left = (queue.inFlight.get(flightKey) ?? []).filter((x) => x !== mine);
    if (left.length) queue.inFlight.set(flightKey, left);
    else queue.inFlight.delete(flightKey);
  };
  // Is the check still payable, on top of the payer's other checks on their way? Promises its money if so.
  // The balance is always read again here: verification ran before this check waited for its turn, and another check from the same
  // payer may have been mined meanwhile. Checks of one payer may get here at the same time (from different tills): each takes
  // its place in the list before it reads anything, and counts the ones that were there before it.
  const promise = async () => {
    const nowS = BigInt(unixNow(deps));
    const listed = () => queue.inFlight.get(flightKey) ?? [];
    // A check past its validBefore can't be mined any more: it no longer holds money back.
    if (!listed().includes(mine)) queue.inFlight.set(flightKey, [...listed().filter((x) => x.validBefore > nowS), mine]);
    reserved = true;
    try {
      const before = listed().slice(0, listed().indexOf(mine)).filter((x) => x.validBefore > nowS);
      const sum = (l: Flight[]) => l.reduce((n, x) => n + x.value, 0n);
      // This check's own nonce is read together with the balance, so it costs no extra round trip. If either read fails, nothing
      // is sent and the record becomes "failed": the same check can be handed in again.
      const read = () => Promise.all([deps.chain.authorizationState(record.asset, record.payer, mine.nonce), deps.chain.balanceOf(record.asset, record.payer)]);
      let [usedMeanwhile, balance] = await read();
      let promised = sum(before);
      if (!usedMeanwhile && before.length && balance < promised + value) {
        // A check already mined (its nonce used) is in the balance, so it no longer counts as promised. The nonces are read BEFORE
        // the balance: a check mined between the two reads is then counted twice (a cautious refusal), never zero times (a send
        // that would revert and burn gas).
        const used = await Promise.all(before.map((x) => deps.chain.authorizationState(record.asset, record.payer, x.nonce)));
        promised = sum(before.filter((_, i) => !used[i]));
        const mined = new Set(before.filter((_, i) => used[i]));
        if (mined.size) queue.inFlight.set(flightKey, listed().filter((x) => !mined.has(x)));
        [usedMeanwhile, balance] = await read();
      }
      if (usedMeanwhile) throw new CheckUsed("this check (nonce) has already been used");
      if (balance < promised + value)
        throw balance >= value ? new Promised("transfer amount exceeds balance (other checks from this payer are being settled)") : new PaymentFault("transfer amount exceeds balance");
    } catch (e) {
      unreserve();
      throw e;
    }
  };
  const inTime = (margin: number) => {
    if (mine.validBefore <= BigInt(unixNow(deps) + margin)) throw new NotSent(ERR.validBefore, "the check expired (or is about to) before it could be sent; nothing was sent");
  };
  const authorization: Authorization = {
    from: record.payer,
    to: record.payTo,
    value,
    validAfter: BigInt(auth.validAfter),
    validBefore: mine.validBefore,
    nonce: mine.nonce,
  };
  const signature = req.paymentPayload.payload.signature;
  // Used by a transfer to this seller (whoever sent it) means the buyer paid. Cancelled, spent on something else, or the money gone, is the
  // buyer's doing.
  const blame = async (fault: unknown) => {
    if (fault instanceof Promised) return false;
    if (!(fault instanceof CheckUsed || fault instanceof TillReverted)) return true;
    const reverted = sentHash;
    const by = await usedByTransfer(record, mine, deps);
    if (!by) return true;
    const receipt = await deps.writer.waitForReceipt(record.asset, by, deps.receiptTimeoutMs ?? 30_000);
    if (!receipt) throw new Error("no receipt");
    if (!pays(receipt, record)) return true;
    try {
      if (fault instanceof TillReverted && reverted) deps.onOutside?.(reverted);
    } catch {
      // bookkeeping: it never makes the buyer guilty
    }
    return false;
  };

  try {
    let hash: Hex;
    try {
      // From a till if there are any; what they can't take goes the ordinary way, one by one.
      const sent = await deps.tills?.pay({
        payer: record.payer, ...(owner !== undefined && { owner }), asset: record.asset, auth: authorization, signature,
        check: async () => (inTime(TILL_MARGIN_SECONDS), promise()),
        signed,
        blame,
      });
      if (sent?.kind === "mined") hash = sent.hash;
      else
        hash = await queue.run(async () => {
          if (sent) inTime(0);
          ordinary = deps.tills?.ordinary(record.payer, owner);
          await promise();
          sentHash = undefined; // whatever a till sent before is known not to be mined
          return deps.writer.sendTransfer(record.asset, authorization, signature, signed);
        });
    } catch (thrown) {
      const e = unsaved ?? (thrown instanceof TillVoid ? thrown.reason : thrown);
      if (e instanceof TillBusy) {
        // Nothing is on its way, and handing in the same check again is the right thing to do: the answer says that, not "failed".
        return await failed(record, ERR.settlementInProgress, e.message, req, deps, queue);
      }
      if (e instanceof CheckUsed) return await usedWhileWaiting(record, earlier ?? (hashes.length ? record : undefined), mine, req, deps, queue);
      // Our own wallet has no ETH for the gas. The payment is fine: say so, instead of blaming the payer's balance.
      // (An outcome that couldn't be read is never judged by its text: it was sent.)
      const readable = !(e instanceof TillNotSent || e instanceof TillUnknown);
      const noGas = reserved && readable && outOfGasFunds(e);
      const message = noGas
        ? "the facilitator's wallet can't pay the gas right now; the payment itself is valid, try again later without signing a new one"
        : ((e as { shortMessage?: string }).shortMessage ?? (e as Error).message);
      // The balance may have dropped between verification and sending (e.g. another concurrent check from the same payer
      // was settled first): recognize it from the token contract's revert message and report the right code.
      const balance = !noGas && readable && /exceeds balance|insufficient (funds|balance)/i.test(message);
      const reason = e instanceof NotSent ? e.reason : noGas ? ERR.facilitatorNoGas : balance ? ERR.insufficientFunds : ERR.unexpectedSettle;
      // "failed" (the check may be claimed again) only when the transaction surely never reached the network: our own balance
      // refusal above (nothing reserved yet), or an error known to come before the broadcast.
      if (!reserved || thrown instanceof TillVoid || e instanceof NotSent || e instanceof TillNotSent || noGas || balance || (readable && failedBeforeBroadcast(e))) {
        return await failed(record, reason, message, req, deps, queue);
      }
      // Anything else may have happened after the node accepted it. The record stays claimed, the money stays promised, and
      // the chain is asked for a while whether the check was used (most such transactions are mined within seconds).
      hold();
      await deps.store.transition(key, "submitting", { status: "pending", errorMessage: `send outcome unknown: ${message}`.slice(0, 500) }, owner);
      const pending: SettlementRecord = { ...record, status: "pending", ...(sentHash && { txHash: sentHash }) };
      const out = sentHash ? await finish(pending, mine, deps) : await recover(pending, mine, deps, deps.receiptTimeoutMs ?? 30_000);
      if (!undecided(out)) queue.forget(flightKey, mine.nonce);
      return out;
    }
    // Compare-and-set, not a plain write: if this request took so long that another one already looked the check up on-chain
    // and moved the record on, the record keeps what was found there (a finished one could report success a second time, and
    // the transaction that used the nonce isn't replaced by one that can only fail).
    // A database that fails from here on doesn't hide the transaction: the answer has its hash, and asking again finds the outcome.
    try {
      await deps.store.transition(key, "submitting", { status: "pending", txHash: hash }, owner);

      // ── 5. Wait for the receipt and save the result ───────────────────────
      let out = await finalize({ ...record, status: "pending", txHash: hash }, deps);
      if (hashes.length > 1) out = await orEarlier(out, { ...record, txHash: hash }, mine, deps);
      if (ordinary && (out.success || out.errorReason === ERR.txFailed)) deps.tills?.settled?.(record.payer, out.success, blame, owner);
      if (out.errorReason === ERR.settlementPending) hold(); // still unknown after the receipt timeout
      return out;
    } catch (e) {
      console.error(`[facilitator] !!! ${hash} was sent, but its outcome couldn't be saved: ${(e as Error).message}`);
      hold();
      return { ...base, success: false, errorReason: ERR.settlementPending, transaction: hash, payer: record.payer };
    }
  } finally {
    ordinary?.();
    unreserve(); // a database error included: nothing stays reserved by mistake
  }
}

// Neither settled nor failed for good: the check may still move the payer's money.
const undecided = (r: SettleResponse) => r.errorReason === ERR.settlementPending || r.errorReason === ERR.settlementInProgress;

// For a check that already has a record (claimed by another request, or by this caller earlier).
async function reconcile(rec: SettlementRecord, req: FacilitatorRequest, deps: Deps, queue: SendQueue): Promise<SettleResponse> {
  const base = { payer: rec.payer, network: rec.network };
  // The full verification was skipped (the check may be in flight or already used on-chain), so at least make sure this
  // request carries the payer's real signature and asks for exactly the recorded terms. Otherwise anyone who knows a
  // payer + nonce could probe its status or, on a pending record, collect the success meant for the real request.
  const mismatch = await sameCheck(rec, req, deps);
  if (mismatch)
    return { ...base, transaction: "", success: false, errorReason: ERR.duplicateSettlement, errorMessage: mismatch };

  if (rec.status === "success" || isOthers(rec, deps.owner)) return duplicate(rec);
  // sameCheck passed: the authorization fields are well-formed and signed by the payer.
  const auth = req.paymentPayload.payload.authorization;
  const check = { nonce: auth.nonce as Hex, validBefore: BigInt(auth.validBefore) };
  let out: SettleResponse | undefined;
  const stale = rec.status === "submitting" && Math.floor(Date.now() / 1000) - (rec.updatedAt ?? Infinity) >= (deps.staleAfterSeconds ?? SUBMITTING_STALE_SECONDS);
  if (rec.txHash && (rec.status === "pending" || stale)) {
    // The hash was saved before the transaction was sent: whether it was sent, and mined, is for the chain to say.
    if (!stale || (await deps.store.transition(rec.key, "submitting", { status: "pending" }, deps.owner, rec.txHash))) out = await finish({ ...rec, status: "pending" }, check, deps);
  }
  // No hash: the send's outcome was never learned (a record from an earlier version), or the request is gone since before it signed.
  else if (rec.status === "pending" || stale) out = await recover(rec, check, deps, 0);
  if (out) {
    // Settled or failed for good: it no longer holds the payer's money back, unless the check is on its way again by now.
    if (!undecided(out) && !["submitting", "pending"].includes((await deps.store.get(rec.key))?.status ?? "")) queue.forget(flightKeyOf(rec.payer, rec.asset), check.nonce);
    return out;
  }
  // "submitting": another request is about to send it right now. No word on how far it is.
  return { ...base, success: false, errorReason: ERR.settlementInProgress, transaction: "" };
}

// A check with a transaction of ours that may or may not have been sent: its receipt, or else what the chain says about the check itself.
async function finish(rec: SettlementRecord, check: { nonce: Hex; validBefore: bigint }, deps: Deps): Promise<SettleResponse> {
  const out = await finalize(rec, deps);
  if (out.errorReason === ERR.settlementPending) return recover(rec, check, deps, 0);
  // With sender wallets there may have been more than one transaction, and the record only knows the last one.
  return deps.tills ? orEarlier(out, rec, check, deps) : out;
}

// `out`: what became of the transaction in `rec`. If it failed, an earlier transaction of ours for the same check, taken for lost, may
// have paid: then that one is the answer.
async function orEarlier(out: SettleResponse, rec: SettlementRecord, check: { nonce: Hex; validBefore: bigint }, deps: Deps): Promise<SettleResponse> {
  if (out.errorReason !== ERR.txFailed) return out;
  const other = await ownUse(rec, rec, check, deps).catch(() => null);
  if (!other || other === rec.txHash || !(await deps.store.transition(rec.key, "failed", { status: "pending", txHash: other }, deps.owner, rec.txHash))) return out;
  return finalize({ ...rec, status: "pending", txHash: other }, deps);
}

// A claimed check whose transaction (if any) has no receipt: ask the chain what became of it (see 2b at the top). `waitMs`: keep asking for
// this long before answering "still unknown" (0 = one look).
async function recover(rec: SettlementRecord, check: { nonce: Hex; validBefore: bigint }, deps: Deps, waitMs: number): Promise<SettleResponse> {
  const base = { success: false as const, payer: rec.payer, network: rec.network, transaction: "" };
  // With a hash the answer is the spec's settlement_pending, which x402 servers ask again about instead of calling the payment failed.
  const unknown = (errorMessage: string): SettleResponse =>
    rec.txHash ? { ...base, errorReason: ERR.settlementPending, errorMessage, transaction: rec.txHash } : { ...base, errorReason: ERR.settlementInProgress, errorMessage };
  const deadline = Date.now() + waitMs;
  for (;;) {
    let used: boolean;
    try {
      used = await deps.chain.authorizationState(rec.asset, rec.payer, check.nonce);
    } catch {
      return unknown("the transaction may have been sent; its outcome isn't known yet");
    }
    if (used) {
      const wall = Math.floor(Date.now() / 1000);
      const until = check.validBefore < BigInt(wall) ? Number(check.validBefore) : wall;
      const hash = await deps.chain
        .findAuthorizationUsed(rec.asset, rec.payer, check.nonce, { since: (rec.updatedAt ?? wall) - LOG_LOOKBACK_SECONDS, until })
        .catch(() => null);
      // Used, but no transfer found (yet): never success without the transaction, never "failed" while the money may have moved.
      if (!hash) return unknown("the check's nonce is used on-chain but its transfer wasn't found (yet)");
      if (hash === rec.txHash) return unknown("the transaction is mined; its receipt can't be read yet");
      const receipt = await deps.writer.waitForReceipt(rec.asset, hash, deps.receiptTimeoutMs ?? 30_000).catch(() => null);
      if (!receipt) return unknown("the check was used on-chain; the transaction that did it can't be read yet");
      if (!sentByUs(receipt, deps)) {
        const errorMessage = `this check (nonce) was used by a transaction that isn't ours (${hash})`;
        if (!(await deps.store.transition(rec.key, rec.status, { status: "failed", errorReason: ERR.nonceUsed, errorMessage }, deps.owner))) return unknown(errorMessage);
        return { ...base, errorReason: ERR.nonceUsed, errorMessage };
      }
      await deps.store.transition(rec.key, rec.status, { status: "pending", txHash: hash }, deps.owner);
      return finalize({ ...rec, status: "pending", txHash: hash }, deps);
    }
    if (BigInt(unixNow(deps)) > check.validBefore + BigInt(EXPIRY_MARGIN_SECONDS)) {
      // Unused and expired: it can't be mined any more, whatever happened to the send.
      const errorMessage = "the check expired without being settled";
      if (!(await deps.store.transition(rec.key, rec.status, { status: "failed", errorReason: ERR.validBefore, errorMessage }, deps.owner))) return unknown(errorMessage);
      return { ...base, errorReason: ERR.validBefore, errorMessage };
    }
    const left = deadline - Date.now();
    if (left <= 0) return unknown("the transaction may have been sent; its outcome isn't known yet");
    await new Promise((r) => setTimeout(r, Math.min(deps.recoverPollMs ?? 2_000, left)));
  }
}

// See 2c at the top: nothing was sent for this claim, and the check's nonce is used on-chain.
async function usedWhileWaiting(rec: SettlementRecord, earlier: SettlementRecord | undefined, check: Flight, req: FacilitatorRequest, deps: Deps, queue: SendQueue): Promise<SettleResponse> {
  const base = { success: false as const, payer: rec.payer, network: rec.network, transaction: "" };
  const movedOn = () => stateOf(rec, ERR.nonceUsed, "this check (nonce) has already been used", req, deps, queue);
  if (earlier) {
    // A failed record means no transaction of ours moved the money, but the chain has the last word: look for one.
    let ours: Hex | null;
    try {
      ours = await ownUse(rec, earlier, check, deps);
    } catch {
      // Can't tell: the record stays claimed and the same check asks the chain again (recover).
      const errorMessage = "the check's nonce is used on-chain; by which transaction couldn't be read";
      if (!(await deps.store.transition(rec.key, "submitting", { status: "pending", errorMessage }, deps.owner))) return movedOn();
      return { ...base, errorReason: ERR.settlementInProgress, errorMessage };
    }
    if (ours) {
      if (!(await deps.store.transition(rec.key, "submitting", { status: "pending", txHash: ours }, deps.owner))) return movedOn();
      return finalize({ ...rec, status: "pending", txHash: ours }, deps);
    }
  }
  const errorMessage = "this check (nonce) was used or cancelled before it could be sent; nothing was sent";
  return failed(rec, ERR.nonceUsed, errorMessage, req, deps, queue);
}

// Nothing of this claim is on its way: the record becomes "failed", if it is still this request's. A request that took very long may find
// that another one looked the check up on-chain meanwhile; what that one found isn't overwritten, it decides this answer too.
async function failed(rec: SettlementRecord, errorReason: string, errorMessage: string, req: FacilitatorRequest, deps: Deps, queue: SendQueue): Promise<SettleResponse> {
  const patch = { status: "failed", errorReason, errorMessage } as const;
  const mine = await deps.store.transition(rec.key, "submitting", patch, deps.owner).catch(async () => {
    // The database refused that write (it may have been the reason to give up): once more, so that the check can be handed in again
    return (await deps.store.get(rec.key))?.status === "submitting" && (await deps.store.update(rec.key, patch), true);
  });
  if (!mine) return stateOf(rec, errorReason, errorMessage, req, deps, queue);
  return { success: false, payer: rec.payer, network: rec.network, transaction: "", errorReason, errorMessage };
}

// The record moved on without this request (a copy of the check was looked up on-chain meanwhile): its state decides.
async function stateOf(rec: SettlementRecord, errorReason: string, errorMessage: string, req: FacilitatorRequest, deps: Deps, queue: SendQueue): Promise<SettleResponse> {
  const current = await deps.store.get(rec.key);
  return current && current.status !== "failed" ? reconcile(current, req, deps, queue) : { success: false, payer: rec.payer, network: rec.network, transaction: "", errorReason, errorMessage };
}

// The transaction whose transfer used this check, or null when there is none (cancelled). Throws when the chain can't be read.
async function usedByTransfer(rec: SettlementRecord, check: { nonce: Hex; validBefore: bigint }, deps: Deps, since?: number): Promise<Hex | null> {
  const wall = Math.floor(Date.now() / 1000);
  const until = check.validBefore < BigInt(wall) ? Number(check.validBefore) : wall;
  const look = () => deps.chain.findAuthorizationUsed(rec.asset, rec.payer, check.nonce, { since: (since ?? wall) - LOG_LOOKBACK_SECONDS, until });
  const hash = await look();
  if (hash) return hash;
  // The node that answers log searches may be a block behind the one that said "used": look once more before calling it cancelled.
  await new Promise((r) => setTimeout(r, deps.recoverPollMs ?? 2_000));
  return look();
}

// The transaction OUR wallet sent that used this check, or null (cancelled, or used by a transaction somebody else sent).
// Throws when the chain can't be read.
async function ownUse(rec: SettlementRecord, earlier: SettlementRecord, check: { nonce: Hex; validBefore: bigint }, deps: Deps): Promise<Hex | null> {
  const hash = await usedByTransfer(rec, check, deps, earlier.updatedAt);
  if (!hash) return null;
  const receipt = await deps.writer.waitForReceipt(rec.asset, hash, deps.receiptTimeoutMs ?? 30_000);
  if (!receipt) throw new Error("no receipt");
  return sentByUs(receipt, deps) ? hash : null;
}

// Success is only what one of our own wallets sent: such a transaction carries exactly one check, so its receipt says what became of that check.
function sentByUs(receipt: Receipt, deps: Deps): boolean {
  const ours = [deps.writer.address, ...(deps.tills?.addresses ?? [])].map((a) => getAddress(a));
  return !receipt.sender || ours.includes(getAddress(receipt.sender));
}

// Returns an error message if the request isn't a validly signed copy of the recorded check, otherwise null.
async function sameCheck(rec: SettlementRecord, req: FacilitatorRequest, deps: SettleDeps): Promise<string | null> {
  const r = req?.paymentRequirements;
  // The clock is pinned to the check's own validAfter: a check sent earlier may have expired since, which doesn't matter
  // here; what matters is the format, the terms and the signature.
  const validAfter = Number(req?.paymentPayload?.payload?.authorization?.validAfter ?? 0);
  const parsed = checkOffline(req, { networks: deps.networks, ...(deps.assets && { assets: deps.assets }), now: () => (Number.isSafeInteger(validAfter) ? validAfter : 0) });
  if (!parsed.ok) return `this check is already being settled; the request is invalid (${parsed.reason})`;
  if (await checkSignature(parsed)) return "this check is already being settled; the request's signature is invalid";
  const same =
    r.network === rec.network &&
    parsed.asset === getAddress(rec.asset) &&
    getAddress(r.payTo) === getAddress(rec.payTo) &&
    r.amount === rec.amount;
  return same ? null : "this check was already settled under different payment terms";
}

function duplicate(rec: SettlementRecord): SettleResponse {
  return {
    success: false,
    errorReason: ERR.duplicateSettlement,
    errorMessage: "this check was already settled for another request",
    payer: rec.payer,
    network: rec.network,
    transaction: rec.status === "submitting" ? "" : (rec.txHash ?? ""), // see "submitting" in reconcile
  };
}

async function finalize(rec: SettlementRecord, deps: Deps): Promise<SettleResponse> {
  const hash = rec.txHash as Hex; // on-chain records only ever hold a transaction hash
  let receipt: Receipt | null;
  try {
    receipt = await deps.writer.waitForReceipt(rec.asset, hash, deps.receiptTimeoutMs ?? 30_000);
  } catch {
    receipt = null;
  }

  if (!receipt) {
    // The transaction was sent but its result isn't known yet. The record stays "pending"; it's checked when asked again.
    return { success: false, errorReason: ERR.settlementPending, payer: rec.payer, network: rec.network, transaction: hash };
  }

  if (receipt.status !== "success") {
    const owner = rec.owner ?? deps.owner;
    try {
      deps.onReverted?.({ txHash: hash, payer: rec.payer, ...(owner !== undefined && { owner }), gasCostWei: receipt.gasCostWei ?? 0n });
    } catch {
      // bookkeeping: it never changes the answer
    }
    await deps.store.transition(rec.key, "pending", { status: "failed", errorReason: ERR.txFailed }, deps.owner, hash);
    return { success: false, errorReason: ERR.txFailed, payer: rec.payer, network: rec.network, transaction: hash };
  }

  // Even if the transaction succeeded, does the receipt contain exactly the money movement we expect? (from → to, exact amount)
  if (!pays(receipt, rec)) {
    await deps.store.transition(rec.key, "pending", { status: "failed", errorReason: ERR.transferEventMismatch }, deps.owner, hash);
    return { success: false, errorReason: ERR.transferEventMismatch, payer: rec.payer, network: rec.network, transaction: hash };
  }

  // Only the request that moves the record from "pending" to "success" reports success (see danger 1 above).
  if (!(await deps.store.transition(rec.key, "pending", { status: "success" }, deps.owner, hash))) return duplicate(rec);
  return successResponse(rec);
}

const pays = (receipt: Receipt, rec: SettlementRecord) =>
  receipt.transfers.some((t) => getAddress(t.from) === rec.payer && getAddress(t.to) === rec.payTo && t.value === BigInt(rec.amount));

function successResponse(rec: SettlementRecord): SettleResponse {
  return { success: true, payer: rec.payer, transaction: rec.txHash ?? "", network: rec.network, amount: rec.amount };
}
