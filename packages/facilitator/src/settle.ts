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
//      → Only an error that is sure to have happened before the broadcast marks the record "failed". Otherwise the record
//        stays claimed without a hash and the chain decides: once the token says the nonce is used, the transaction is found
//        through the token's AuthorizationUsed(payer, nonce) log and checked like any other (a used nonce alone proves
//        nothing: cancelAuthorization uses it too); if the nonce is unused after the check has expired, nothing can move
//        any more and the record becomes "failed". Until one of the two, the answer is "settlement_in_progress": the spec
//        requires a transaction hash with "settlement_pending", and there is none to give.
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

import { getAddress, isAddress, isHex, type Hex } from "viem";
import { ERR, failedBeforeBroadcast, isGatewayRequirement, outOfGasFunds, type FacilitatorRequest, type SettleResponse } from "@allotrxyz/shared";
import { checkOffline, checkSignature, verify, type VerifyDeps } from "./verify.ts";
import { settleGateway } from "./gateway.ts";
import { isOthers, settlementKey, type ChainWriter, type Receipt, type RevertedSettlement, type SettlementRecord, type SettlementStore } from "./ports.ts";

export type SettleDeps = VerifyDeps & {
  writer: ChainWriter;
  store: SettlementStore;
  receiptTimeoutMs?: number; // default 30 s
  staleAfterSeconds?: number; // a "submitting" record untouched for this long is looked up on-chain (default 60)
  recoverPollMs?: number; // how often the chain is asked while waiting for a send with an unknown outcome (default 2 s)
  onReverted?: (r: RevertedSettlement) => void; // a transaction of ours reverted; may be told about the same one more than once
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
class CheckUsed extends Error {}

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
    return { ...base, success: false, errorReason: v.invalidReason, errorMessage: v.invalidMessage, payer: v.payer };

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
  try {
    let hash: Hex;
    try {
      hash = await queue.run(async () => {
        // Always re-read the balance here: verification ran before this check waited in the queue, and another check from the
        // same payer may have been mined meanwhile. A check already mined (its nonce used) is in the balance, so it no longer
        // counts as promised. The nonce state is read BEFORE the balance: a check mined between the two reads is then counted
        // twice (a cautious refusal), never zero times (a send that would revert and burn gas).
        // A check past its validBefore can't be mined any more: it no longer holds money back.
        const nowS = BigInt(Math.floor(deps.now ? deps.now() : Date.now() / 1000));
        const flying = (queue.inFlight.get(flightKey) ?? []).filter((x) => x.validBefore > nowS);
        const used = await Promise.all(flying.map((x) => deps.chain.authorizationState(record.asset, record.payer, x.nonce)));
        const still = flying.filter((_, i) => !used[i]);
        const promised = still.reduce((sum, x) => sum + x.value, 0n);
        // This check's own nonce is read together with the balance, so it costs no extra round trip. If either read fails, nothing
        // is sent and the record becomes "failed": the same check can be handed in again.
        const [usedMeanwhile, balance] = await Promise.all([
          deps.chain.authorizationState(record.asset, record.payer, mine.nonce),
          deps.chain.balanceOf(record.asset, record.payer),
        ]);
        if (usedMeanwhile) throw new CheckUsed();
        if (balance < promised + value)
          throw new Error(promised > 0n ? "transfer amount exceeds balance (other checks from this payer are being settled)" : "transfer amount exceeds balance");
        queue.inFlight.set(flightKey, [...still, mine]); // mined and expired ones are dropped here
        reserved = true;
        return deps.writer.sendTransfer(record.asset, {
          from: record.payer,
          to: record.payTo,
          value,
          validAfter: BigInt(auth.validAfter),
          validBefore: BigInt(auth.validBefore),
          nonce: auth.nonce,
        }, req.paymentPayload.payload.signature);
      });
    } catch (e) {
      if (e instanceof CheckUsed) return await usedWhileWaiting(record, earlier, mine, req, deps, queue);
      // Our own wallet has no ETH for the gas. The payment is fine: say so, instead of blaming the payer's balance.
      const noGas = reserved && outOfGasFunds(e);
      const message = noGas
        ? "the facilitator's wallet can't pay the gas right now; the payment itself is valid, try again later without signing a new one"
        : ((e as { shortMessage?: string }).shortMessage ?? (e as Error).message);
      // The balance may have dropped between verification and sending (e.g. another concurrent check from the same payer
      // was settled first): recognize it from the token contract's revert message and report the right code.
      const balance = !noGas && /exceeds balance|insufficient (funds|balance)/i.test(message);
      const reason = noGas ? ERR.facilitatorNoGas : balance ? ERR.insufficientFunds : ERR.unexpectedSettle;
      // "failed" (the check may be claimed again) only when the transaction surely never reached the network: our own balance
      // refusal above (nothing reserved yet), or an error known to come before the broadcast.
      if (!reserved || noGas || balance || failedBeforeBroadcast(e)) {
        await deps.store.update(key, { status: "failed", errorReason: reason, errorMessage: message });
        return { ...base, success: false, errorReason: reason, errorMessage: message, payer: record.payer };
      }
      // Anything else may have happened after the node accepted it. The record stays claimed, the money stays promised, and
      // the chain is asked for a while whether the check was used (most such transactions are mined within seconds).
      hold();
      await deps.store.transition(key, "submitting", { status: "pending", errorMessage: `send outcome unknown: ${message}`.slice(0, 500) }, owner);
      const out = await recover({ ...record, status: "pending" }, mine, deps, deps.receiptTimeoutMs ?? 30_000);
      if (!undecided(out)) queue.forget(flightKey, mine.nonce);
      return out;
    }
    // Compare-and-set, not a plain write: if this request took so long that another one already looked the check up on-chain
    // and moved the record on, the record keeps what was found there (a finished one could report success a second time, and
    // the transaction that used the nonce isn't replaced by one that can only fail).
    await deps.store.transition(key, "submitting", { status: "pending", txHash: hash }, owner);

    // ── 5. Wait for the receipt and save the result ─────────────────────────
    const out = await finalize({ ...record, status: "pending", txHash: hash }, deps);
    if (out.errorReason === ERR.settlementPending) hold(); // still unknown after the receipt timeout
    return out;
  } finally {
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
  if (rec.status === "pending" && rec.txHash) out = await finalize(rec, deps);
  // No hash: the send's outcome was never learned, or the record was left "submitting" by a request that is long gone.
  else if (rec.status === "pending" || Math.floor(Date.now() / 1000) - (rec.updatedAt ?? Infinity) >= (deps.staleAfterSeconds ?? SUBMITTING_STALE_SECONDS))
    out = await recover(rec, check, deps, 0);
  if (out) {
    // Settled or failed for good: it no longer holds the payer's money back, unless the check is on its way again by now.
    if (!undecided(out) && !["submitting", "pending"].includes((await deps.store.get(rec.key))?.status ?? "")) queue.forget(flightKeyOf(rec.payer, rec.asset), check.nonce);
    return out;
  }
  // "submitting": another request is about to send it right now.
  return { ...base, success: false, errorReason: ERR.settlementInProgress, transaction: rec.txHash ?? "" };
}

// A claimed check without a transaction hash: ask the chain what became of it (see 2b at the top). `waitMs`: keep asking for
// this long before answering "still unknown" (0 = one look).
async function recover(rec: SettlementRecord, check: { nonce: Hex; validBefore: bigint }, deps: Deps, waitMs: number): Promise<SettleResponse> {
  const base = { success: false as const, payer: rec.payer, network: rec.network, transaction: "" };
  const unknown = (errorMessage: string): SettleResponse => ({ ...base, errorReason: ERR.settlementInProgress, errorMessage });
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
  // The record moved on without this request (a copy of the check was looked up on-chain meanwhile): its state decides.
  const movedOn = async (): Promise<SettleResponse> => {
    const current = await deps.store.get(rec.key);
    return current && current.status !== "failed" ? reconcile(current, req, deps, queue) : { ...base, errorReason: ERR.nonceUsed, errorMessage: "this check (nonce) has already been used" };
  };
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
  if (!(await deps.store.transition(rec.key, "submitting", { status: "failed", errorReason: ERR.nonceUsed, errorMessage }, deps.owner))) return movedOn();
  return { ...base, errorReason: ERR.nonceUsed, errorMessage };
}

// The transaction OUR wallet sent that used this check, or null (cancelled, or used by a transaction somebody else sent).
// Throws when the chain can't be read.
async function ownUse(rec: SettlementRecord, earlier: SettlementRecord, check: Flight, deps: Deps): Promise<Hex | null> {
  const wall = Math.floor(Date.now() / 1000);
  const until = check.validBefore < BigInt(wall) ? Number(check.validBefore) : wall;
  const look = () => deps.chain.findAuthorizationUsed(rec.asset, rec.payer, check.nonce, { since: (earlier.updatedAt ?? wall) - LOG_LOOKBACK_SECONDS, until });
  let hash = await look();
  if (!hash) {
    // The node that answers log searches may be a block behind the one that said "used": look once more before calling it cancelled.
    await new Promise((r) => setTimeout(r, deps.recoverPollMs ?? 2_000));
    hash = await look();
  }
  if (!hash) return null;
  const receipt = await deps.writer.waitForReceipt(rec.asset, hash, deps.receiptTimeoutMs ?? 30_000);
  if (!receipt) throw new Error("no receipt");
  return receipt.sender && getAddress(receipt.sender) !== getAddress(deps.writer.address) ? null : hash;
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
    transaction: rec.txHash ?? "",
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
  const moved = receipt.transfers.some(
    (t) => getAddress(t.from) === rec.payer && getAddress(t.to) === rec.payTo && t.value === BigInt(rec.amount),
  );
  if (!moved) {
    await deps.store.transition(rec.key, "pending", { status: "failed", errorReason: ERR.transferEventMismatch }, deps.owner, hash);
    return { success: false, errorReason: ERR.transferEventMismatch, payer: rec.payer, network: rec.network, transaction: hash };
  }

  // Only the request that moves the record from "pending" to "success" reports success (see danger 1 above).
  if (!(await deps.store.transition(rec.key, "pending", { status: "success" }, deps.owner, hash))) return duplicate(rec);
  return successResponse(rec);
}

function successResponse(rec: SettlementRecord): SettleResponse {
  return { success: true, payer: rec.payer, transaction: rec.txHash ?? "", network: rec.network, amount: rec.amount };
}
