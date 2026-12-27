// Solana addresses and signatures: base58 text of 32 and 64 bytes. Case matters, so nothing here ever changes it.

import { getAddressDecoder, getAddressEncoder, getBase58Decoder, getBase58Encoder, isAddress, type Address } from "@solana/kit";
import type { SolAddress } from "@allotrxyz/shared";

export type { SolAddress };

const b58 = { toText: getBase58Decoder(), toBytes: getBase58Encoder() };
const addr = { toText: getAddressDecoder(), toBytes: getAddressEncoder() };

/** Bytes → base58 text. */
export const base58Encode = (bytes: Uint8Array): string => b58.toText.decode(bytes);
/** Base58 text → bytes; throws on a character outside the alphabet (0, O, I, l, spaces …). */
export const base58Decode = (text: string): Uint8Array => new Uint8Array(b58.toBytes.encode(text));

export function isSolAddress(v: unknown): v is SolAddress {
  return typeof v === "string" && isAddress(v);
}

/** Checked conversion: throws unless the text is base58 of exactly 32 bytes. */
export function solAddress(v: string): SolAddress {
  if (!isSolAddress(v)) throw new Error("not a Solana address");
  return v;
}

export const addressFromBytes = (bytes: Uint8Array): SolAddress => {
  if (bytes.length !== 32) throw new Error("a Solana address is 32 bytes");
  return addr.toText.decode(bytes) as unknown as SolAddress;
};
export const addressBytes = (a: SolAddress): Uint8Array => new Uint8Array(addr.toBytes.encode(kitAddress(a)));

/** The same text in @solana/kit's own address type. */
export const kitAddress = (a: SolAddress): Address => a as unknown as Address;

/** Constant-content comparison of two byte strings (public data: timing doesn't matter). */
export const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
