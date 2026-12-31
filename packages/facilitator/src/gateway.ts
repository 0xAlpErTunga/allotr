// Circle Gateway payments: verify and settle without a transaction of our own (what Gateway is: @allotrxyz/shared gateway.ts).
//
// Circle checks the balance, takes the payment and writes it to the chain later in a batch. What stays our job:
//   - the terms and the signature, checked here first (verify.ts), so a bad request never reaches Circle;
//   - ONE delivery per payment: the same settlement record as for on-chain checks, only one request ever gets `success`;
//   - an unclear answer (timeout, 5xx) is never called "failed": Circle is asked for the transfer with this payer + nonce, and
//     the same payment is handed in again if it has none. That's safe to repeat: Circle takes a nonce once.

import { getAddress, isAddress, isHex, type Address } from "viem";
import {
  ERR, GatewayRequestError, type FacilitatorRequest, type GatewayTransfer, type SettleResponse, type VerifyResponse,
} from "@allotrxyz/shared";
import { checkOffline, checkSignature, type GatewayDeps, type Parsed, type VerifyDeps } from "./verify.ts";
import { isOthers, type Authorization, type SettlementRecord, type SettlementStore } from "./ports.ts";

export type GatewaySettleDeps = VerifyDeps & { gateway: GatewayDeps; store: SettlementStore; staleAfterSeconds?: number; owner?: string };

const SUBMITTING_STALE_SECONDS = 60;
// After this long past its validBefore a payment Circle doesn't know can't be taken any more.
const EXPIRY_MARGIN_SECONDS = 60;

/** Kept apart from on-chain checks (`payer:nonce`): the same nonce signed for USDC itself is a different payment. */
export const gatewaySettlementKey = (payer: string, nonce: string) => `gateway:${payer.toLowerCase()}:${nonce.toLowerCase()}`;

// Circle's reasons in our (the spec's) words; anything else is passed on as it is.
const REASONS: Record<string, string> = {
  invalid_signature: ERR.badSignature,
  insufficient_balance: ERR.insufficientFunds,
  nonce_already_used: ERR.nonceUsed,
  authorization_expired: ERR.validBefore,
  authorization_not_yet_valid: ERR.validAfter,
  address_mismatch: ERR.recipientMismatch,
  amount_mismatch: ERR.valueMismatch,
  unsupported_asset: ERR.assetNotAllowed,
  unsupported_network: ERR.invalidNetwork,
  invalid_payload: ERR.badEvmPayload,
};
const reasonOf = (r: string | undefined) => (r && Object.hasOwn(REASONS, r) ? REASONS[r]! : r && /^[a-z0-9_]{1,64}$/.test(r) ? r : ERR.unexpectedSettle);
const MESSAGES: Record<string, string> = {
  insufficient_balance: "the payer's Circle Gateway balance is too low (money in the wallet itself doesn't count; a deposit takes ~15 minutes to arrive)",
  authorization_validity_too_short: "a Circle Gateway signature must stay valid for at least 7 days",
};
const messageOf = (r: string | undefined) => (r && Object.hasOwn(MESSAGES, r) ? MESSAGES[r]! : `Circle Gateway refused the payment (${String(r ?? "no reason").slice(0, 64)})`);

/**
 * Called by verify() once the terms and the signature hold. An unreachable Circle throws: "can't tell", not "invalid".
 *
 * Circle's own check looks at neither the balance nor whether the nonce was used (tried on the main network, 2026-12-31: an empty wallet's
 * payment is "valid"); only its settle does, and by then the seller has done the work. So both are asked here, as for an ordinary payment.
 * When one of these two answers doesn't come, Circle's check stands and settling decides.
 */
export async function verifyGateway(req: FacilitatorRequest, gateway: GatewayDeps, auth: Authorization, store?: Pick<SettlementStore, "get">): Promise<VerifyResponse> {
  const payer = auth.from;
  const used: VerifyResponse = { isValid: false, invalidReason: ERR.nonceUsed, invalidMessage: "this payment was already settled", payer };
  const rec = await store?.get(gatewaySettlementKey(payer, auth.nonce));
  if (rec?.status === "success") return used;
  // Handed in before and undecided: its money may be gone from the balance already. /settle finds out how it ended.
  const open = rec?.status === "submitting" || rec?.status === "pending";
  try {
    const [v, balance, taken] = await Promise.all([
      gateway.api.verify(req.paymentPayload, req.paymentRequirements),
      open ? null : (gateway.balance?.(payer).catch(() => null) ?? null),
      open ? null : gateway.api.transferByNonce(req.paymentRequirements.network, payer, auth.nonce).catch(() => null),
    ]);
    if (!v.isValid) return { isValid: false, invalidReason: reasonOf(v.invalidReason), invalidMessage: messageOf(v.invalidReason), payer };
    if (taken) return used;
    if (balance !== null && balance < auth.value) return { isValid: false, invalidReason: ERR.insufficientFunds, invalidMessage: messageOf("insufficient_balance"), payer };
    return { isValid: true, payer };
  } catch (e) {
    if (e instanceof GatewayRequestError) return { isValid: false, invalidReason: ERR.badEvmPayload, invalidMessage: `Circle Gateway: ${e.message}`, payer };
    throw e;
  }
}

export async function settleGateway(req: FacilitatorRequest, deps: GatewaySettleDeps): Promise<SettleResponse> {
  const network = typeof req?.paymentRequirements?.network === "string" ? req.paymentRequirements.network : "";
  const auth = req?.paymentPayload?.payload?.authorization;
  const refuse = (errorReason: string, errorMessage: string, payer?: string): SettleResponse =>
    ({ success: false, network, transaction: "", errorReason, errorMessage, ...(payer ? { payer } : {}) });

  const key = isAddress(auth?.from ?? "") && typeof auth?.nonce === "string" && isHex(auth.nonce) ? gatewaySettlementKey(auth.from, auth.nonce) : undefined;
  const existing = key ? await deps.store.get(key) : undefined;
  const again = existing !== undefined && existing.status !== "failed";

  // For a payment we already know, time doesn't matter (it may have expired since); its terms and signature do.
  const validAfter = Number(auth?.validAfter ?? 0);
  const parsed = checkOffline(req, again ? { ...deps, now: () => (Number.isSafeInteger(validAfter) ? validAfter : 0) } : deps);
  const bad = parsed.ok ? await checkSignature(parsed) : parsed;
  if (!parsed.ok || bad || !key) {
    const f = bad ?? { reason: ERR.badEvmPayload, message: "malformed payment" };
    return again ? refuse(ERR.duplicateSettlement, `this payment is already being settled; the request is invalid (${f.reason})`, existing.payer) : refuse(f.reason, f.message, parsed.ok ? parsed.auth.from : undefined);
  }
  if (again) return resume(existing, req, parsed, deps);

  const record: SettlementRecord = {
    key, network, payer: parsed.auth.from, payTo: parsed.auth.to, asset: parsed.asset, amount: parsed.auth.value.toString(), status: "submitting",
    ...(deps.owner !== undefined && { owner: deps.owner }),
  };
  if (!(await deps.store.claim(record))) {
    const current = await deps.store.get(key);
    return current ? resume(current, req, parsed, deps) : refuse(ERR.settlementInProgress, "another request is settling this payment", record.payer);
  }
  return submit(record, req, parsed, deps, false);
}

/**
 * Hands the payment to Circle and saves the result. `retry`: an earlier attempt may have reached Circle, so a refusal can mean
 * our own payment went through; on a first attempt "nonce already used" means someone else settled it: no delivery here.
 */
async function submit(rec: SettlementRecord, req: FacilitatorRequest, parsed: Parsed, deps: GatewaySettleDeps, retry: boolean): Promise<SettleResponse> {
  let r: SettleResponse;
  try {
    r = await deps.gateway.api.settle(req.paymentPayload, req.paymentRequirements);
  } catch (e) {
    if (e instanceof GatewayRequestError) return failed(rec, ERR.badEvmPayload, `Circle Gateway: ${e.message}`, deps);
    // No clear answer. The record stays claimed; whether Circle took it is looked up now and whenever this payment is asked about again.
    await deps.store.transition(rec.key, rec.status, { status: "pending", errorMessage: `Circle's answer unknown: ${(e as Error).message}`.slice(0, 500) }, deps.owner);
    const t = await lookup(rec, parsed, deps);
    return t ? byTransfer({ ...rec, status: "pending" }, t, deps) : unknown(rec, CIRCLE_SILENT);
  }
  if (r.success) return succeed(rec, r.transaction, deps, undefined); // Circle takes a payment once: this answer is about this very request
  if (retry) {
    // Any refusal of a repeated payment may be the result of the first one having gone through ("nonce already used", or a
    // balance that is too low because it was taken): Circle's own record decides.
    let t: GatewayTransfer | null;
    try {
      t = await deps.gateway.api.transferByNonce(rec.network, rec.payer, parsed.auth.nonce);
    } catch {
      return unknown(rec, CIRCLE_SILENT);
    }
    if (t) return byTransfer(rec, t, deps);
    // No record (yet), but these two are exactly what a payment that did go through looks like: stay undecided. The next ask
    // looks again, and hands the payment in again if there still is none.
    if (r.errorReason === "nonce_already_used" || r.errorReason === "insufficient_balance") return unknown(rec);
  }
  return failed(rec, reasonOf(r.errorReason), messageOf(r.errorReason), deps);
}

/** A payment with a record: finished, being worked on right now, or left without a clear answer. */
async function resume(rec: SettlementRecord, req: FacilitatorRequest, parsed: Parsed, deps: GatewaySettleDeps): Promise<SettleResponse> {
  const base = { success: false as const, payer: rec.payer, network: rec.network };
  const same = parsed.asset === getAddress(rec.asset) && parsed.auth.to === getAddress(rec.payTo) && parsed.auth.value.toString() === rec.amount && req.paymentRequirements.network === rec.network;
  if (!same) return { ...base, transaction: "", errorReason: ERR.duplicateSettlement, errorMessage: "this payment was already settled under different terms" };
  if (rec.status === "success" || isOthers(rec, deps.owner)) return duplicate(rec);
  const wall = Math.floor(Date.now() / 1000);
  if (rec.status === "submitting" && wall - (rec.updatedAt ?? Infinity) < (deps.staleAfterSeconds ?? SUBMITTING_STALE_SECONDS)) return unknown(rec);

  let t: GatewayTransfer | null;
  try {
    t = await deps.gateway.api.transferByNonce(rec.network, rec.payer, parsed.auth.nonce);
  } catch {
    return unknown(rec, CIRCLE_SILENT);
  }
  if (t) return byTransfer(rec, t, deps);
  const nowS = Math.floor(deps.now ? deps.now() : Date.now() / 1000);
  if (BigInt(nowS) > parsed.auth.validBefore + BigInt(EXPIRY_MARGIN_SECONDS)) return failed(rec, ERR.validBefore, "the payment expired without being settled", deps);
  return submit(rec, req, parsed, deps, true);
}

// Best effort: a transfer Circle has for exactly this payment. One with other terms can't come from this signature; it's ignored.
async function lookup(rec: SettlementRecord, parsed: Parsed, deps: GatewaySettleDeps): Promise<GatewayTransfer | null> {
  return deps.gateway.api.transferByNonce(rec.network, rec.payer, parsed.auth.nonce).catch(() => null);
}

async function byTransfer(rec: SettlementRecord, t: GatewayTransfer, deps: GatewaySettleDeps): Promise<SettleResponse> {
  const matches = t.toAddress?.toLowerCase() === rec.payTo.toLowerCase() && String(t.amount) === rec.amount;
  if (!matches) return unknown(rec);
  if (t.status === "failed") return failed(rec, ERR.txFailed, "Circle Gateway couldn't settle the payment; the payer wasn't charged", deps);
  return succeed(rec, t.id, deps, deps.owner);
}

// Compare-and-set: whoever moves the record to its final state answers; everyone else gets "duplicate".
async function succeed(rec: SettlementRecord, id: string, deps: GatewaySettleDeps, owner: string | undefined): Promise<SettleResponse> {
  // Another request may have moved the record meanwhile (to "pending", or to "failed" on a refusal); Circle having the payment
  // outranks both, and still only one request gets to say so.
  let won = false;
  for (const from of ["submitting", "pending", "failed"] as const) won ||= await deps.store.transition(rec.key, from, { status: "success", txHash: id }, owner);
  if (!won) return duplicate({ ...rec, txHash: id });
  return { success: true, payer: rec.payer, transaction: id, network: rec.network, amount: rec.amount };
}

async function failed(rec: SettlementRecord, errorReason: string, errorMessage: string, deps: GatewaySettleDeps): Promise<SettleResponse> {
  await deps.store.transition(rec.key, rec.status, { status: "failed", errorReason, errorMessage }, deps.owner);
  return { success: false, payer: rec.payer, network: rec.network, transaction: "", errorReason, errorMessage };
}

/** How the message starts when Circle itself gave no answer; the other undecided cases (a repeat while the first is running) don't say this. */
export const CIRCLE_SILENT = "Circle Gateway gave no answer";
const unknown = (rec: SettlementRecord, why?: typeof CIRCLE_SILENT): SettleResponse => ({
  success: false, payer: rec.payer, network: rec.network, transaction: "",
  errorReason: ERR.settlementInProgress, errorMessage: `${why ? `${why}; ` : ""}the payment may have gone through; Circle's answer isn't known yet`,
});

const duplicate = (rec: SettlementRecord): SettleResponse => ({
  success: false, payer: rec.payer, network: rec.network, transaction: rec.txHash ?? "",
  errorReason: ERR.duplicateSettlement, errorMessage: "this payment was already settled for another request",
});
