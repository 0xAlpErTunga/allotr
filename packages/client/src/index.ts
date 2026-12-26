import { getAddress, isHash, parseEventLogs, TransactionReceiptNotFoundError, type Address, type Chain, type PublicClient, type Transport } from "viem";
import { eip3009Abi, network, NETWORKS, type NetworkInfo } from "@allotrxyz/shared";
import type { AllowedAsset } from "./policy.ts";
import type { AuthorizationChecker, SettlementVerifier } from "./ledger.ts";

export { createPaidFetch, PolicyRejectedError, type PaidFetch, type PaidFetchOptions, type PaymentEvent, type Signer, type GatewayPayer } from "./fetch.ts";
export { selectGatewayRequirement, selectRequirement, usdc, type Policy, type AllowedAsset, type Rejection, type ConfirmInfo } from "./policy.ts";
export { Ledger, MemoryLedgerStore, BudgetExceededError, type LedgerEntry, type LedgerStore, type LedgerStatus, type AuthorizationChecker, type SettlementVerifier, type GatewayLookup, type ReconcileResult } from "./ledger.ts";
export { createSpendingWallet, TopUpError, type SpendingWallet, type SpendingWalletOptions, type SpendingWalletLimits, type RefundOutcome } from "./spending-wallet.ts";
export { Blocklist, MemoryBlocklistStore, DEFAULT_STRIKE_POLICY, TRANSPORT_ERROR_REASON, describeBan, type BlockRecord, type Strike, type StrikePolicy, type StrikeOutcome, type BlocklistStore } from "./blocklist.ts";

/** A network's USDC as a policy asset (the registry entry: packages/shared/src/networks.ts). */
export function usdcAsset(n: NetworkInfo): AllowedAsset {
  return { network: n.caip2, chainId: n.chain.id, asset: n.usdc.address, decimals: n.usdc.decimals, symbol: n.usdc.symbol, eip712: { ...n.usdc.eip712 } };
}
/** USDC on the network this process runs on (ALLOTR_NETWORK). */
export const USDC_ASSET: AllowedAsset = usdcAsset(network);
/** Base Sepolia test USDC (tests and testnet scripts). */
export const BASE_SEPOLIA_USDC: AllowedAsset = usdcAsset(NETWORKS["base-sepolia"]);

// For reconcile(): asks the USDC contract "has this check been used?"
export function viemAuthorizationChecker(client: PublicClient<Transport, Chain>): AuthorizationChecker {
  return (asset: Address, payer: Address, nonce) =>
    client.readContract({ address: asset, abi: eip3009Abi, functionName: "authorizationState", args: [payer, nonce] });
}

// Did the hash the server gave (in a receipt, or as "transaction in flight") really cash THIS check?
// Looks for the AuthorizationUsed(payer, nonce) event from the token contract in the receipt.
// false only for a definite answer (no such transaction, it failed, or it doesn't carry this check's event); anything else
// (the RPC is down, a timeout) is thrown, so the caller keeps the check pending instead of treating the seller as dishonest.
export function viemSettlementVerifier(client: PublicClient<Transport, Chain>): SettlementVerifier {
  return async (entry, txHash) => {
    if (!isHash(txHash)) return false;
    let receipt: Awaited<ReturnType<typeof client.getTransactionReceipt>>;
    try {
      receipt = await client.getTransactionReceipt({ hash: txHash });
    } catch (e) {
      if (e instanceof TransactionReceiptNotFoundError) return false;
      throw e;
    }
    if (receipt.status !== "success") return false;
    const logs = parseEventLogs({
      abi: eip3009Abi,
      eventName: "AuthorizationUsed",
      logs: receipt.logs.filter((l) => getAddress(l.address) === getAddress(entry.asset)),
    });
    return logs.some((l) => getAddress(l.args.authorizer) === getAddress(entry.payer) && l.args.nonce.toLowerCase() === entry.nonce.toLowerCase());
  };
}
