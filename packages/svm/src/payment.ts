// The buyer's side: one ordinary payment ("Path 1" of the spec), built from scratch and signed by the buyer only.

import {
  appendTransactionMessageInstructions, compileTransaction, createTransactionMessage, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash,
  type Blockhash, type Instruction,
} from "@solana/kit";
import { kitAddress, type SolAddress } from "./address.ts";
import { memo, setComputeUnitLimit, setComputeUnitPrice, transferChecked } from "./instructions.ts";
import type { SvmSigner } from "./keys.ts";
import { tokenAccountOf } from "./token.ts";
import { bytesToBase64, encodeSigned } from "./transaction.ts";

/** The official client's values: a transfer with our own 32-character memo needs about 13,000 units. */
export const PAYMENT_COMPUTE_UNITS = 20_000;
/**
 * With the seller's memo: the most a facilitator of ours accepts. The memo program needs about 370 units per ASCII byte and far
 * more for other characters (simulated on devnet, 2026-12-27), so about 150 ASCII characters fit.
 */
export const PAYMENT_COMPUTE_UNITS_WITH_MEMO = 60_000;
export const PAYMENT_COMPUTE_PRICE = 1n;

/** An unsigned version 0 message with these instructions. */
export function buildMessage(o: { feePayer: SolAddress; recentBlockhash: string; instructions: Instruction[] }): Uint8Array {
  const base = setTransactionMessageLifetimeUsingBlockhash(
    // Only the blockhash goes into the bytes; the height is a note for the sender.
    { blockhash: o.recentBlockhash as Blockhash, lastValidBlockHeight: 0n },
    setTransactionMessageFeePayer(kitAddress(o.feePayer), createTransactionMessage({ version: 0 })),
  );
  return new Uint8Array(compileTransaction(appendTransactionMessageInstructions(o.instructions, base)).messageBytes);
}

export type PaymentTerms = {
  feePayer: SolAddress;
  recentBlockhash: string;
  mint: SolAddress;
  decimals: number;
  payTo: SolAddress;
  amount: bigint;
  /** The seller's reference, if the offer has one; otherwise a random value keeps two equal payments apart. */
  memo?: string;
};

export async function paymentInstructions(buyer: SolAddress, t: PaymentTerms): Promise<Instruction[]> {
  const [source, destination] = await Promise.all([tokenAccountOf(buyer, t.mint), tokenAccountOf(t.payTo, t.mint)]);
  const nonce = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
  return [
    setComputeUnitLimit(t.memo === undefined ? PAYMENT_COMPUTE_UNITS : PAYMENT_COMPUTE_UNITS_WITH_MEMO),
    setComputeUnitPrice(PAYMENT_COMPUTE_PRICE),
    transferChecked({ source, mint: t.mint, destination, owner: buyer, amount: t.amount, decimals: t.decimals }),
    memo(t.memo ?? nonce()),
  ];
}

/** The base64 transaction for `payload.transaction`: signed by the buyer, the fee payer's slot (the first) still empty. */
export async function buildPayment(buyer: SvmSigner, t: PaymentTerms): Promise<string> {
  const message = buildMessage({ feePayer: t.feePayer, recentBlockhash: t.recentBlockhash, instructions: await paymentInstructions(buyer.address, t) });
  return bytesToBase64(encodeSigned([new Uint8Array(64), await buyer.sign(message)], message));
}
