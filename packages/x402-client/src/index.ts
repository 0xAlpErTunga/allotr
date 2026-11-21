import type { Address, Chain, PublicClient, Transport } from "viem";
import { eip3009Abi, NETWORK, USDC, chain } from "@40two/shared";
import type { AllowedAsset } from "./policy.ts";
import type { AuthorizationChecker } from "./ledger.ts";

export { createPaidFetch, PolicyRejectedError, type PaidFetch, type PaidFetchOptions, type PaymentEvent, type Signer } from "./fetch.ts";
export { selectRequirement, usdc, type Policy, type AllowedAsset, type Rejection, type ConfirmInfo } from "./policy.ts";
export { Ledger, MemoryLedgerStore, BudgetExceededError, type LedgerEntry, type LedgerStore, type LedgerStatus, type AuthorizationChecker } from "./ledger.ts";

// Projenin varsayılan ağı/token'ı: Base Sepolia test USDC.
export const BASE_SEPOLIA_USDC: AllowedAsset = {
  network: NETWORK,
  chainId: chain.id,
  asset: USDC.address,
  decimals: USDC.decimals,
  symbol: "USDC",
};

// reconcile() için: USDC kontratına "bu çek kullanıldı mı?" diye sorar.
export function viemAuthorizationChecker(client: PublicClient<Transport, Chain>): AuthorizationChecker {
  return (asset: Address, payer: Address, nonce) =>
    client.readContract({ address: asset, abi: eip3009Abi, functionName: "authorizationState", args: [payer, nonce] });
}
