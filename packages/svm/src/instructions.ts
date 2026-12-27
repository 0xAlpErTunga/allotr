// The instructions of a USDC payment: builders (for the buyer) and parsers (for the facilitator).
// Layouts: ComputeBudget (borsh: 1-byte tag), the token program's TransferChecked (tag 12, u64 amount, u8 decimals), Memo (plain
// UTF-8), Lighthouse (1-byte tag). All numbers little-endian.

import { AccountRole, type Instruction } from "@solana/kit";
import { kitAddress, type SolAddress } from "./address.ts";
import { COMPUTE_BUDGET_PROGRAM, LIGHTHOUSE_PROGRAM, MEMO_PROGRAM, TOKEN_PROGRAM } from "./programs.ts";
import type { DecodedInstruction } from "./transaction.ts";

const SET_COMPUTE_UNIT_LIMIT = 2;
const SET_COMPUTE_UNIT_PRICE = 3;
const TRANSFER_CHECKED = 12;
/** Lighthouse's assertions. 0 and 1 (MemoryWrite, MemoryClose) change accounts and move lamports: not guards. */
const LIGHTHOUSE_ASSERTIONS = { from: 2, to: 17 };
export const MAX_MEMO_BYTES = 256;

const U64_MAX = 2n ** 64n - 1n;

// ── Builders ───────────────────────────────────────────────────────────────

export function setComputeUnitLimit(units: number): Instruction {
  if (!Number.isInteger(units) || units < 0 || units > 0xffffffff) throw new Error("compute units must fit in 32 bits");
  const data = new Uint8Array(5);
  data[0] = SET_COMPUTE_UNIT_LIMIT;
  new DataView(data.buffer).setUint32(1, units, true);
  return { programAddress: kitAddress(COMPUTE_BUDGET_PROGRAM), data };
}

/** `microLamports`: priority fee per compute unit, in millionths of a lamport. */
export function setComputeUnitPrice(microLamports: bigint): Instruction {
  if (microLamports < 0n || microLamports > U64_MAX) throw new Error("the compute unit price must fit in 64 bits");
  const data = new Uint8Array(9);
  data[0] = SET_COMPUTE_UNIT_PRICE;
  new DataView(data.buffer).setBigUint64(1, microLamports, true);
  return { programAddress: kitAddress(COMPUTE_BUDGET_PROGRAM), data };
}

export function transferChecked(t: { source: SolAddress; mint: SolAddress; destination: SolAddress; owner: SolAddress; amount: bigint; decimals: number }): Instruction {
  if (t.amount <= 0n || t.amount > U64_MAX) throw new Error("the amount must be positive and fit in 64 bits");
  const data = new Uint8Array(10);
  data[0] = TRANSFER_CHECKED;
  new DataView(data.buffer).setBigUint64(1, t.amount, true);
  data[9] = t.decimals;
  return {
    programAddress: kitAddress(TOKEN_PROGRAM),
    accounts: [
      { address: kitAddress(t.source), role: AccountRole.WRITABLE },
      { address: kitAddress(t.mint), role: AccountRole.READONLY },
      { address: kitAddress(t.destination), role: AccountRole.WRITABLE },
      { address: kitAddress(t.owner), role: AccountRole.READONLY_SIGNER },
    ],
    data,
  };
}

export function memo(text: string): Instruction {
  const data = new TextEncoder().encode(text);
  if (!data.length || data.length > MAX_MEMO_BYTES) throw new Error(`a memo is 1 to ${MAX_MEMO_BYTES} bytes`);
  return { programAddress: kitAddress(MEMO_PROGRAM), data };
}

// ── Parser ─────────────────────────────────────────────────────────────────

export type ParsedInstruction =
  | { kind: "computeLimit"; units: number }
  | { kind: "computePrice"; microLamports: bigint }
  | { kind: "transfer"; source: SolAddress; mint: SolAddress; destination: SolAddress; authority: SolAddress; amount: bigint; decimals: number }
  | { kind: "memo"; data: Uint8Array }
  | { kind: "guard" }
  /** A known program, but not in the form a payment may contain. */
  | { kind: "malformed"; of: "computeLimit" | "computePrice" | "transfer" | "guard" }
  | { kind: "unknown" };

/** Classifies by program and tag. Lengths must match exactly: some programs ignore extra bytes, we don't. */
export function parseInstruction(ix: DecodedInstruction): ParsedInstruction {
  const { program, accounts, data } = ix;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (program === COMPUTE_BUDGET_PROGRAM) {
    if (data[0] === SET_COMPUTE_UNIT_LIMIT) return data.length === 5 ? { kind: "computeLimit", units: view.getUint32(1, true) } : { kind: "malformed", of: "computeLimit" };
    if (data[0] === SET_COMPUTE_UNIT_PRICE) return data.length === 9 ? { kind: "computePrice", microLamports: view.getBigUint64(1, true) } : { kind: "malformed", of: "computePrice" };
    return { kind: "unknown" };
  }
  if (program === TOKEN_PROGRAM) {
    if (data[0] !== TRANSFER_CHECKED) return { kind: "unknown" };
    // Exactly 4 accounts: more would be the co-signers of a multisig owner.
    if (data.length !== 10 || accounts.length !== 4) return { kind: "malformed", of: "transfer" };
    return { kind: "transfer", source: accounts[0]!, mint: accounts[1]!, destination: accounts[2]!, authority: accounts[3]!, amount: view.getBigUint64(1, true), decimals: data[9]! };
  }
  if (program === MEMO_PROGRAM) return { kind: "memo", data };
  if (program === LIGHTHOUSE_PROGRAM)
    return data.length && data[0]! >= LIGHTHOUSE_ASSERTIONS.from && data[0]! <= LIGHTHOUSE_ASSERTIONS.to ? { kind: "guard" } : { kind: "malformed", of: "guard" };
  return { kind: "unknown" };
}
