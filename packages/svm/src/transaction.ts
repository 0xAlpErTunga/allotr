// A strict decoder for the transaction a buyer hands in.
//
// Written here, not taken from a library, because our fee payer signs what comes out of it: every transaction has exactly one
// accepted encoding, nothing is skipped or defaulted, and the result is encoded again and compared byte for byte. Anything
// surprising is refused. Tests compare it with @solana/kit and @x402/svm, and feed it random and mutated bytes.
//
// Wire format (legacy and version 0):
//   signatures: compact count, 64 bytes each
//   message:    [0x80 for version 0]  3 header bytes  accounts (compact count, 32 each)  recent blockhash (32)
//               instructions (compact count; program index, account indexes, data)  [version 0: address lookup tables]

import { addressBytes, addressFromBytes, base58Encode, sameBytes, type SolAddress } from "./address.ts";

/** What fits into one packet: the network drops anything larger. */
export const MAX_TRANSACTION_BYTES = 1232;

export type DecodedInstruction = { program: SolAddress; accounts: SolAddress[]; data: Uint8Array };

export type DecodedTransaction = {
  version: "legacy" | 0;
  /** One slot per required signer, in the order of `accounts`; 64 zero bytes = not signed yet. */
  signatures: Uint8Array[];
  /** The bytes the signatures are over. */
  message: Uint8Array;
  accounts: SolAddress[];
  /** The first `signers` accounts must sign; accounts[0] pays the network fee. */
  signers: number;
  readonlySigners: number;
  readonlyOthers: number;
  recentBlockhash: string;
  /** Empty when `lookupTables` isn't 0: the accounts then aren't all known from the bytes alone. */
  instructions: DecodedInstruction[];
  lookupTables: number;
};

export type DecodeProblem = "malformed" | "size" | "version";
export class SvmDecodeError extends Error {
  readonly problem: DecodeProblem;
  constructor(problem: DecodeProblem, message: string) {
    super(message);
    this.name = "SvmDecodeError";
    this.problem = problem;
  }
}
const bad = (message: string) => new SvmDecodeError("malformed", message);

class Reader {
  readonly #b: Uint8Array;
  #at = 0;
  constructor(b: Uint8Array) {
    this.#b = b;
  }
  get left() {
    return this.#b.length - this.#at;
  }
  byte(): number {
    if (this.left < 1) throw bad("the transaction ends too early");
    return this.#b[this.#at++]!;
  }
  bytes(n: number): Uint8Array {
    if (this.left < n) throw bad("the transaction ends too early");
    return this.#b.slice(this.#at, (this.#at += n));
  }
  rest(): Uint8Array {
    return this.#b.slice(this.#at);
  }
  /** Compact u16: 7 bits per byte, at most 3 bytes, only the shortest form (the same rules as the validator's decoder). */
  count(): number {
    let value = 0;
    for (let i = 0; i < 3; i++) {
      const b = this.byte();
      if (b === 0 && i > 0) throw bad("a count isn't in its shortest form");
      value |= (b & 0x7f) << (7 * i);
      if ((b & 0x80) === 0) {
        if (value > 0xffff) throw bad("a count is too large");
        return value;
      }
    }
    throw bad("a count is too long");
  }
}

function writeCount(n: number): number[] {
  const out: number[] = [];
  for (let v = n; ; ) {
    const b = v & 0x7f;
    v >>= 7;
    if (!v) return [...out, b];
    out.push(b | 0x80);
  }
}

/** Decodes a whole transaction; throws SvmDecodeError for everything that isn't exactly one well-formed transaction. */
export function decodeTransaction(wire: Uint8Array): DecodedTransaction {
  // A version 1 transaction puts its message first, and that starts with 0x81. As a legacy or version 0 transaction the same
  // first byte would mean at least 128 signatures, which can't fit: so there's no way to confuse the two.
  if (wire.length && wire[0]! & 0x80) throw new SvmDecodeError("version", "only version 0 (and legacy) transactions are accepted");
  if (wire.length > MAX_TRANSACTION_BYTES) throw new SvmDecodeError("size", `the transaction is ${wire.length} bytes, at most ${MAX_TRANSACTION_BYTES} are possible`);
  const r = new Reader(wire);
  const signatures = Array.from({ length: checked(r.count(), 64, r) }, () => r.bytes(64));
  const message = r.rest();

  let first = r.byte();
  let version: "legacy" | 0 = "legacy";
  if (first & 0x80) {
    if ((first & 0x7f) !== 0) throw new SvmDecodeError("version", "only version 0 (and legacy) transactions are accepted");
    version = 0;
    first = r.byte();
  }
  const signers = first;
  const readonlySigners = r.byte();
  const readonlyOthers = r.byte();
  const accounts = Array.from({ length: checked(r.count(), 32, r) }, () => addressFromBytes(r.bytes(32)));
  const recentBlockhash = base58Encode(r.bytes(32));
  const raw = Array.from({ length: checked(r.count(), 3, r) }, () => {
    const program = r.byte();
    const accountIndexes = [...r.bytes(r.count())];
    return { program, accountIndexes, data: r.bytes(r.count()) };
  });
  const tables = version === 0
    ? Array.from({ length: checked(r.count(), 34, r) }, () => ({ table: addressFromBytes(r.bytes(32)), writable: [...r.bytes(r.count())], readonly: [...r.bytes(r.count())] }))
    : [];
  if (r.left) throw bad("there are bytes after the end of the transaction");

  // The validator's own sanity rules (`sanitize`), and no account listed twice.
  if (signers < 1 || signatures.length !== signers) throw bad("the number of signatures doesn't match the message");
  if (readonlySigners >= signers) throw bad("the fee payer must be writable");
  if (signers + readonlyOthers > accounts.length) throw bad("the message header doesn't match its accounts");
  if (new Set(accounts).size !== accounts.length) throw bad("an account is listed twice");
  const loaded = accounts.length + tables.reduce((n, t) => n + t.writable.length + t.readonly.length, 0);
  if (loaded > 256) throw bad("too many accounts");
  for (const ix of raw) {
    if (ix.program === 0 || ix.program >= accounts.length) throw bad("an instruction names a program that isn't in the message");
    if (ix.accountIndexes.some((i) => i >= loaded)) throw bad("an instruction names an account that isn't in the message");
  }

  // Encode what was read and compare: a difference would mean this decoder and the chain read the same bytes differently.
  const again = Uint8Array.from([
    ...writeCount(signatures.length), ...signatures.flatMap((s) => [...s]),
    ...(version === 0 ? [0x80] : []), signers, readonlySigners, readonlyOthers,
    ...writeCount(accounts.length), ...accounts.flatMap((a) => [...addressBytes(a)]), ...message.slice(...blockhashAt(version, accounts.length)),
    ...writeCount(raw.length), ...raw.flatMap((ix) => [ix.program, ...writeCount(ix.accountIndexes.length), ...ix.accountIndexes, ...writeCount(ix.data.length), ...ix.data]),
    ...(version === 0 ? [...writeCount(tables.length), ...tables.flatMap((t) => [...addressBytes(t.table), ...writeCount(t.writable.length), ...t.writable, ...writeCount(t.readonly.length), ...t.readonly])] : []),
  ]);
  if (!sameBytes(again, wire)) throw bad("the transaction isn't in its standard encoding");

  return {
    version, signatures, message, accounts, signers, readonlySigners, readonlyOthers, recentBlockhash, lookupTables: tables.length,
    instructions: tables.length ? [] : raw.map((ix) => ({ program: accounts[ix.program]!, accounts: ix.accountIndexes.map((i) => accounts[i]!), data: ix.data })),
  };
}

/** Refuses a count whose items can't fit into what's left, before anything is allocated for them. */
function checked(count: number, atLeast: number, r: Reader): number {
  if (count * atLeast > r.left) throw bad("the transaction ends too early");
  return count;
}

const blockhashAt = (version: "legacy" | 0, accounts: number): [number, number] => {
  const at = (version === 0 ? 1 : 0) + 3 + writeCount(accounts).length + 32 * accounts;
  return [at, at + 32];
};

/** The transaction's bytes with the given signatures around an unchanged message. */
export function encodeSigned(signatures: Uint8Array[], message: Uint8Array): Uint8Array {
  if (signatures.some((s) => s.length !== 64)) throw new Error("a signature is 64 bytes");
  return Uint8Array.from([...writeCount(signatures.length), ...signatures.flatMap((s) => [...s]), ...message]);
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
/** Strict base64: no whitespace, no URL alphabet, no loose padding (one text per byte string). Null if it isn't. */
export function base64ToBytes(text: unknown): Uint8Array | null {
  if (typeof text !== "string" || !text || text.length % 4 !== 0 || !BASE64.test(text)) return null;
  const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
  return bytesToBase64(bytes) === text ? bytes : null;
}
export const bytesToBase64 = (bytes: Uint8Array): string => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
