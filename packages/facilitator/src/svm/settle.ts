// /settle for a Solana payment: sign, send, and find out what happened.
//
// Simpler than on Base, because our signature IS the transaction id: it's known before anything is sent, and the same bytes can
// be sent any number of times (the chain takes a signature once). So:
//
//   1. ONE DELIVERY: a payment is known by the hash of its message. One request claims it, and one request ever gets `success`:
//      the one that moves the record there (compare-and-set). All others get `duplicate_settlement`.
//   2. DURABLE BEFORE THE BROADCAST: signature, signed bytes and the height after which they're worthless are on disk before the
//      first byte goes out. Whatever crashes after that, the record alone is enough to finish. Before that nothing has been
//      sent, so a request that dies leaves nothing behind but a claim that can be taken over.
//   3. NEVER CALLED FAILED TOO EARLY: "failed" (the buyer wasn't charged) needs one of two proofs: the transaction is final with
//      an error; or the final height has passed the last block it could be in AND a node whose history reaches that far doesn't
//      know it. One node's "never heard of it" proves nothing. Until then the answer is `settlement_pending` with the signature.
//   4. OUR SIGNATURE goes only on bytes that passed every check in verify.ts, and leaves this file only towards the chain.

import { ERR, SVM_ERR, type FacilitatorRequest, type SettleResponse } from "@allotrxyz/shared";
import { base58Encode, base64ToBytes, bytesToBase64, encodeSigned } from "@allotrxyz/svm";
import { HEIGHT_MARGIN, SUBMITTING_STALE_SECONDS, checkSvmChain, checkSvmPayment, reusable, type SvmPayment, type SvmVerifyDeps } from "./verify.ts";
import type { SvmReader, SvmSettlementRecord, SvmSettlementStore, SvmWriter } from "./ports.ts";

export type SvmSettleDeps = SvmVerifyDeps & {
  writer: SvmWriter;
  store: SvmSettlementStore;
  /** How long one request waits for the outcome (default 30 s, about as long as a payment lives). */
  confirmTimeoutMs?: number;
  /** Between two looks; the bytes are sent again each time (default 1 s). */
  pollMs?: number;
};

/** A blockhash is good for this many blocks. */
const BLOCKHASH_LIFE = 150n;
// Expiry is checked only on every n-th look: it can't have happened yet right after sending.
const EXPIRY_EVERY = 5;

export async function settleSvm(req: FacilitatorRequest, deps: SvmSettleDeps): Promise<SettleResponse> {
  const network = deps.network.caip2;
  const refuse = (errorReason: string, errorMessage: string, payer?: string): SettleResponse => ({ success: false, network, transaction: "", errorReason, errorMessage, ...(payer && { payer }) });
  const UNREADABLE = "the chain can't be read right now; nothing was sent, the payment can be tried again";

  // The request must carry the whole valid payment, even for one we already know: nobody learns a result by guessing.
  const p = await checkSvmPayment(req, deps);
  if (!p.ok) return refuse(p.reason, p.message, p.payer);

  const terms = { key: p.key, network, payer: p.payer, payTo: p.payTo, asset: deps.network.usdc.mint, amount: p.amount.toString() };
  const claim = await deps.store.claim(terms, deps.staleAfterSeconds ?? SUBMITTING_STALE_SECONDS);
  if (claim === null) {
    const rec = await deps.store.get(p.key);
    return rec ? resume(rec, deps) : refuse(ERR.settlementInProgress, "another request is settling this payment", p.payer);
  }

  // Claimed, nothing signed yet. Any way out from here gives the claim back.
  let rec: SvmSettlementRecord | undefined;
  try {
    let checked: Awaited<ReturnType<typeof checkSvmChain>>;
    try {
      checked = await checkSvmChain(p, deps, claim);
    } catch {
      return refuse(ERR.unexpectedSettle, UNREADABLE, p.payer);
    }
    if (!checked.ok) return refuse(checked.reason, checked.message, p.payer);

    const signed = await sign(p, checked.at, deps);
    if (!(await deps.store.sent(p.key, claim, signed))) {
      // This request was so slow that another one took the payment over. Our signature was never used.
      const now = await deps.store.get(p.key);
      return now ? resume(now, deps) : refuse(ERR.settlementInProgress, "another request is settling this payment", p.payer);
    }
    rec = { ...terms, ...signed, status: "pending", claim, updatedAt: 0 };
  } finally {
    // A failure to give it back is harmless: the claim can be taken over after a minute. (If `sent` threw after writing, the
    // record is "pending": release leaves it alone, and it's followed up like after a crash.)
    if (!rec) await deps.store.release(p.key, claim).catch(() => {});
  }
  return answer(rec, await follow(rec, deps, deps.confirmTimeoutMs ?? 30_000, true), deps);
}

async function sign(p: SvmPayment, at: { height: bigint; slot: bigint }, deps: SvmSettleDeps) {
  const ours = await deps.writer.sign(p.tx.message);
  if (ours.length !== 64) throw new Error("the signer didn't return an ed25519 signature");
  return {
    signature: base58Encode(ours),
    rawTransaction: bytesToBase64(encodeSigned([ours, p.tx.signatures[1]!], p.tx.message)),
    signedAtSlot: at.slot,
    expiresAtHeight: at.height + BLOCKHASH_LIFE,
  };
}

/** For a payment that already has a record. */
async function resume(rec: SvmSettlementRecord, deps: SvmSettleDeps): Promise<SettleResponse> {
  if (rec.status === "success") return duplicate(rec);
  if (rec.status === "failed") return { ...base(rec), errorReason: rec.errorReason ?? SVM_ERR.txFailed, ...(rec.errorMessage && { errorMessage: rec.errorMessage }) };
  if (rec.status === "submitting") return { ...base(rec), errorReason: ERR.settlementInProgress, errorMessage: "another request is settling this payment" };
  if (rec.status === "landed") return answer(rec, { kind: "landed" }, deps);
  return answer(rec, await follow(rec, deps, deps.confirmTimeoutMs ?? 30_000, false), deps);
}

type Outcome = { kind: "landed" } | { kind: "failed"; reason: string; message: string } | { kind: "unknown" };

/** Sends the recorded bytes and watches until the outcome is certain or the time is up. Changes no record. */
async function follow(rec: SvmSettlementRecord, deps: SvmSettleDeps, waitMs: number, fresh: boolean): Promise<Outcome> {
  const { chain, writer } = deps;
  const signature = rec.signature!;
  const wire = base64ToBytes(rec.rawTransaction)!;
  const poll = deps.pollMs ?? 1_000;
  const deadline = Date.now() + waitMs;
  let seen = false;
  const look = async (expiry: boolean): Promise<Outcome | null> => {
    const s = await chain.status(signature).catch(() => null);
    seen = s !== null;
    if (s?.level === "finalized") return outcome(s);
    return expiry ? expired(rec, chain) : null;
  };
  if (!fresh) {
    const o = await look(true);
    if (o) return o;
  }
  for (let i = 1; ; i++) {
    // A send that errors may still have arrived, and one that didn't may be lost: only the chain's answer counts.
    if (!seen) await writer.send(wire).catch(() => {});
    if (Date.now() >= deadline) return { kind: "unknown" };
    await new Promise((r) => setTimeout(r, i === 1 ? Math.min(poll, 400) : poll));
    const o = await look(i % EXPIRY_EVERY === 0);
    if (o) return o;
  }
}

const outcome = (s: { error?: string }): Outcome =>
  s.error === undefined ? { kind: "landed" } : { kind: "failed", reason: SVM_ERR.txFailed, message: `the transaction failed on-chain (${s.error}); the payer wasn't charged` };

/** The second proof of point 3. Any doubt, or any error, is null: not known yet. */
async function expired(rec: SvmSettlementRecord, chain: SvmReader): Promise<Outcome | null> {
  try {
    const f = await chain.finalized();
    if (f.height <= rec.expiresAtHeight! + HEIGHT_MARGIN) return null;
    const s = await chain.finalStatus(rec.signature!, rec.signedAtSlot!, f.slot);
    return s ? outcome(s) : { kind: "failed", reason: SVM_ERR.blockhashExpired, message: "the payment expired without landing; the payer wasn't charged" };
  } catch {
    return null;
  }
}

/** Turns an outcome into the record's final state and this request's answer. Only the request that moves the record gets success. */
async function answer(rec: SvmSettlementRecord, o: Outcome, deps: SvmSettleDeps): Promise<SettleResponse> {
  if (o.kind === "unknown") return { ...base(rec), errorReason: ERR.settlementPending, errorMessage: "the transaction was sent; its outcome isn't known yet" };
  if (o.kind === "failed") {
    await deps.store.transition(rec.key, "pending", { status: "failed", errorReason: o.reason, errorMessage: o.message });
    return { ...base(rec), errorReason: o.reason, errorMessage: o.message };
  }
  const won = (await deps.store.transition(rec.key, "pending", { status: "success" })) || (await deps.store.transition(rec.key, "landed", { status: "success" }));
  return won ? { success: true, payer: rec.payer, transaction: rec.signature!, network: rec.network, amount: rec.amount } : duplicate(rec);
}

const base = (rec: SvmSettlementRecord) => ({ success: false as const, payer: rec.payer, network: rec.network, transaction: rec.signature ?? "" });
const duplicate = (rec: SvmSettlementRecord): SettleResponse => ({ ...base(rec), errorReason: ERR.duplicateSettlement, errorMessage: "this payment was already settled for another request" });

/**
 * Finishes payments no request is waiting for: after a restart (call it once at startup) and now and then (a request gave up
 * before the outcome was known). One that landed becomes "landed", not "success": no seller has been told, so the seller's next
 * /settle for it gets the success. Returns what became of them.
 */
export async function resumePendingSvm(deps: SvmSettleDeps, waitMs = 0): Promise<{ landed: SvmSettlementRecord[]; failed: number; open: number }> {
  const out = { landed: [] as SvmSettlementRecord[], failed: 0, open: 0 };
  await Promise.all(
    (await deps.store.open()).map(async (rec) => {
      if (rec.status === "submitting") {
        if (reusable(rec, deps)) await deps.store.release(rec.key, rec.claim); // nothing was signed
        return;
      }
      const o = await follow(rec, deps, waitMs, false);
      if (o.kind === "unknown") out.open++;
      else if (o.kind === "landed") {
        if (await deps.store.transition(rec.key, "pending", { status: "landed" })) out.landed.push({ ...rec, status: "landed" });
      } else if (await deps.store.transition(rec.key, "pending", { status: "failed", errorReason: o.reason, errorMessage: o.message })) out.failed++;
    }),
  );
  return out;
}
