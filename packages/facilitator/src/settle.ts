// /settle: take the check to the chain and move the money from the agent to the seller.
//
// A real transaction is sent and gas is paid here. We guard against three dangers:
//
//   1. DOUBLE SUBMISSION: the server may send the same /settle request twice because of a network error.
//      → For every check (payer + nonce) a record is "claimed" in the database. The second request
//        sees the record and returns the first one's result instead of sending a new transaction. (idempotency)
//      (The chain would reject the second transaction anyway, but we'd have burned gas for nothing and
//       returned a confusing error.)
//
//   2. HALF-FINISHED TRANSACTION: the transaction was sent but the RPC dropped or timed out while waiting for the receipt.
//      → The transaction hash is saved and "settlement_pending" is returned. If the same check comes again,
//        no new transaction is sent; the receipt of the saved hash is checked.
//
//   3. NONCE COLLISION: the facilitator's relayer wallet also uses the next nonce for every transaction
//      (this is the wallet's own transaction counter, separate from the nonce in the agent's check). If two
//      settlements get the same nonce at once, one of them drops.
//      → Sending is serialized with a queue (mutex). Waiting for the receipt isn't part of the queue,
//        so parallel settlements are still fast.

import { getAddress, type Hex } from "viem";
import { ERR, type FacilitatorRequest, type SettleResponse } from "@allotr/shared";
import { verify, type VerifyDeps } from "./verify.ts";
import { settlementKey, type ChainWriter, type Receipt, type SettlementRecord, type SettlementStore } from "./ports.ts";

export type SettleDeps = VerifyDeps & {
  writer: ChainWriter;
  store: SettlementStore;
  receiptTimeoutMs?: number; // default 30 s
};

// The simplest mutex: each job is appended to a Promise chain that waits for the previous one to finish.
export class SendQueue {
  #tail: Promise<unknown> = Promise.resolve();
  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(task, task);
    this.#tail = result.catch(() => {});
    return result;
  }
}

const defaultQueue = new SendQueue();

export async function settle(req: FacilitatorRequest, deps: SettleDeps, queue = defaultQueue): Promise<SettleResponse> {
  const network = req?.paymentRequirements?.network ?? "";
  const auth = req?.paymentPayload?.payload?.authorization;
  const base = { network, transaction: "" };

  // ── 1. Has this check been seen before? ────────────────────────────────
  const key = auth?.from && auth?.nonce ? settlementKey(auth.from, auth.nonce) : undefined;
  if (key) {
    const existing = await deps.store.get(key);
    if (existing && existing.status !== "failed") return reconcile(existing, deps);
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
    if (current) return reconcile(current, deps);
    return { ...base, success: false, errorReason: ERR.settlementInProgress, payer: record.payer };
  }

  // ── 4. Send the transaction (serialized) ────────────────────────────────
  let hash: Hex;
  try {
    hash = await queue.run(() =>
      deps.writer.sendTransfer(record.asset, {
        from: record.payer,
        to: record.payTo,
        value: BigInt(auth.value),
        validAfter: BigInt(auth.validAfter),
        validBefore: BigInt(auth.validBefore),
        nonce: auth.nonce,
      }, req.paymentPayload.payload.signature),
    );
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
  return finalize({ ...record, status: "pending", txHash: hash }, deps);
}

// For a check that already has a record: return the result if it's known, check the receipt if the transaction is in flight.
async function reconcile(rec: SettlementRecord, deps: SettleDeps): Promise<SettleResponse> {
  if (rec.status === "success") return successResponse(rec);
  if (rec.status === "pending" && rec.txHash) return finalize(rec, deps);
  // "submitting": another request is about to send it right now.
  return { success: false, errorReason: ERR.settlementInProgress, payer: rec.payer, network: rec.network, transaction: rec.txHash ?? "" };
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
    await deps.store.update(rec.key, { status: "failed", errorReason: ERR.txFailed });
    return { success: false, errorReason: ERR.txFailed, payer: rec.payer, network: rec.network, transaction: hash };
  }

  // Even if the transaction succeeded, does the receipt contain exactly the money movement we expect? (from → to, exact amount)
  const moved = receipt.transfers.some(
    (t) => getAddress(t.from) === rec.payer && getAddress(t.to) === rec.payTo && t.value === BigInt(rec.amount),
  );
  if (!moved) {
    await deps.store.update(rec.key, { status: "failed", errorReason: ERR.transferEventMismatch });
    return { success: false, errorReason: ERR.transferEventMismatch, payer: rec.payer, network: rec.network, transaction: hash };
  }

  await deps.store.update(rec.key, { status: "success" });
  return successResponse(rec);
}

function successResponse(rec: SettlementRecord): SettleResponse {
  return { success: true, payer: rec.payer, transaction: rec.txHash ?? "", network: rec.network, amount: rec.amount };
}
