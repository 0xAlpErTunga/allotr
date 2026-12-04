import { getAddress, isHash, parseEventLogs, type Address, type Chain, type PublicClient, type Transport } from "viem";
import { eip3009Abi, NETWORK, USDC, chain } from "@allotrxyz/shared";
import type { AllowedAsset } from "./policy.ts";
import type { AuthorizationChecker, SettlementVerifier } from "./ledger.ts";

export { createPaidFetch, PolicyRejectedError, type PaidFetch, type PaidFetchOptions, type PaymentEvent, type Signer } from "./fetch.ts";
export { selectRequirement, usdc, type Policy, type AllowedAsset, type Rejection, type ConfirmInfo } from "./policy.ts";
export { Ledger, MemoryLedgerStore, BudgetExceededError, type LedgerEntry, type LedgerStore, type LedgerStatus, type AuthorizationChecker, type SettlementVerifier, type ReconcileResult } from "./ledger.ts";
export { createSpendingWallet, TopUpError, type SpendingWallet, type SpendingWalletOptions, type SpendingWalletLimits, type RefundOutcome } from "./spending-wallet.ts";
export { Blocklist, MemoryBlocklistStore, DEFAULT_STRIKE_POLICY, TRANSPORT_ERROR_REASON, describeBan, type BlockRecord, type Strike, type StrikePolicy, type StrikeOutcome, type BlocklistStore } from "./blocklist.ts";

// The project's default network/token: Base Sepolia test USDC.
export const BASE_SEPOLIA_USDC: AllowedAsset = {
  network: NETWORK,
  chainId: chain.id,
  asset: USDC.address,
  decimals: USDC.decimals,
  symbol: "USDC",
};

// For reconcile(): asks the USDC contract "has this check been used?"
export function viemAuthorizationChecker(client: PublicClient<Transport, Chain>): AuthorizationChecker {
  return (asset: Address, payer: Address, nonce) =>
    client.readContract({ address: asset, abi: eip3009Abi, functionName: "authorizationState", args: [payer, nonce] });
}

// For reconcile(): did the hash the server gave as "transaction in flight" really cash THIS check?
// Looks for the AuthorizationUsed(payer, nonce) event from the token contract in the receipt.
export function viemSettlementVerifier(client: PublicClient<Transport, Chain>): SettlementVerifier {
  return async (entry, txHash) => {
    if (!isHash(txHash)) return false;
    const receipt = await client.getTransactionReceipt({ hash: txHash });
    if (receipt.status !== "success") return false;
    const logs = parseEventLogs({
      abi: eip3009Abi,
      eventName: "AuthorizationUsed",
      logs: receipt.logs.filter((l) => getAddress(l.address) === getAddress(entry.asset)),
    });
    return logs.some((l) => getAddress(l.args.authorizer) === getAddress(entry.payer) && l.args.nonce.toLowerCase() === entry.nonce.toLowerCase());
  };
}
