// /verify for a Solana payment: may our fee payer sign this transaction?
//
// The buyer hands in a whole transaction that only lacks the fee payer's signature. That signature would authorize ANYTHING in
// it that names our wallet, so the question isn't "does it pay the seller" alone but "is it nothing else than that":
//   A. Terms          (free)
//   B. The bytes      (one well-formed transaction, two signers, only known instructions, our wallet in none of them)
//   C. The payment    (one USDC transfer of exactly the price from the buyer's own account to the seller's)
//   D. The buyer's signature
//   E. The chain      (accounts, balance, blockhash, simulation)
// Stops at the first failed check. The rules are the spec's "Path 1" (scheme_exact_svm.md), stricter where marked "(ours)".
// Not supported: smart wallets (Path 2), address lookup tables, split payments, creating the seller's token account.

import { ERR, SVM_ERR, X402_VERSION, isSupportedFlow, type ExactSvmPayload, type FacilitatorRequest, type SvmNetworkInfo, type VerifyResponse, type SolAddress } from "@allotrxyz/shared";
import {
  MAX_MEMO_BYTES, SvmDecodeError, base64ToBytes, decodeTransaction, isSolAddress, messageHash, parseInstruction, sameBytes, tokenAccountOf, verifySignature,
  type DecodedTransaction, type ParsedInstruction,
} from "@allotrxyz/svm";
import type { SvmReader, SvmSettlementRecord, SvmSettlementStore, SvmWriter } from "./ports.ts";

export type SvmLimits = {
  /** Compute units a payment may ask for, and the priority fee per unit in micro-lamports. Together: at most 6,000 lamports. */
  maxComputeUnits: number;
  maxComputeUnitPrice: bigint;
};
export const DEFAULT_SVM_LIMITS: SvmLimits = { maxComputeUnits: 60_000, maxComputeUnitPrice: 100_000n };

export type SvmVerifyDeps = {
  network: SvmNetworkInfo;
  chain: SvmReader;
  writer: Pick<SvmWriter, "address">;
  store: Pick<SvmSettlementStore, "get" | "open" | "onChainFailures">;
  limits?: SvmLimits;
  /** Our other Solana wallets: none of them may be the buyer or the seller (the fee payer always counts). */
  ownWallets?: SolAddress[];
  /** True for a wallet that may not be served. A rejection means "can't tell": nothing is settled then. */
  sanctioned?: (address: SolAddress) => Promise<boolean>;
  now?: () => number; // unix seconds
  /** How long a "submitting" record counts as alive (default 60 s). */
  staleAfterSeconds?: number;
};

export const SUBMITTING_STALE_SECONDS = 60;
// Two nodes can be on different forks for a moment, where the same slot has a slightly different height.
export const HEIGHT_MARGIN = 10n;
export const nowOf = (deps: Pick<SvmVerifyDeps, "now">) => Math.floor(deps.now ? deps.now() : Date.now() / 1000);

export type SvmFail = { ok: false; reason: string; message: string; payer?: SolAddress };
export type SvmPayment = {
  ok: true;
  /** `svm:<network>:<sha-256 of the message>`. Not the transaction's text: its empty signature slot can be changed freely. */
  key: string;
  payer: SolAddress;
  payTo: SolAddress;
  source: SolAddress;
  destination: SolAddress;
  amount: bigint;
  tx: DecodedTransaction;
  wire: Uint8Array;
};
const fail = (reason: string, message: string, payer?: SolAddress): SvmFail => ({ ok: false, reason, message, ...(payer && { payer }) });

const U64_MAX = 2n ** 64n - 1n;
// Hints for the buyer's software that may differ between two requests for the same offer; everything else must be equal.
const HINTS = new Set(["recentBlockhash", "lastValidBlockHeight"]);

/** JSON with sorted keys, without the hints of `extra`. */
function termsText(v: unknown, top = true): string {
  if (Array.isArray(v)) return `[${v.map((x) => termsText(x, false)).join(",")}]`;
  if (!v || typeof v !== "object") return JSON.stringify(v) ?? "null";
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).filter((k) => o[k] !== undefined && !(top && HINTS.has(k))).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${termsText(o[k], false)}`).join(",")}}`;
}

/** A to D: everything that needs no chain. The answer for the same request never changes, however old the payment is. */
export async function checkSvmPayment(req: FacilitatorRequest, deps: Pick<SvmVerifyDeps, "network" | "writer" | "limits" | "ownWallets">): Promise<SvmPayment | SvmFail> {
  const { paymentPayload: p, paymentRequirements: r } = req ?? ({} as FacilitatorRequest);
  const net = deps.network;
  const feePayer = deps.writer.address;
  const limits = deps.limits ?? DEFAULT_SVM_LIMITS;
  const own = new Set<string>([feePayer, ...(deps.ownWallets ?? [])]);

  // ── A. Terms ────────────────────────────────────────────────────────────
  if (!p || !r || typeof p !== "object" || typeof r !== "object") return fail(ERR.invalidPayload, "paymentPayload and paymentRequirements are required");
  if (req.x402Version !== X402_VERSION || p.x402Version !== X402_VERSION) return fail(ERR.invalidVersion, `only x402Version ${X402_VERSION} is supported`);
  if (r.scheme !== "exact" || p.accepted?.scheme !== "exact") return fail(SVM_ERR.unsupportedScheme, "only the scheme 'exact' is supported");
  if (r.network !== net.caip2) return fail(ERR.invalidNetwork, "unsupported network");
  if (p.accepted.network !== r.network) return fail(SVM_ERR.networkMismatch, "the client's network differs from the server's");
  if (!isSolAddress(r.payTo) || typeof r.amount !== "string" || !/^[1-9][0-9]{0,19}$/.test(r.amount) || BigInt(r.amount) > U64_MAX)
    return fail(ERR.invalidRequirements, "payTo must be a Solana address and amount a positive decimal string");
  if (r.asset !== net.usdc.mint) return fail(SVM_ERR.assetNotAllowed, "only USDC is accepted");
  const extra = r.extra ?? {};
  if (extra.feePayer === undefined) return fail(SVM_ERR.missingFeePayer, "extra.feePayer is required (see /supported)");
  if (extra.feePayer !== feePayer) return fail(SVM_ERR.feePayerNotManaged, "extra.feePayer isn't this facilitator's wallet (see /supported)");
  if (!isSupportedFlow(r)) return fail(ERR.invalidRequirements, "extra.paymentFlow must be authorization or upfront");
  if (extra.splits !== undefined) return Array.isArray(extra.splits) && extra.splits.length ? fail(SVM_ERR.splitCountExceeded, "split payments aren't supported") : fail(SVM_ERR.splitsInvalid, "extra.splits isn't valid");
  if (extra.ataCreationRequired !== undefined && extra.ataCreationRequired !== false) return fail(SVM_ERR.ataCreationNotAuthorized, "this facilitator doesn't open token accounts");
  if (extra.transactionVersions !== undefined && !(Array.isArray(extra.transactionVersions) && extra.transactionVersions.includes(0)))
    return fail(ERR.invalidRequirements, "extra.transactionVersions must contain 0");
  const memoWanted = extra.memo === undefined ? undefined : typeof extra.memo === "string" ? new TextEncoder().encode(extra.memo) : null;
  if (memoWanted === null || (memoWanted && (!memoWanted.length || memoWanted.length > MAX_MEMO_BYTES))) return fail(ERR.invalidRequirements, `extra.memo must be a text of 1 to ${MAX_MEMO_BYTES} bytes`);
  if (own.has(r.payTo)) return fail(ERR.invalidRequirements, "payTo is one of the facilitator's own wallets");
  const a = p.accepted;
  const same = a.amount === r.amount && a.asset === r.asset && a.payTo === r.payTo && a.maxTimeoutSeconds === r.maxTimeoutSeconds && termsText(a.extra ?? {}) === termsText(extra);
  if (!same) return fail(SVM_ERR.acceptedMismatch, "the terms the client accepted don't match the server's");

  // ── B. The bytes ────────────────────────────────────────────────────────
  const wire = base64ToBytes((p.payload as unknown as ExactSvmPayload | undefined)?.transaction);
  if (!wire) return fail(SVM_ERR.badPayload, "payload.transaction must be a base64 transaction");
  let tx: DecodedTransaction;
  try {
    tx = decodeTransaction(wire);
  } catch (e) {
    if (!(e instanceof SvmDecodeError)) throw e;
    return fail(e.problem === "size" ? SVM_ERR.tooLarge : e.problem === "version" ? SVM_ERR.unsupportedVersion : SVM_ERR.notDecodable, e.message);
  }
  if (tx.lookupTables) return fail(SVM_ERR.lookupTables, "address lookup tables aren't supported"); // (ours)
  // (ours) The spec only forbids signers beyond these two; exactly two, in this order, leaves nothing to interpret.
  if (tx.signers !== 2) return fail(SVM_ERR.signerCount, `the transaction must have exactly two signers, not ${tx.signers}`);
  if (tx.accounts[0] !== feePayer) return fail(SVM_ERR.feePayerMismatch, "the transaction's fee payer isn't extra.feePayer");
  const payer = tx.accounts[1]!;
  const no = (reason: string, message: string) => fail(reason, message, payer);

  // The core of it: our wallet signs, so no instruction may even mention it, neither as an account nor as a program.
  if (tx.instructions.some((ix) => ix.program === feePayer || ix.accounts.includes(feePayer)))
    return no(SVM_ERR.feePayerInInstruction, "an instruction names the facilitator's wallet");

  const seen: ParsedInstruction["kind"][] = [];
  const memos: Uint8Array[] = [];
  let transfer: Extract<ParsedInstruction, { kind: "transfer" }> | undefined;
  for (const raw of tx.instructions) {
    const ix = parseInstruction(raw);
    switch (ix.kind) {
      case "unknown":
        return no(SVM_ERR.unknownInstruction, "the transaction contains an instruction a payment doesn't need");
      case "malformed":
        return no(
          { computeLimit: SVM_ERR.computeLimitInstruction, computePrice: SVM_ERR.computePriceInstruction, transfer: SVM_ERR.noTransfer, guard: SVM_ERR.badLighthouse }[ix.of],
          "the transaction contains a malformed or forbidden instruction",
        );
      case "guard":
        continue; // allowed anywhere; it can only make the transaction fail
      case "computeLimit":
        if (ix.units > limits.maxComputeUnits) return no(SVM_ERR.computeLimitTooHigh, `at most ${limits.maxComputeUnits} compute units are accepted`);
        break;
      case "computePrice":
        if (ix.microLamports > limits.maxComputeUnitPrice) return no(SVM_ERR.computePriceTooHigh, `a compute unit price of at most ${limits.maxComputeUnitPrice} micro-lamports is accepted`);
        break;
      case "memo":
        memos.push(ix.data);
        break;
      case "transfer":
        transfer ??= ix;
    }
    seen.push(ix.kind);
  }
  // Limit, price, transfer once each and in this order; then the memo(s).
  const expected = ["computeLimit", "computePrice", "transfer"] as const;
  const head = seen.filter((k) => k !== "memo");
  if (!seen.includes("computeLimit")) return no(SVM_ERR.computeLimitInstruction, "the transaction sets no compute unit limit");
  if (!seen.includes("computePrice")) return no(SVM_ERR.computePriceInstruction, "the transaction sets no compute unit price");
  if (!transfer) return no(SVM_ERR.noTransfer, "the transaction contains no TransferChecked of the token program");
  if (head.length !== 3 || expected.some((k, i) => seen[i] !== k)) return no(SVM_ERR.instructionOrder, "the instructions must be: compute limit, compute price, one transfer, memo");

  // ── C. The payment ──────────────────────────────────────────────────────
  if (transfer.mint !== net.usdc.mint || transfer.decimals !== net.usdc.decimals) return no(SVM_ERR.mintMismatch, "the transfer isn't in USDC");
  const [source, destination] = await Promise.all([tokenAccountOf(payer, net.usdc.mint), tokenAccountOf(r.payTo, net.usdc.mint)]);
  if (transfer.destination !== destination) return no(SVM_ERR.recipientMismatch, "the transfer doesn't go to payTo's USDC account");
  if (transfer.amount !== BigInt(r.amount)) return no(SVM_ERR.amountMismatch, `the transfer moves ${transfer.amount}, the price is ${r.amount}`);
  // (ours) The buyer's own standard account, moved by its owner and not by a delegate: who paid is never in doubt.
  if (transfer.authority !== payer || transfer.source !== source) return no(SVM_ERR.sourceMismatch, "the money must come from the signer's own USDC account");
  if (!memos.length || (memoWanted && memos.length !== 1)) return no(SVM_ERR.memoCount, memoWanted ? "the transaction must contain exactly one memo" : "the transaction must contain a memo");
  if (memoWanted && !sameBytes(memos[0]!, memoWanted)) return no(SVM_ERR.memoMismatch, "the memo isn't the one the server asked for");
  if (own.has(payer)) return no(SVM_ERR.payerNotAllowed, "the payer is one of the facilitator's own wallets");

  // ── D. The buyer's signature ────────────────────────────────────────────
  if (!(await verifySignature(payer, tx.signatures[1]!, tx.message))) return no(SVM_ERR.badSignature, "the payer's signature isn't valid");

  return { ok: true, key: `svm:${net.caip2}:${await messageHash(tx.message)}`, payer, payTo: r.payTo, source, destination, amount: transfer.amount, tx, wire };
}

// A buyer can pass every check and move the money before the transaction lands: it fails on-chain and we pay its fee. Three of
// those within an hour, and the wallet isn't served for a day.
const FAILURES = 3;
const FAILURE_WINDOW = 3600;
const FAILURE_BLOCK = 86_400;
async function blockedForFailures(payer: SolAddress, deps: SvmVerifyDeps): Promise<boolean> {
  const now = nowOf(deps);
  const at = await deps.store.onChainFailures(payer, now - FAILURE_WINDOW - FAILURE_BLOCK);
  return at.some((t, i) => i >= FAILURES - 1 && t - at[i - FAILURES + 1]! <= FAILURE_WINDOW && now - t < FAILURE_BLOCK);
}

/**
 * E: the chain. `before`: only payments claimed earlier than this one count against the balance (two arriving together must not
 * refuse each other); without it, all open ones do. Rejects when something can't be read. `at`: see SvmReader.blockhash.
 */
export async function checkSvmChain(p: SvmPayment, deps: SvmVerifyDeps, before?: number): Promise<{ ok: true; at: { height: bigint; slot: bigint } } | SvmFail> {
  const no = (reason: string, message: string) => fail(reason, message, p.payer);
  if (await blockedForFailures(p.payer, deps)) return no(SVM_ERR.payerNotAllowed, "too many of this wallet's payments failed on-chain; try again tomorrow");
  if (deps.sanctioned && (await Promise.all([deps.sanctioned(p.payer), deps.sanctioned(p.payTo)])).some(Boolean)) return no(ERR.addressNotAllowed, "this wallet can't be served");

  // Money promised to other payments that haven't landed. Their status is read BEFORE the balance, and the balance from a state
  // at least as new: a payment that lands in between is counted twice (a needless refusal), never not at all.
  const stale = nowOf(deps) - (deps.staleAfterSeconds ?? SUBMITTING_STALE_SECONDS);
  const open = (await deps.store.open(p.payer)).filter((x) => x.key !== p.key && (before === undefined || x.claim < before) && (x.status === "pending" || x.updatedAt > stale));
  const status = await Promise.all(open.map((x) => (x.signature ? deps.chain.status(x.signature) : null)));
  const waiting = open.filter((_, i) => !status[i] || status[i]!.level === "processed");
  const minSlot = status.reduce<bigint | undefined>((max, s) => (s && s.level !== "processed" && (max === undefined || s.slot > max) ? s.slot : max), undefined);

  const [[from, to], blockhash] = await Promise.all([deps.chain.tokenAccounts([p.source, p.destination], minSlot), deps.chain.blockhash(p.tx.recentBlockhash)]);
  // One that can't land any more takes nothing from now on, even if what became of it isn't known yet.
  const promised = waiting.reduce((sum, x) => (x.expiresAtHeight !== undefined && blockhash.height > x.expiresAtHeight + HEIGHT_MARGIN ? sum : sum + BigInt(x.amount)), 0n);
  if (!blockhash.valid) return no(SVM_ERR.blockhashExpired, "the payment has expired (a Solana transaction is valid for about half a minute): sign a new one");
  if (!to) return no(SVM_ERR.recipientAtaMissing, "payTo has no USDC account yet: the seller opens it by receiving any amount of USDC once");
  const usable = (x: typeof to, owner: SolAddress) => x && x !== "other" && x.mint === deps.network.usdc.mint && x.owner === owner && !x.frozen;
  if (!usable(to, p.payTo)) return no(SVM_ERR.accountUnusable, "payTo's USDC account is frozen or belongs to someone else");
  if (!from) return no(ERR.insufficientFunds, "the payer has no USDC account");
  if (from === "other" || !usable(from, p.payer)) return no(SVM_ERR.accountUnusable, "the payer's USDC account is frozen or belongs to someone else");
  if (from.amount < promised + p.amount)
    return no(ERR.insufficientFunds, promised > 0n ? "the payer's USDC balance doesn't cover this payment and the ones being settled" : "the payer's USDC balance is too low");

  const sim = await deps.chain.simulate(p.wire);
  if (!sim.ok) {
    if (sim.kind === "blockhash") return no(SVM_ERR.blockhashExpired, "the payment has expired: sign a new one");
    if (sim.kind === "fee_payer_funds") return no(SVM_ERR.facilitatorNoSol, "the facilitator's wallet can't pay the network fee right now; the payment itself is valid");
    return no(SVM_ERR.simulationFailed, `the transaction would fail: ${sim.message}`);
  }
  return { ok: true, at: blockhash };
}

/** Can this payment be settled right now? One that was already handed in for settlement can't be used again. */
export async function verifySvm(req: FacilitatorRequest, deps: SvmVerifyDeps): Promise<VerifyResponse> {
  const p = await checkSvmPayment(req, deps);
  if (!p.ok) return invalid(p);
  if (!reusable(await deps.store.get(p.key), deps)) return invalid(fail(ERR.duplicateSettlement, "this payment was already used", p.payer));
  const c = await checkSvmChain(p, deps);
  return c.ok ? { isValid: true, payer: p.payer } : invalid(c);
}

/** No record, or one whose request died before anything was signed. */
export const reusable = (rec: SvmSettlementRecord | undefined, deps: Pick<SvmVerifyDeps, "now" | "staleAfterSeconds">): boolean =>
  !rec || (rec.status === "submitting" && nowOf(deps) - rec.updatedAt >= (deps.staleAfterSeconds ?? SUBMITTING_STALE_SECONDS));

const invalid = (f: SvmFail): VerifyResponse => ({ isValid: false, invalidReason: f.reason, invalidMessage: f.message, ...(f.payer && { payer: f.payer }) });
