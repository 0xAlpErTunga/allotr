// x402 v2 protokol tipleri: facilitator, sunucu ve istemcinin ortak dili.
// Alan adları spesifikasyonla birebir aynıdır (docs/research/x402-spec.md §1.2-1.5, §4).
// Sayılar JSON'da kayıpsız taşınsın diye "decimal string" olarak durur ("10000" = 0.01 USDC).

import type { Address, Hex } from "viem";

export const X402_VERSION = 2 as const;

// HTTP başlıkları (v2). Değerleri base64(JSON) şeklindedir.
export const HEADERS = {
  paymentRequired: "PAYMENT-REQUIRED", // sunucu → istemci (402 cevabında)
  paymentSignature: "PAYMENT-SIGNATURE", // istemci → sunucu (imzalı çek)
  paymentResponse: "PAYMENT-RESPONSE", // sunucu → istemci (tahsilat sonucu)
} as const;

export type ResourceInfo = {
  url: string;
  description?: string;
  mimeType?: string;
  serviceName?: string;
  tags?: string[];
  iconUrl?: string;
};

// Sunucunun "şu şartlarla ödeme kabul ediyorum" dediği tek bir seçenek.
export type PaymentRequirements = {
  scheme: string; // "exact": tam olarak bu tutar
  network: string; // CAIP-2: "eip155:84532"
  amount: string; // en küçük birimle, decimal string
  asset: string; // token kontrat adresi
  payTo: string; // parayı alacak adres
  maxTimeoutSeconds: number; // imzanın en fazla ne kadar geçerli olacağı
  extra?: {
    name?: string; // EIP-712 domain adı (eip3009 için zorunlu)
    version?: string; // EIP-712 domain sürümü (eip3009 için zorunlu)
    assetTransferMethod?: "eip3009" | "permit2" | "erc7710";
    paymentFlow?: "authorization" | "upfront" | "escrow";
    [key: string]: unknown;
  };
};

// 402 cevabının PAYMENT-REQUIRED başlığında giden yapı.
export type PaymentRequired = {
  x402Version: typeof X402_VERSION;
  error?: string;
  resource: ResourceInfo;
  accepts: PaymentRequirements[];
  extensions?: Record<string, unknown>;
};

// "exact" şemasının EVM/EIP-3009 yükü: agent'ın imzaladığı çek.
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

// İstemcinin PAYMENT-SIGNATURE başlığında gönderdiği yapı.
export type PaymentPayload = {
  x402Version: typeof X402_VERSION;
  resource?: ResourceInfo;
  accepted: PaymentRequirements; // istemcinin seçtiği accepts[] öğesinin aynısı
  payload: ExactEvmPayload;
  extensions?: Record<string, unknown>;
};

// Facilitator API: /verify ve /settle aynı gövdeyi alır.
export type FacilitatorRequest = {
  x402Version: typeof X402_VERSION;
  paymentPayload: PaymentPayload;
  paymentRequirements: PaymentRequirements;
};

export type VerifyResponse = {
  isValid: boolean;
  invalidReason?: string; // makinenin okuyacağı kod
  invalidMessage?: string; // insanın okuyacağı açıklama
  payer?: string;
};

export type SettleResponse = {
  success: boolean;
  errorReason?: string;
  errorMessage?: string;
  payer?: string;
  transaction: string; // tx hash; hiçbir şey gönderilmediyse ""
  network: string;
  amount?: string;
};

export type SupportedResponse = {
  kinds: { x402Version: number; scheme: string; network: string; extra?: Record<string, unknown> }[];
  extensions: string[];
  signers: Record<string, string[]>;
};

// Hata kodları. Spesifikasyondaki ve referans koddaki (upstream) dizgilerle aynı;
// "(ours)" ile işaretli olanlar bizim ek sertleştirmelerimiz.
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
  unsupportedSignature: "invalid_exact_evm_unsupported_signature", // (ours) akıllı cüzdan imzaları
  smartWalletUnsupported: "invalid_exact_evm_smart_wallet_unsupported", // (ours)
  recipientMismatch: "invalid_exact_evm_payload_recipient_mismatch",
  valueMismatch: "invalid_exact_evm_payload_authorization_value_mismatch",
  validBefore: "invalid_exact_evm_payload_authorization_valid_before",
  validAfter: "invalid_exact_evm_payload_authorization_valid_after",
  nonCanonicalSignature: "invalid_exact_evm_non_canonical_signature",
  badSignature: "invalid_exact_evm_signature",
  assetNotContract: "asset_not_deployed_contract",
  nonceUsed: "invalid_exact_evm_nonce_already_used",
  insufficientFunds: "insufficient_funds",
  simulationFailed: "invalid_exact_evm_transaction_simulation_failed",
  txFailed: "invalid_exact_evm_transaction_failed",
  transferEventMismatch: "invalid_exact_evm_transfer_event_mismatch",
  settlementPending: "settlement_pending",
  settlementInProgress: "settlement_in_progress", // (ours) aynı çek şu an başka bir istekte işleniyor
  unexpectedSettle: "unexpected_settle_error",
} as const;

// Başlık değerleri: standart base64 (base64url değil) içinde UTF-8 JSON.
export function encodeHeader(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64");
}

export function decodeHeader<T>(value: string): T {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new Error("geçersiz base64 başlık değeri");
  return JSON.parse(Buffer.from(value, "base64").toString("utf8")) as T;
}
