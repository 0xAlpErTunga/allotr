// Fresh keys and a valid payment, all in memory.

import { generateKeyPair } from "@solana/kit";
import { SVM_NETWORKS } from "@allotrxyz/shared";
import { base58Encode, buildPayment, signerFromKeyPair, type PaymentTerms, type SvmSigner } from "../src/index.ts";

export const DEVNET = SVM_NETWORKS["solana-devnet"];
export const newSigner = async (): Promise<SvmSigner> => signerFromKeyPair(await generateKeyPair());
export const randomHash = () => base58Encode(crypto.getRandomValues(new Uint8Array(32)));

export async function payment(over: Partial<PaymentTerms> = {}) {
  const [buyer, feePayer, seller] = await Promise.all([newSigner(), newSigner(), newSigner()]);
  const terms: PaymentTerms = {
    feePayer: feePayer.address, recentBlockhash: randomHash(), mint: DEVNET.usdc.mint, decimals: DEVNET.usdc.decimals, payTo: seller.address, amount: 1_000n, ...over,
  };
  return { buyer, feePayer, seller, terms, transaction: await buildPayment(buyer, terms) };
}

/** A small seeded generator: a failing case can be run again. */
export function random(seed: number) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { int: (n: number) => Math.floor(next() * n), bytes: (n: number) => Uint8Array.from({ length: n }, () => Math.floor(next() * 256)) };
}
