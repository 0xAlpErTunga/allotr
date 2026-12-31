// The facilitator's gateways to the outside world ("ports").
//
// The verification and settlement logic never touches the chain, the wallet or the database DIRECTLY;
// it talks through these interfaces. This has two benefits:
//   1. In tests we pass a fake implementation instead of the real chain and can try every scenario
//      in seconds without spending gas.
//   2. The same core runs both in a separate HTTP service and embedded inside a server.

import type { Address, Hex } from "viem";

// The check the agent signed, with the types that go to the chain (bigint).
export type Authorization = {
  from: Address;
  to: Address;
  value: bigint;
  validAfter: bigint;
  validBefore: bigint;
  nonce: Hex;
};

export type SimulationResult = { ok: true } | { ok: false; message: string };

// READ ONLY: no signatures, no gas, no state changes.
export interface ChainReader {
  getCode(address: Address): Promise<Hex | undefined>;
  authorizationState(asset: Address, from: Address, nonce: Hex): Promise<boolean>;
  balanceOf(asset: Address, owner: Address): Promise<bigint>;
  // Tries transferWithAuthorization WITHOUT sending it (eth_call).
  // Throws when the chain can't be read; { ok: false } only when the token refuses the transfer.
  simulateTransfer(asset: Address, auth: Authorization, signature: Hex): Promise<SimulationResult>;
  // The transaction in which the token logged AuthorizationUsed(authorizer, nonce), searched between two unix times (seconds);
  // null if there's none in that window. A used nonce alone doesn't say the money moved (cancelAuthorization uses it too):
  // this log does, and its transaction's receipt is then checked like any settlement.
  findAuthorizationUsed(asset: Address, authorizer: Address, nonce: Hex, window: { since: number; until: number }): Promise<Hex | null>;
}

export type TransferLog = { from: Address; to: Address; value: bigint };

export type Receipt = {
  status: "success" | "reverted";
  transfers: TransferLog[]; // Transfer events in the receipt that belong to the relevant token contract
  sender?: Address; // who sent the transaction; tells our own transaction from one somebody else sent with the same check
  gasCostWei?: bigint; // what it cost its sender (execution + L1 data fee)
};

/** A settlement transaction that was mined but reverted: its gas is spent and no money moved. */
export type RevertedSettlement = { txHash: Hex; payer: Address; owner?: string; gasCostWei: bigint };

// WRITE: sends transactions with the facilitator's relayer wallet and pays the gas.
export interface ChainWriter {
  readonly address: Address; // announced as "signers" in /supported
  // `signed` is awaited between signing and sending: when it throws, nothing is sent.
  sendTransfer(asset: Address, auth: Authorization, signature: Hex, signed?: (hash: Hex) => Promise<void>): Promise<Hex>;
  // Waits for the receipt; returns null on timeout (the transaction may still be in flight).
  waitForReceipt(asset: Address, hash: Hex, timeoutMs: number): Promise<Receipt | null>;
}

// Settlement record. Key (payer + nonce): in EIP-3009 a nonce is single-use per address,
// so the same key = the same check.
export type SettlementStatus = "submitting" | "pending" | "success" | "failed";

export type SettlementRecord = {
  key: string;
  network: string;
  payer: Address;
  payTo: Address;
  asset: Address;
  amount: string;
  status: SettlementStatus;
  txHash?: Hex | string; // the transaction hash; for a Circle Gateway payment, Circle's transfer id (a UUID)
  errorReason?: string;
  errorMessage?: string;
  // Who handed the check in (the service's account of the caller). Only that caller moves the record on and gets the result.
  // Not set: the facilitator is embedded in one server, or the record was written before this was stored.
  owner?: string;
  updatedAt?: number; // unix seconds of the last write (set by the store): how long a record has been waiting
};

export interface SettlementStore {
  get(key: string): Promise<SettlementRecord | undefined>;
  // Atomic "claim": writes and returns true if there's no record or the previous attempt is "failed" (a failed check belongs to
  // nobody: a store drops the owner with that status, so whoever claims it next owns it).
  // Returns false if another request is already processing this check (submitting/pending/success).
  // This is the lock that prevents the same check from being sent to the chain twice.
  claim(record: SettlementRecord): Promise<boolean>;
  update(key: string, patch: Partial<Omit<SettlementRecord, "key">>): Promise<void>;
  // Atomic compare-and-set: applies the patch ONLY if the record's status is currently `from`; true if it did.
  // Used so that exactly one request moves a "pending" check to its final state (and only that one reports success).
  // `owner`: also only if the record is this owner's or has none (a failed check may have been claimed by someone else since).
  // `txHash`: also only if this is the transaction in the record. The same check can be sent again after a failed transaction, and
  // a request that was waiting for the earlier one says nothing about the later one.
  transition(key: string, from: SettlementStatus, patch: Partial<Omit<SettlementRecord, "key">>, owner?: string, txHash?: string): Promise<boolean>;
}

/** The record was handed in by another caller than `owner`. */
export const isOthers = (rec: Pick<SettlementRecord, "owner">, owner: string | undefined) => rec.owner !== undefined && rec.owner !== owner;

export function settlementKey(payer: string, nonce: string): string {
  return `${payer.toLowerCase()}:${nonce.toLowerCase()}`;
}
