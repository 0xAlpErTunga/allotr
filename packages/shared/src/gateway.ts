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

import { getAddress, type Address, type Hex, type TypedDataDomain } from "viem";
import type { NetworkInfo } from "./networks.ts";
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

export function gatewayApi(baseUrl: string, opts: { fetch?: typeof fetch; timeoutMs?: number } = {}): GatewayApi {
  const base = baseUrl.replace(/\/+$/, "");
  const doFetch = opts.fetch ?? fetch;

  async function call(path: string, body?: unknown): Promise<Record<string, unknown>> {
    const res = await doFetch(`${base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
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
    return json as Record<string, unknown>;
  }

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
