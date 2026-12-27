// Token accounts: where a wallet's USDC sits, and what such an account holds.

import { getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";
import { addressFromBytes, kitAddress, type SolAddress } from "./address.ts";
import { ASSOCIATED_TOKEN_PROGRAM, TOKEN_PROGRAM } from "./programs.ts";

const enc = getAddressEncoder();

/** The wallet's standard ("associated") account for a mint of the classic token program. It may not exist on-chain yet. */
export async function tokenAccountOf(owner: SolAddress, mint: SolAddress): Promise<SolAddress> {
  const [pda] = await getProgramDerivedAddress({
    programAddress: kitAddress(ASSOCIATED_TOKEN_PROGRAM),
    seeds: [enc.encode(kitAddress(owner)), enc.encode(kitAddress(TOKEN_PROGRAM)), enc.encode(kitAddress(mint))],
  });
  return pda as unknown as SolAddress;
}

export type TokenAccount = { mint: SolAddress; owner: SolAddress; amount: bigint; frozen: boolean };

/** Reads the token program's account layout (165 bytes); null if the data isn't an initialized token account. */
export function parseTokenAccount(data: Uint8Array): TokenAccount | null {
  if (data.length !== 165) return null;
  const state = data[108];
  if (state !== 1 && state !== 2) return null; // 0 = uninitialized
  return {
    mint: addressFromBytes(data.slice(0, 32)),
    owner: addressFromBytes(data.slice(32, 64)),
    amount: new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(64, true),
    frozen: state === 2,
  };
}
