// Base Builder Codes (ERC-8021 transaction attribution).
//
// A Builder Code (e.g. "bc_b7k3p9da", from Base Dashboard → Settings → Project Settings) is appended to the calldata of the
// transactions our service wallets send, so Base can attribute that on-chain activity to Allotr. Contracts ignore trailing
// calldata (Solidity's ABI decoder reads only what the function declares), so the suffix changes nothing on-chain apart from
// ~16 gas per byte. Format, schema 0 (canonical registry), as Base's docs and ox's `Attribution.toDataSuffix` encode it:
//   codes as ASCII, comma separated ∥ codes length (1 byte) ∥ schema id 0x00 (1 byte) ∥ 0x8021 repeated 8 times
// https://docs.base.org/base-chain/quickstart/builder-codes

import { concat, stringToHex, toHex, type Hex } from "viem";

const ERC_8021_MARKER = "0x80218021802180218021802180218021" as const;

/** A Builder Code: ASCII letters, digits and `_` / `-`, at most 32 characters (no comma: commas separate codes). */
const CODE = /^[A-Za-z0-9_-]{1,32}$/;

/** The ERC-8021 schema-0 data suffix for one or more Builder Codes. Throws on a malformed code. */
export function builderCodeSuffix(codes: string | string[]): Hex {
  const list = Array.isArray(codes) ? codes : [codes];
  if (list.length === 0) throw new Error("builderCodeSuffix: no Builder Code given");
  for (const c of list) if (!CODE.test(c)) throw new Error(`Invalid Builder Code ${JSON.stringify(c)}: use the code from Base Dashboard, e.g. bc_b7k3p9da`);
  const joined = stringToHex(list.join(","));
  const size = (joined.length - 2) / 2;
  if (size > 255) throw new Error("builderCodeSuffix: codes too long");
  return concat([joined, toHex(size, { size: 1 }), "0x00", ERC_8021_MARKER]);
}

/**
 * The data suffix for the Builder Code in `BASE_BUILDER_CODE` (comma-separated for several), or undefined when it is unset.
 * A malformed value throws, so a typo stops the service at startup instead of silently sending unattributed transactions.
 */
export function builderCodeFromEnv(env: NodeJS.ProcessEnv = process.env): Hex | undefined {
  const raw = env.BASE_BUILDER_CODE?.trim();
  if (!raw) return undefined;
  return builderCodeSuffix(raw.split(",").map((c) => c.trim()));
}
