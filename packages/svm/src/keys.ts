// Signatures (ed25519, through WebCrypto) and the key a payment is remembered by.

import { createKeyPairFromBytes, getAddressFromPublicKey, getPublicKeyFromAddress, signBytes, verifySignature as kitVerify, type SignatureBytes } from "@solana/kit";
import { base58Decode, kitAddress, type SolAddress } from "./address.ts";

export async function verifySignature(signer: SolAddress, signature: Uint8Array, message: Uint8Array): Promise<boolean> {
  if (signature.length !== 64) return false;
  try {
    return await kitVerify(await getPublicKeyFromAddress(kitAddress(signer)), signature as unknown as SignatureBytes, message);
  } catch {
    return false; // not a point on the curve (a program's address, for instance): nobody can sign for it
  }
}

/** SHA-256 of a transaction's message, hex. The signature slots aren't in it: they can be altered without changing the payment. */
export async function messageHash(message: Uint8Array): Promise<string> {
  const h = await crypto.subtle.digest("SHA-256", new Uint8Array(message));
  return Array.from(new Uint8Array(h), (b) => b.toString(16).padStart(2, "0")).join("");
}

export type SvmSigner = { readonly address: SolAddress; sign(message: Uint8Array): Promise<Uint8Array> };

/**
 * A signer from a secret key as wallets export it: base58 of 64 bytes (secret, then public key). The two halves must belong
 * together. The key is held non-extractable; an error never repeats any part of the text.
 */
export async function signerFromSecretKey(secret: string): Promise<SvmSigner> {
  let pair: CryptoKeyPair;
  try {
    const bytes = base58Decode(secret.trim());
    if (bytes.length !== 64) throw new Error();
    pair = await createKeyPairFromBytes(bytes);
  } catch {
    throw new Error("not a Solana secret key (expected base58 of 64 bytes)");
  }
  return signerFromKeyPair(pair);
}

export async function signerFromKeyPair(pair: CryptoKeyPair): Promise<SvmSigner> {
  const address = (await getAddressFromPublicKey(pair.publicKey)) as unknown as SolAddress;
  return { address, sign: async (message) => new Uint8Array(await signBytes(pair.privateKey, message)) };
}
