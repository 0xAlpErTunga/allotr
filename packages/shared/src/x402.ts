// x402 v2 protocol types: the shared language of the facilitator, server and client.
// Field names match the specification exactly (docs/research/x402-spec.md §1.2-1.5, §4).
// Numbers are kept as "decimal strings" so they travel through JSON losslessly ("10000" = 0.01 USDC).

import type { Address, Hex } from "viem";

export const X402_VERSION = 2 as const;

// HTTP headers (v2). Values are base64(JSON).
export const HEADERS = {
  paymentRequired: "PAYMENT-REQUIRED", // server → client (in the 402 response)
  paymentSignature: "PAYMENT-SIGNATURE", // client → server (the signed check)
  paymentResponse: "PAYMENT-RESPONSE", // server → client (settlement result)
} as const;

export type ResourceInfo = {
  url: string;
  description?: string;
  mimeType?: string;
  serviceName?: string;
  tags?: string[];
  iconUrl?: string;
};

// A single option where the server says "I accept payment on these terms".
export type PaymentRequirements = {
  scheme: string; // "exact": exactly this amount
  network: string; // CAIP-2: "eip155:84532"
  amount: string; // in the smallest unit, decimal string
  asset: string; // token contract address
  payTo: string; // address receiving the money
  maxTimeoutSeconds: number; // how long the signature may be valid at most
  extra?: {
    name?: string; // EIP-712 domain name (required for eip3009)
    version?: string; // EIP-712 domain version (required for eip3009)
    assetTransferMethod?: "eip3009" | "permit2" | "erc7710";
    paymentFlow?: "authorization" | "upfront" | "escrow";
    [key: string]: unknown;
  };
};

/**
 * Is the offer's payment flow one an `exact` payment can use (spec §6.1)? "authorization" (the default when nothing is said):
 * the money moves after the work; "upfront": before it. "escrow" and names we don't know: a client must not sign for them and
 * a facilitator must refuse them.
 */
export function isSupportedFlow(r: Pick<PaymentRequirements, "extra">): boolean {
  const flow: unknown = r.extra?.paymentFlow ?? "authorization";
  return flow === "authorization" || flow === "upfront";
}

// The structure sent in the PAYMENT-REQUIRED header of a 402 response.
export type PaymentRequired = {
  x402Version: typeof X402_VERSION;
  error?: string;
  resource: ResourceInfo;
  accepts: PaymentRequirements[];
  extensions?: Record<string, unknown>;
};

// The EVM/EIP-3009 payload of the "exact" scheme: the check the agent signs.
export type ExactEvmPayload = {
  signature: Hex;
  authorization: {
    from: Address;
    to: Address;
    value: string;
    validAfter: string;
    validBefore: string;
    nonce: Hex;
  };
};

// The Solana payload of the "exact" scheme: a whole transaction, base64, signed by the buyer; the fee payer's signature is
// still missing. `PaymentPayload.payload` keeps the EVM type (every EVM path reads it); Solana code narrows it to this one.
export type ExactSvmPayload = { transaction: string };

// The structure the client sends in the PAYMENT-SIGNATURE header.
export type PaymentPayload = {
  x402Version: typeof X402_VERSION;
  resource?: ResourceInfo;
  accepted: PaymentRequirements; // identical to the accepts[] entry the client chose
  payload: ExactEvmPayload;
  extensions?: Record<string, unknown>;
};

// Facilitator API: /verify and /settle take the same body.
export type FacilitatorRequest = {
  x402Version: typeof X402_VERSION;
  paymentPayload: PaymentPayload;
  paymentRequirements: PaymentRequirements;
};

export type VerifyResponse = {
  isValid: boolean;
  invalidReason?: string; // machine-readable code
  invalidMessage?: string; // human-readable explanation
  payer?: string;
};

export type SettleResponse = {
  success: boolean;
  errorReason?: string;
  errorMessage?: string;
  payer?: string;
  transaction: string; // tx hash; "" if nothing was sent
  network: string;
  amount?: string;
};

export type SupportedResponse = {
  kinds: { x402Version: number; scheme: string; network: string; extra?: Record<string, unknown> }[];
  extensions: string[];
  signers: Record<string, string[]>;
};

// Error codes. Identical to the strings in the specification and the reference (upstream) code;
// those marked "(ours)" are our own extra hardening.
export const ERR = {
  invalidVersion: "invalid_x402_version",
  invalidPayload: "invalid_payload",
  invalidRequirements: "invalid_payment_requirements",
  unsupportedScheme: "unsupported_scheme",
  invalidNetwork: "invalid_network",
  schemeMismatch: "invalid_exact_evm_scheme",
  networkMismatch: "invalid_exact_evm_network_mismatch",
  missingDomain: "invalid_exact_evm_missing_eip712_domain",
  acceptedMismatch: "invalid_exact_evm_accepted_mismatch", // (ours)
  badEvmPayload: "invalid_exact_evm_payload",
  unsupportedSignature: "invalid_exact_evm_unsupported_signature", // (ours) smart-wallet signatures
  smartWalletUnsupported: "invalid_exact_evm_smart_wallet_unsupported", // (ours)
  recipientMismatch: "invalid_exact_evm_payload_recipient_mismatch",
  valueMismatch: "invalid_exact_evm_payload_authorization_value_mismatch",
  validBefore: "invalid_exact_evm_payload_authorization_valid_before",
  validAfter: "invalid_exact_evm_payload_authorization_valid_after",
  nonCanonicalSignature: "invalid_exact_evm_non_canonical_signature",
  badSignature: "invalid_exact_evm_signature",
  assetNotContract: "asset_not_deployed_contract",
  assetNotAllowed: "invalid_exact_evm_asset_not_allowed", // (ours) only the configured token per network (USDC)
  nonceUsed: "invalid_exact_evm_nonce_already_used",
  insufficientFunds: "insufficient_funds",
  facilitatorNoGas: "invalid_exact_evm_facilitator_insufficient_balance", // our own wallet can't pay the gas; the payment is valid
  simulationFailed: "invalid_exact_evm_transaction_simulation_failed",
  txFailed: "invalid_exact_evm_transaction_failed",
  transferEventMismatch: "invalid_exact_evm_transfer_event_mismatch",
  settlementPending: "settlement_pending",
  // (ours) not settled yet and no transaction hash to give: another request is settling the same check, or the send's outcome
  // isn't known. The spec requires a hash with settlement_pending, so this one is used when there is none.
  settlementInProgress: "settlement_in_progress",
  duplicateSettlement: "duplicate_settlement", // (ours) this check was already settled for another request; no second delivery
  addressNotAllowed: "address_not_allowed", // (ours) the payer or the payee is on a sanctions list
  sellerClosed: "seller_closed", // (ours) Allotr closed this seller after a review
  // Not about the payment: the facilitator couldn't find out (the chain can't be read …). Nothing was sent; the same payment can be tried again.
  unexpectedVerify: "unexpected_verify_error",
  unexpectedSettle: "unexpected_settle_error",
} as const;

// Solana (exact scheme): the reference package's strings (@x402/svm 2.35.0); "(ours)" = no string there for it. Codes that
// aren't about a network (invalid_network, duplicate_settlement, settlement_pending, insufficient_funds …) stay in ERR.
export const SVM_ERR = {
  unsupportedScheme: "invalid_exact_svm_unsupported_scheme",
  networkMismatch: "invalid_exact_svm_network_mismatch",
  acceptedMismatch: "invalid_exact_svm_accepted_mismatch", // (ours)
  assetNotAllowed: "invalid_exact_svm_asset_not_allowed", // (ours)
  missingFeePayer: "invalid_exact_svm_payload_missing_fee_payer",
  feePayerNotManaged: "invalid_exact_svm_fee_payer_not_managed_by_facilitator",
  splitCountExceeded: "split_count_exceeded",
  splitsInvalid: "invalid_exact_svm_splits_invalid",
  ataCreationNotAuthorized: "split_ata_creation_not_authorized",
  badPayload: "invalid_exact_svm_payload_transaction",
  notDecodable: "invalid_exact_svm_payload_transaction_could_not_be_decoded",
  tooLarge: "invalid_exact_svm_payload_transaction_size_exceeded",
  unsupportedVersion: "unsupported_transaction_version",
  lookupTables: "invalid_exact_svm_payload_address_lookup_tables", // (ours)
  signerCount: "invalid_exact_svm_payload_excessive_signers",
  feePayerMismatch: "invalid_exact_svm_fee_payer_mismatch",
  badSignature: "invalid_exact_svm_payload_signature_invalid",
  feePayerInInstruction: "invalid_exact_svm_payload_transaction_fee_payer_transferring_funds",
  unknownInstruction: "invalid_exact_svm_payload_unknown_instruction",
  badLighthouse: "invalid_exact_svm_payload_invalid_lighthouse_instruction",
  instructionOrder: "invalid_exact_svm_payload_transaction_instructions_order",
  computeLimitInstruction: "invalid_exact_svm_payload_transaction_instructions_compute_limit_instruction",
  computeLimitTooHigh: "invalid_exact_svm_payload_transaction_instructions_compute_limit_instruction_too_high",
  computePriceInstruction: "invalid_exact_svm_payload_transaction_instructions_compute_price_instruction",
  computePriceTooHigh: "invalid_exact_svm_payload_transaction_instructions_compute_price_instruction_too_high",
  noTransfer: "invalid_exact_svm_payload_no_transfer_instruction",
  mintMismatch: "invalid_exact_svm_payload_mint_mismatch",
  recipientMismatch: "invalid_exact_svm_payload_recipient_mismatch",
  amountMismatch: "invalid_exact_svm_payload_amount_mismatch",
  sourceMismatch: "invalid_exact_svm_payload_source_mismatch", // (ours) not the buyer's own USDC account
  memoCount: "invalid_exact_svm_payload_memo_count",
  memoMismatch: "invalid_exact_svm_payload_memo_mismatch",
  payerNotAllowed: "invalid_exact_svm_payer_not_allowed", // (ours) our own wallet, or too many payments that failed on-chain
  recipientAtaMissing: "invalid_exact_svm_recipient_ata_missing",
  accountUnusable: "invalid_exact_svm_token_account_unusable", // (ours) frozen, or handed over to another owner
  blockhashExpired: "invalid_exact_svm_payload_blockhash_expired", // (ours)
  simulationFailed: "invalid_exact_svm_transaction_simulation_failed",
  facilitatorNoSol: "invalid_exact_svm_facilitator_insufficient_balance", // (ours) our wallet can't pay the network fee; the payment is valid
  txFailed: "invalid_exact_svm_transaction_failed",
} as const;

// Header values: UTF-8 JSON inside standard base64 (not base64url).
export function encodeHeader(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64");
}

export function decodeHeader<T>(value: string): T {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new Error("invalid base64 header value");
  return JSON.parse(Buffer.from(value, "base64").toString("utf8")) as T;
}
