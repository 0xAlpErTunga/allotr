// Circle Gateway "nanopayments": x402 payments without a transaction (and gas) per payment.
//
// The buyer deposits USDC into Circle's GatewayWallet contract once. A payment is then only a signature; Circle takes it from the
// buyer's balance there, adds it to the seller's, and writes the net result of many payments to the chain in one transaction.
//
// On the wire it's x402's ordinary "exact" scheme with the ordinary EIP-3009 message. What differs is the EIP-712 domain, and
// that is announced in the offer's `extra`: { name: "GatewayWalletBatched", version: "1", verifyingContract: <GatewayWallet> }.
// So a signature for Gateway can never be cashed as a normal USDC transfer and the other way round.
//
// Differences that matter to whoever handles these payments:
//   - the signature must stay valid for at least 7 days (Circle refuses shorter ones);
//   - the receipt is Circle's transfer id (a UUID), not a transaction hash;
//   - whether a payment went through is asked from Circle (transfer by nonce), not read from the token contract;
//   - only ordinary wallets (EOA) can sign.
//
// Written from Circle's documentation and API (2026-12-26); no Circle package is used.

import {
  bytesToBigInt, bytesToHex, concat, encodePacked, getAddress, hexToBytes, keccak256, pad, parseAbi, parseUnits, size, slice, toHex, zeroHash,
  type Address, type Hex, type TypedDataDomain,
} from "viem";
import type { NetworkInfo } from "./networks.ts";
import { authorizationTypes } from "./eip3009.ts";
import type { PaymentPayload, PaymentRequirements, SettleResponse, VerifyResponse } from "./x402.ts";

export const GATEWAY_NAME = "GatewayWalletBatched";
export const GATEWAY_VERSION = "1";
/** Circle's minimum remaining validity of a signature. */
export const GATEWAY_MIN_VALIDITY_SECONDS = 604_800;
/** `maxTimeoutSeconds` of a Gateway offer: the minimum plus 100 s for the request itself (the value Circle's own server uses). */
export const GATEWAY_TIMEOUT_SECONDS = 604_900;

/**
 * Which way a payment goes is decided by its price alone (owner's decision, 2026-12-26), in µUSDC: below 0.01 USDC Gateway may be
 * used, at 0.01 USDC and above always the ordinary on-chain payment. Sellers can't offer Gateway above it and the facilitator
 * refuses it, so the two never overlap. (Below it the ordinary payment stays possible: not every seller or buyer has Gateway.)
 */
export const GATEWAY_BELOW = 10_000n;

/** Is this offer / accepted requirement a Gateway one? (Says nothing about whether it's ours or valid.) */
export function isGatewayRequirement(r: Pick<PaymentRequirements, "extra"> | undefined | null): boolean {
  return r?.extra?.name === GATEWAY_NAME;
}

/** The `extra` of a Gateway offer. The contract comes from our registry, never from a request. */
export function gatewayExtra(n: NetworkInfo): { name: string; version: string; verifyingContract: Address } {
  if (!n.gateway) throw new Error(`Circle Gateway isn't available on ${n.name}`);
  return { name: GATEWAY_NAME, version: GATEWAY_VERSION, verifyingContract: getAddress(n.gateway.wallet) };
}

/** EIP-712 domain of a Gateway payment signature. */
export function gatewayDomain(n: NetworkInfo): TypedDataDomain {
  return { ...gatewayExtra(n), chainId: n.chain.id };
}

/** A Gateway transfer id, as it appears in a receipt's `transaction`. */
export const isGatewayTransferId = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

/** `received` = accepted by Circle, the buyer's money is locked; `completed` = on-chain; `failed` = never charged. */
export type GatewayTransferStatus = "received" | "batched" | "confirmed" | "completed" | "failed";
export type GatewayTransfer = {
  id: string;
  status: GatewayTransferStatus;
  fromAddress: string;
  toAddress: string;
  amount: string;
  nonce: string;
  sendingNetwork: string;
  recipientNetwork: string;
  txHash: string | null;
};

export interface GatewayApi {
  verify(payload: PaymentPayload, requirements: PaymentRequirements): Promise<VerifyResponse>;
  /** Circle's answer. Throws when there is no clear one (timeout, 5xx, not JSON): the outcome is then unknown, not "failed". */
  settle(payload: PaymentPayload, requirements: PaymentRequirements): Promise<SettleResponse>;
  /** The transfer made with this payer + nonce, or null if Circle has none. */
  transferByNonce(network: string, from: Address, nonce: Hex): Promise<GatewayTransfer | null>;
}

/** Circle answered, and the answer is that the request itself is wrong (HTTP 4xx): nothing was taken. */
export class GatewayRequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "GatewayRequestError";
    this.status = status;
  }
}

const MAX_ANSWER_BYTES = 256 * 1024;

type ApiOptions = { fetch?: typeof fetch; timeoutMs?: number };

/** One call to Circle's API. Throws `GatewayRequestError` on a definite refusal (4xx), any other error when there's no clear answer. */
function caller(baseUrl: string, opts: ApiOptions) {
  const base = baseUrl.replace(/\/+$/, "");
  const doFetch = opts.fetch ?? fetch;
  return async (path: string, body?: unknown): Promise<unknown> => {
    const res = await doFetch(`${base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
      redirect: "error",
    });
    const text = await res.text();
    if (text.length > MAX_ANSWER_BYTES) throw new Error(`Circle Gateway ${path.split("?")[0]}: answer too large`);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    const message = () => String((json as { message?: unknown } | undefined)?.message ?? "").slice(0, 200) || "no details";
    // 408 / 429 say "not now", not "wrong request".
    if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) throw new GatewayRequestError(res.status, message());
    if (!res.ok || typeof json !== "object" || json === null) throw new Error(`Circle Gateway ${path.split("?")[0]} → HTTP ${res.status}: ${message()}`);
    return json;
  };
}

export function gatewayApi(baseUrl: string, opts: ApiOptions = {}): GatewayApi {
  const raw = caller(baseUrl, opts);
  const call = async (path: string, body?: unknown) => (await raw(path, body)) as Record<string, unknown>;

  // Only what Circle needs to check and book the payment. It insists on a `resource` with these three fields; it gets the seller's
  // origin (whose payTo it sees anyway), not the path and query (what the buyer bought), and no extension data.
  const originOf = (url: unknown) => {
    try {
      const u = new URL(String(url));
      return u.protocol === "https:" || u.protocol === "http:" ? `${u.origin}/` : "about:blank";
    } catch {
      return "about:blank";
    }
  };
  const bodyOf = (p: PaymentPayload, r: PaymentRequirements) => ({
    paymentPayload: {
      x402Version: p.x402Version, accepted: r, payload: p.payload,
      resource: { url: originOf(p.resource?.url), description: "", mimeType: "application/json" },
    },
    paymentRequirements: r,
  });

  return {
    async verify(p, r) {
      const a = await call("/v1/x402/verify", bodyOf(p, r));
      if (typeof a.isValid !== "boolean") throw new Error("Circle Gateway verify: unexpected answer");
      return {
        isValid: a.isValid,
        ...(typeof a.invalidReason === "string" ? { invalidReason: a.invalidReason } : {}),
        ...(typeof a.payer === "string" ? { payer: a.payer } : {}),
      };
    },
    async settle(p, r) {
      const a = await call("/v1/x402/settle", bodyOf(p, r));
      if (typeof a.success !== "boolean" || (a.success && !isGatewayTransferId(a.transaction))) throw new Error("Circle Gateway settle: unexpected answer");
      return {
        success: a.success,
        transaction: typeof a.transaction === "string" ? a.transaction : "",
        network: r.network,
        ...(typeof a.errorReason === "string" ? { errorReason: a.errorReason } : {}),
        ...(typeof a.payer === "string" ? { payer: a.payer } : {}),
      };
    },
    async transferByNonce(network, from, nonce) {
      const q = new URLSearchParams({ network, from, nonce });
      const a = await call(`/v1/x402/transfers?${q}`);
      if (!Array.isArray(a.transfers)) throw new Error("Circle Gateway transfers: unexpected answer");
      const same = (x: unknown, y: string) => typeof x === "string" && x.toLowerCase() === y.toLowerCase();
      // Filtered here again: a filter Circle ignores would otherwise hand us somebody else's transfer.
      return ((a.transfers as GatewayTransfer[]).find((t) => same(t?.nonce, nonce) && same(t?.fromAddress, from) && isGatewayTransferId(t?.id)) ?? null);
    },
  };
}

// ── The buyer's own balance: putting money in and taking it out ─────────
//
// Deposit: the owner signs USDC's `receiveWithAuthorization` for the GatewayWallet (only that contract can use the signature);
// anyone may submit it. Usable once Circle sees the deposit as final (13–19 minutes on Base).
// Withdrawal: the owner signs a "burn intent"; Circle answers with an attestation that anyone may hand to the GatewayMinter,
// which pays out right away. An attestation nobody uses expires after 10 minutes and the money goes back to the balance. Circle
// takes a fixed fee (about 0.01 USDC on Base) out of the balance on top.

export const gatewayWalletAbi = parseAbi([
  "function depositWithAuthorization(address token, address from, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)",
  "function availableBalance(address token, address depositor) view returns (uint256)",
]);
export const gatewayMinterAbi = parseAbi([
  "function gatewayMint(bytes attestationPayload, bytes signature)",
  "function isTransferSpecHashUsed(bytes32 transferSpecHash) view returns (bool)",
]);

const need = (n: NetworkInfo) => {
  if (!n.gateway) throw new Error(`Circle Gateway isn't available on ${n.name}`);
  return n.gateway;
};

export type GatewayDepositMessage = { from: Address; to: Address; value: bigint; validAfter: bigint; validBefore: bigint; nonce: Hex };
/** What the agent signs to move `value` of its USDC into its Circle Gateway balance. */
export function gatewayDepositTypedData(n: NetworkInfo, m: { from: Address; value: bigint; validAfter?: bigint; validBefore: bigint; nonce: Hex }) {
  const message: GatewayDepositMessage = { from: m.from, to: getAddress(need(n).wallet), value: m.value, validAfter: m.validAfter ?? 0n, validBefore: m.validBefore, nonce: m.nonce };
  return {
    domain: { name: n.usdc.eip712.name, version: n.usdc.eip712.version, chainId: n.chain.id, verifyingContract: getAddress(n.usdc.address) },
    types: { ReceiveWithAuthorization: authorizationTypes.TransferWithAuthorization },
    primaryType: "ReceiveWithAuthorization" as const,
    message,
  };
}

/** Circle's description of a withdrawal; its hash is the withdrawal's single-use id on-chain. */
export type GatewayTransferSpec = {
  version: number; sourceDomain: number; destinationDomain: number; sourceContract: Hex; destinationContract: Hex; sourceToken: Hex; destinationToken: Hex;
  sourceDepositor: Hex; destinationRecipient: Hex; sourceSigner: Hex; destinationCaller: Hex; value: bigint; salt: Hex; hookData: Hex;
};
export type GatewayBurnIntent = { maxBlockHeight: bigint; maxFee: bigint; spec: GatewayTransferSpec };

const bytes32 = (a: string) => pad(a.toLowerCase() as Hex, { size: 32 });

/** From an address's Gateway balance to its own wallet on the same network. */
export function gatewayWithdrawalSpec(n: NetworkInfo, owner: Address, value: bigint, salt: Hex): GatewayTransferSpec {
  const g = need(n);
  return {
    version: 1, sourceDomain: g.domain, destinationDomain: g.domain, sourceContract: bytes32(g.wallet), destinationContract: bytes32(g.minter),
    sourceToken: bytes32(n.usdc.address), destinationToken: bytes32(n.usdc.address), sourceDepositor: bytes32(owner), destinationRecipient: bytes32(owner),
    sourceSigner: bytes32(owner), destinationCaller: zeroHash, value, salt, hookData: "0x",
  };
}

const SPEC_FIELDS = [
  ["version", "uint32"], ["sourceDomain", "uint32"], ["destinationDomain", "uint32"], ["sourceContract", "bytes32"], ["destinationContract", "bytes32"],
  ["sourceToken", "bytes32"], ["destinationToken", "bytes32"], ["sourceDepositor", "bytes32"], ["destinationRecipient", "bytes32"],
  ["sourceSigner", "bytes32"], ["destinationCaller", "bytes32"], ["value", "uint256"], ["salt", "bytes32"],
] as const;
export const gatewayBurnTypes = {
  TransferSpec: [...SPEC_FIELDS.map(([name, type]) => ({ name, type })), { name: "hookData", type: "bytes" }],
  BurnIntent: [{ name: "maxBlockHeight", type: "uint256" }, { name: "maxFee", type: "uint256" }, { name: "spec", type: "TransferSpec" }],
} as const;
export const GATEWAY_BURN_DOMAIN = { name: "GatewayWallet", version: "1" } as const;

/** What an address signs to bring `value` from its Gateway balance to its own wallet on the same network. */
export function gatewayBurnTypedData(n: NetworkInfo, owner: Address, w: { value: bigint; salt: Hex; maxFee: bigint; maxBlockHeight: bigint }) {
  const message: GatewayBurnIntent = { maxBlockHeight: w.maxBlockHeight, maxFee: w.maxFee, spec: gatewayWithdrawalSpec(n, owner, w.value, w.salt) };
  return { domain: GATEWAY_BURN_DOMAIN, types: gatewayBurnTypes, primaryType: "BurnIntent" as const, message };
}

// Byte layouts of Circle's contracts (circlefin/evm-gateway-contracts, src/lib/TransferSpec.sol and Attestations.sol).
const SPEC_MAGIC = "0xca85def7";
const ATTESTATION_MAGIC = "0xff6fb334";
const SPEC_BYTES = 340; // without hook data

/** keccak256 of the encoded spec: what `isTransferSpecHashUsed` of the GatewayMinter is asked with. */
export function gatewaySpecHash(s: GatewayTransferSpec): Hex {
  const values = SPEC_FIELDS.map(([k]) => s[k]);
  return keccak256(concat([SPEC_MAGIC, encodePacked(SPEC_FIELDS.map(([, t]) => t), values as never), toHex(size(s.hookData), { size: 4 }), s.hookData]));
}

/** Reads a single attestation (not a set). null = not one, or a shape we don't know. */
export function parseGatewayAttestation(payload: Hex): { maxBlockHeight: bigint; spec: GatewayTransferSpec } | null {
  const b = hexToBytes(payload);
  const num = (from: number, len: number) => bytesToBigInt(b.subarray(from, from + len));
  if (b.length !== 40 + SPEC_BYTES || slice(payload, 0, 4) !== ATTESTATION_MAGIC || num(36, 4) !== BigInt(SPEC_BYTES) || slice(payload, 40, 44) !== SPEC_MAGIC) return null;
  let at = 44;
  const spec: Record<string, unknown> = { hookData: "0x" };
  for (const [name, type] of SPEC_FIELDS) {
    const len = type === "uint32" ? 4 : 32;
    spec[name] = type === "uint32" ? Number(num(at, len)) : type === "uint256" ? num(at, len) : bytesToHex(b.subarray(at, at + len));
    at += len;
  }
  if (num(at, 4) !== 0n) return null; // no hook data in ours
  return { maxBlockHeight: num(4, 32), spec: spec as GatewayTransferSpec };
}

/** Is this attestation a plain withdrawal of `owner`'s Gateway balance to its own wallet on this network? */
export function isOwnWithdrawal(n: NetworkInfo, spec: GatewayTransferSpec, owner: Address): boolean {
  return gatewaySpecHash(spec) === gatewaySpecHash(gatewayWithdrawalSpec(n, owner, spec.value, spec.salt));
}

/** Circle's calls about an address's own balance. Errors as in `GatewayApi`: a `GatewayRequestError` = refused, anything else = no clear answer. */
export interface GatewayAccountApi {
  /** What the address can spend right now (deposits Circle doesn't see as final yet aren't in it). */
  balance(owner: Address): Promise<bigint>;
  /** The same, plus payments received that Circle hasn't settled into the balance yet. */
  holdings(owner: Address): Promise<{ balance: bigint; pending: bigint }>;
  /** The burn intent to sign for this withdrawal: Circle's fee limit and how long the intent must stay valid. */
  quote(spec: GatewayTransferSpec): Promise<GatewayBurnIntent>;
  /** Hands in the signed burn intent. From here on the money is out of the balance, unless the attestation expires unused. `fee`: what Circle takes. */
  withdraw(intent: GatewayBurnIntent, signature: Hex): Promise<{ attestation: Hex; signature: Hex; fee: bigint }>;
}

const UNIT = /^\d{1,20}(\.\d{1,18})?$/;
const usdcUnits = (v: unknown, what: string): bigint => {
  if (typeof v !== "string" || !UNIT.test(v)) throw new Error(`Circle Gateway ${what}: unexpected answer`);
  const [whole, frac = ""] = v.split(".");
  return parseUnits(`${whole}.${frac.slice(0, 6).padEnd(6, "0")}`, 6);
};
const isHexData = (v: unknown): v is Hex => typeof v === "string" && /^0x([0-9a-fA-F]{2})+$/.test(v);

export function gatewayAccountApi(n: NetworkInfo, opts: ApiOptions = {}): GatewayAccountApi {
  const g = need(n);
  const call = caller(g.api, opts);
  return {
    async balance(owner) {
      return (await this.holdings(owner)).balance;
    },
    async holdings(owner) {
      const a = (await call("/v1/balances", { token: "USDC", sources: [{ domain: g.domain, depositor: owner }] })) as { balances?: unknown };
      if (!Array.isArray(a.balances)) throw new Error("Circle Gateway balances: unexpected answer");
      const row = (a.balances as { domain?: unknown; depositor?: unknown; balance?: unknown; pendingBatch?: unknown }[]).find((b) => Number(b?.domain) === g.domain && String(b?.depositor).toLowerCase() === owner.toLowerCase());
      // `pendingBatch` isn't in Circle's API reference: it's only shown to sellers, and a value we can't read never costs the balance.
      const batch = row?.pendingBatch;
      return { balance: row ? usdcUnits(row.balance, "balances") : 0n, pending: typeof batch === "string" && UNIT.test(batch) ? usdcUnits(batch, "balances") : 0n };
    },
    async quote(spec) {
      const a = (await call("/v1/estimate", [{ spec }])) as { body?: { burnIntent?: { maxFee?: unknown; maxBlockHeight?: unknown } }[] };
      const q = (Array.isArray(a) ? a : a.body)?.[0]?.burnIntent;
      const uint = (v: unknown) => typeof v === "string" && /^\d{1,78}$/.test(v);
      if (!uint(q?.maxFee) || !uint(q?.maxBlockHeight)) throw new Error("Circle Gateway estimate: unexpected answer");
      return { maxBlockHeight: BigInt(q!.maxBlockHeight as string), maxFee: BigInt(q!.maxFee as string), spec }; // never Circle's copy of the spec
    },
    async withdraw(intent, signature) {
      const a = (await call("/v1/transfer", [{ burnIntent: intent, signature }])) as { attestation?: unknown; signature?: unknown; fees?: { total?: unknown } };
      if (!isHexData(a.attestation) || !isHexData(a.signature)) throw new Error("Circle Gateway transfer: unexpected answer");
      let fee = intent.maxFee;
      try {
        fee = usdcUnits(a.fees?.total, "transfer");
      } catch {
        // no readable fee: the most it can be
      }
      return { attestation: a.attestation, signature: a.signature, fee: fee < intent.maxFee ? fee : intent.maxFee };
    },
  };
}
