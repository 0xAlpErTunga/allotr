// What Solana verification and settlement need from outside (../ports.ts has the EVM ones; nothing is shared on purpose: Solana
// addresses are case-sensitive and must never reach code that lowercases or checksums them).

import type { SolAddress } from "@allotrxyz/shared";
import type { SvmSimulation, SvmTxStatus, TokenAccount } from "@allotrxyz/svm";

// READ ONLY. `createSvmRpc` of @allotrxyz/svm implements it; what each answer proves is described there. All may reject: that
// always means "can't tell", never "no".
export interface SvmReader {
  /** null = no such account; "other" = something that isn't a token account of the classic token program. */
  tokenAccounts(addresses: SolAddress[], minSlot?: bigint): Promise<(TokenAccount | "other" | null)[]>;
  /** `height`: read at or after the moment the validity was, so the transaction can't land after `height + 150`. */
  blockhash(blockhash: string): Promise<{ valid: boolean; height: bigint; slot: bigint }>;
  finalized(): Promise<{ height: bigint; slot: bigint }>;
  /** null proves nothing: the node may be behind. */
  status(signature: string): Promise<SvmTxStatus | null>;
  /** null = no final block in the slots `from`..`minSlot` contains it; rejects if no node can say so. */
  finalStatus(signature: string, from: bigint, minSlot: bigint): Promise<SvmTxStatus | null>;
  simulate(wire: Uint8Array): Promise<SvmSimulation>;
}

// WRITE: our fee payer. `sign` is called only for a message that passed every check.
export interface SvmWriter {
  readonly address: SolAddress;
  sign(message: Uint8Array): Promise<Uint8Array>;
  send(wire: Uint8Array): Promise<void>;
}

/**
 * submitting: one request is checking and signing; nothing has been sent, so a record left like this can be claimed again.
 * pending:    signed. From here on the record holds everything needed to finish without the original request.
 * landed:     the money moved, but no request has been told yet (found out in the background). The next request for this payment
 *             gets the success.
 * success:    the money moved and exactly one request was told so.
 * failed:     final: it ran on-chain and failed, or expired without landing. The buyer wasn't charged.
 */
export type SvmStatus = "submitting" | "pending" | "landed" | "success" | "failed";

export type SvmTerms = { key: string; network: string; payer: SolAddress; payTo: SolAddress; asset: SolAddress; amount: string };
/** Written before the first broadcast. It can only be in a block after `signedAtSlot` and not above `expiresAtHeight`. */
export type SvmSent = { signature: string; rawTransaction: string; signedAtSlot: bigint; expiresAtHeight: bigint };
export type SvmSettlementRecord = SvmTerms & Partial<SvmSent> & {
  status: SvmStatus;
  /** Grows with every claim: the order in which payments of one buyer count against their balance, and proof of who holds a claim. */
  claim: number;
  errorReason?: string;
  errorMessage?: string;
  updatedAt: number; // unix seconds
};

export interface SvmSettlementStore {
  get(key: string): Promise<SvmSettlementRecord | undefined>;
  /** Atomic. The claim's number, or null if the payment has a record, except one "submitting" for longer than `staleSeconds`. */
  claim(terms: SvmTerms, staleSeconds: number): Promise<number | null>;
  /** Removes the record if it's still "submitting" under this claim: nothing was signed, the payment may come again. */
  release(key: string, claim: number): Promise<void>;
  /** Atomic "submitting" → "pending" under this claim; must be on disk when it resolves. False: somebody else took over. */
  sent(key: string, claim: number, s: SvmSent): Promise<boolean>;
  /** Atomic compare-and-set: true for the one caller that moves the record on. */
  transition(key: string, from: SvmStatus, to: { status: SvmStatus; errorReason?: string; errorMessage?: string }): Promise<boolean>;
  /** "submitting" and "pending" records in the order of their claims; of one buyer or of all. */
  open(payer?: SolAddress): Promise<SvmSettlementRecord[]>;
  /** When (unix seconds, ascending) this buyer's payments ran on-chain and failed, since `since`. */
  onChainFailures(payer: SolAddress, since: number): Promise<number[]>;
}
