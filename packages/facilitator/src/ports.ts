// Facilitator'ın dış dünyaya açılan kapıları ("port"lar).
//
// Doğrulama ve tahsilat mantığı zincire, cüzdana ya da veritabanına DOĞRUDAN dokunmaz;
// bu arayüzler üzerinden konuşur. Bunun iki faydası var:
//   1. Testlerde gerçek zincir yerine sahte (fake) bir uygulama verip her senaryoyu
//      saniyeler içinde, gas harcamadan deneyebiliriz.
//   2. Aynı çekirdek hem ayrı bir HTTP servisinde hem de bir sunucunun içinde gömülü çalışır.

import type { Address, Hex } from "viem";

// Agent'ın imzaladığı çek, zincire gidecek tiplerle (bigint).
export type Authorization = {
  from: Address;
  to: Address;
  value: bigint;
  validAfter: bigint;
  validBefore: bigint;
  nonce: Hex;
};

export type SimulationResult = { ok: true } | { ok: false; message: string };

// Sadece OKUMA: imza, gas, durum değişikliği yok.
export interface ChainReader {
  getCode(address: Address): Promise<Hex | undefined>;
  authorizationState(asset: Address, from: Address, nonce: Hex): Promise<boolean>;
  balanceOf(asset: Address, owner: Address): Promise<bigint>;
  // transferWithAuthorization'ı GÖNDERMEDEN dener (eth_call).
  simulateTransfer(asset: Address, auth: Authorization, signature: Hex): Promise<SimulationResult>;
}

export type TransferLog = { from: Address; to: Address; value: bigint };

export type Receipt = {
  status: "success" | "reverted";
  transfers: TransferLog[]; // makbuzdaki, ilgili token kontratına ait Transfer olayları
};

// YAZMA: facilitator'ın relayer cüzdanıyla işlem gönderir ve gas öder.
export interface ChainWriter {
  readonly address: Address; // /supported'da "signers" olarak ilan edilir
  sendTransfer(asset: Address, auth: Authorization, signature: Hex): Promise<Hex>;
  // Makbuzu bekler; süre dolarsa null döner (işlem hâlâ yolda olabilir).
  waitForReceipt(asset: Address, hash: Hex, timeoutMs: number): Promise<Receipt | null>;
}

// Tahsilat kaydı. Anahtar (payer + nonce): EIP-3009'da bir nonce bir adres için tek kullanımlıktır,
// yani aynı anahtar = aynı çek.
export type SettlementStatus = "submitting" | "pending" | "success" | "failed";

export type SettlementRecord = {
  key: string;
  network: string;
  payer: Address;
  payTo: Address;
  asset: Address;
  amount: string;
  status: SettlementStatus;
  txHash?: Hex;
  errorReason?: string;
  errorMessage?: string;
};

export interface SettlementStore {
  get(key: string): Promise<SettlementRecord | undefined>;
  // Atomik "sahiplen": kayıt yoksa ya da önceki deneme "failed" ise yazar ve true döner.
  // Başka bir istek bu çeki zaten işliyorsa (submitting/pending/success) false döner.
  // Aynı çekin iki kez zincire gönderilmesini engelleyen kilit budur.
  claim(record: SettlementRecord): Promise<boolean>;
  update(key: string, patch: Partial<Omit<SettlementRecord, "key">>): Promise<void>;
}

export function settlementKey(payer: string, nonce: string): string {
  return `${payer.toLowerCase()}:${nonce.toLowerCase()}`;
}
