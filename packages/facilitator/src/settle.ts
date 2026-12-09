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
//        record from "pending" to "success" (atomic compare-and-set), it gets the final success. We can't tell callers
//        apart, so a different request carrying the same check could win that step instead; either way exactly one
//        request gets success, which is the property that matters.
//
//   3. NONCE COLLISION: the facilitator's relayer wallet also uses the next nonce for every transaction
//      (this is the wallet's own transaction counter, separate from the nonce in the agent's check). If two
//      settlements get the same nonce at once, one of them drops.
//      → Sending is serialized with a queue (mutex). Waiting for the receipt isn't part of the queue,
//        so parallel settlements are still fast.

import { getAddress, isAddress, isHex, type Hex } from "viem";
import { ERR, type FacilitatorRequest, type SettleResponse } from "@allotrxyz/shared";
import { checkOffline, checkSignature, verify, type VerifyDeps } from "./verify.ts";
import { settlementKey, type ChainWriter, type Receipt, type SettlementRecord, type SettlementStore } from "./ports.ts";

export type SettleDeps = VerifyDeps & {
  writer: ChainWriter;
  store: SettlementStore;
  receiptTimeoutMs?: number; // default 30 s
};

// The simplest mutex: each job is appended to a Promise chain that waits for the previous one to finish.
export class SendQueue {
  #tail: Promise<unknown> = Promise.resolve();
  /**
   * Money already promised per (payer, asset): transfers sent but not yet settled. Checks from one payer arriving together
   * each pass verification against the same on-chain balance; without this, all would be sent with the fixed gas limit and
   * all but the first would revert on-chain, burning our gas with no fee. A pending transaction isn't in `balanceOf` yet.
   */
  readonly inFlight = new Map<string, { nonce: Hex; value: bigint; validBefore: bigint }[]>();
  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(task, task);
    this.#tail = result.catch(() => {});
    return result;
  }
}

const defaultQueue = new SendQueue();

export async function settle(req: FacilitatorRequest, deps: SettleDeps, queue = defaultQueue): Promise<SettleResponse> {
  const network = typeof req?.paymentRequirements?.network === "string" ? req.paymentRequirements.network : "";
  const auth = req?.paymentPayload?.payload?.authorization;
  const base = { network, transaction: "" };

  // ── 1. Has this check been seen before? ────────────────────────────────
  // Only well-formed fields make a key (verify rejects the rest right after)
  const key = isAddress(auth?.from ?? "") && typeof auth?.nonce === "string" && isHex(auth.nonce) ? settlementKey(auth!.from, auth!.nonce) : undefined;
  if (key) {
    const existing = await deps.store.get(key);
    if (existing && existing.status !== "failed") return reconcile(existing, req, deps);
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
  };

  // ── 3. Claim the check (atomic) ─────────────────────────────────────────
  if (!(await deps.store.claim(record))) {
    const current = await deps.store.get(key);
    if (current) return reconcile(current, req, deps);
    return { ...base, success: false, errorReason: ERR.settlementInProgress, payer: record.payer };
  }

  // ── 4. Send the transaction (serialized) ────────────────────────────────
  // Inside the queue: the payer's balance must cover this check on top of their checks sent but not yet mined.
  const flightKey = `${record.payer}|${record.asset}`.toLowerCase();
  const value = BigInt(auth.value);
  const mine = { nonce: auth.nonce as Hex, value, validBefore: BigInt(auth.validBefore) };
  let reserved = false;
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
        if ((await deps.chain.balanceOf(record.asset, record.payer)) < promised + value)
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
      const message = (e as { shortMessage?: string }).shortMessage ?? (e as Error).message;
      // The balance may have dropped between verification and sending (e.g. another concurrent check from the same payer
      // was settled first): recognize it from the token contract's revert message and report the right code.
      const reason = /exceeds balance|insufficient (funds|balance)/i.test(message) ? ERR.insufficientFunds : ERR.unexpectedSettle;
      await deps.store.update(key, { status: "failed", errorReason: reason, errorMessage: message });
      return { ...base, success: false, errorReason: reason, errorMessage: message, payer: record.payer };
    }
    await deps.store.update(key, { status: "pending", txHash: hash });

    // ── 5. Wait for the receipt and save the result ─────────────────────────
    const out = await finalize({ ...record, status: "pending", txHash: hash }, deps);
    // Still unknown after the receipt timeout: it stays promised until its nonce shows up as used (or it expires), so a
    // later check from this payer isn't sent against money that's about to leave.
    if (out.errorReason === ERR.settlementPending) reserved = false;
    return out;
  } finally {
    unreserve(); // a database error included: nothing stays reserved by mistake
  }
}

// For a check that already has a record (claimed by another request, or by this caller earlier).
async function reconcile(rec: SettlementRecord, req: FacilitatorRequest, deps: SettleDeps): Promise<SettleResponse> {
  const base = { payer: rec.payer, network: rec.network };
  // The full verification was skipped (the check may be in flight or already used on-chain), so at least make sure this
  // request carries the payer's real signature and asks for exactly the recorded terms. Otherwise anyone who knows a
  // payer + nonce could probe its status or, on a pending record, collect the success meant for the real request.
  const mismatch = await sameCheck(rec, req, deps);
  if (mismatch)
    return { ...base, transaction: "", success: false, errorReason: ERR.duplicateSettlement, errorMessage: mismatch };

  if (rec.status === "success") return duplicate(rec);
  if (rec.status === "pending" && rec.txHash) return finalize(rec, deps);
  // "submitting": another request is about to send it right now.
  return { ...base, success: false, errorReason: ERR.settlementInProgress, transaction: rec.txHash ?? "" };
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

async function finalize(rec: SettlementRecord, deps: SettleDeps): Promise<SettleResponse> {
  const hash = rec.txHash!;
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
    await deps.store.transition(rec.key, "pending", { status: "failed", errorReason: ERR.txFailed });
    return { success: false, errorReason: ERR.txFailed, payer: rec.payer, network: rec.network, transaction: hash };
  }

  // Even if the transaction succeeded, does the receipt contain exactly the money movement we expect? (from → to, exact amount)
  const moved = receipt.transfers.some(
    (t) => getAddress(t.from) === rec.payer && getAddress(t.to) === rec.payTo && t.value === BigInt(rec.amount),
  );
  if (!moved) {
    await deps.store.transition(rec.key, "pending", { status: "failed", errorReason: ERR.transferEventMismatch });
    return { success: false, errorReason: ERR.transferEventMismatch, payer: rec.payer, network: rec.network, transaction: hash };
  }

  // Only the request that moves the record from "pending" to "success" reports success (see danger 1 above).
  if (!(await deps.store.transition(rec.key, "pending", { status: "success" }))) return duplicate(rec);
  return successResponse(rec);
}

function successResponse(rec: SettlementRecord): SettleResponse {
  return { success: true, payer: rec.payer, transaction: rec.txHash ?? "", network: rec.network, amount: rec.amount };
}
