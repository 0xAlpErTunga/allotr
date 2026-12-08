// The real viem implementation of ChainReader / ChainWriter.

import {
  BaseError,
  ContractFunctionRevertedError,
  parseEventLogs,
  parseSignature,
  getAddress,
  type Account,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
  type Chain,
  type Transport,
} from "viem";
import { eip3009Abi } from "@allotrxyz/shared";
import type { Authorization, ChainReader, ChainWriter, Receipt, SimulationResult } from "./ports.ts";

// Explicit gas cap for transferWithAuthorization (measured ~86k on USDC; a recipient's first balance slot adds ~17k).
// Without it the node's estimate is used as-is, so a misbehaving contract could make us pay for far more gas.
export const SETTLEMENT_GAS_LIMIT = 150_000n;

function transferArgs(auth: Authorization, signature: Hex) {
  const { r, s, v, yParity } = parseSignature(signature);
  return [auth.from, auth.to, auth.value, auth.validAfter, auth.validBefore, auth.nonce, Number(v ?? BigInt(yParity + 27)), r, s] as const;
}

function revertReason(e: unknown): string {
  if (e instanceof BaseError) {
    const reverted = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (reverted instanceof ContractFunctionRevertedError && reverted.reason) return reverted.reason;
    return e.shortMessage;
  }
  return (e as Error).message;
}

// Clients must be created with the generic `Chain` type (see apps/facilitator/src/main.ts). viem's specific types for OP Stack
// chains like Base carry extra transaction types (deposit) and don't match the generic type;
// the facilitator needs no chain-specific fields, so the generic type is enough.
export function viemChainReader(client: PublicClient<Transport, Chain>, simulateAs: Address): ChainReader {
  // Contracts found once are remembered (the token is checked on every verify; deployed code doesn't go away). An address
  // without code isn't cached: an EOA can get code later (EIP-7702), and the payer check must see that.
  const contracts = new Map<Address, Hex>();
  return {
    async getCode(address) {
      const known = contracts.get(address.toLowerCase() as Address);
      if (known) return known;
      const code = await client.getCode({ address });
      if (code && code !== "0x" && !code.startsWith("0xef0100") && contracts.size < 1000) contracts.set(address.toLowerCase() as Address, code);
      return code;
    },
    authorizationState: (asset, from, nonce) =>
      client.readContract({ address: asset, abi: eip3009Abi, functionName: "authorizationState", args: [from, nonce] }),
    balanceOf: (asset, owner) =>
      client.readContract({ address: asset, abi: eip3009Abi, functionName: "balanceOf", args: [owner] }),
    async simulateTransfer(asset, auth, signature): Promise<SimulationResult> {
      try {
        await client.simulateContract({
          account: simulateAs, // who will send the transaction: the facilitator itself
          address: asset,
          abi: eip3009Abi,
          functionName: "transferWithAuthorization",
          args: transferArgs(auth, signature),
        });
        return { ok: true };
      } catch (e) {
        return { ok: false, message: revertReason(e) };
      }
    },
  };
}

export function viemChainWriter(
  publicClient: PublicClient<Transport, Chain>,
  walletClient: WalletClient<Transport, Chain, Account>,
): ChainWriter {
  return {
    address: walletClient.account.address,
    sendTransfer: (asset, auth, signature) =>
      walletClient.writeContract({
        chain: walletClient.chain,
        account: walletClient.account,
        address: asset,
        abi: eip3009Abi,
        functionName: "transferWithAuthorization",
        args: transferArgs(auth, signature),
        gas: SETTLEMENT_GAS_LIMIT,
      }),
    async waitForReceipt(asset, hash, timeoutMs): Promise<Receipt | null> {
      try {
        const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: timeoutMs });
        const tokenLogs = receipt.logs.filter((l) => getAddress(l.address) === getAddress(asset));
        const transfers = parseEventLogs({ abi: eip3009Abi, eventName: "Transfer", logs: tokenLogs }).map((l) => ({
          from: l.args.from,
          to: l.args.to,
          value: l.args.value,
        }));
        return { status: receipt.status, transfers };
      } catch (e) {
        if (e instanceof BaseError && e.name === "WaitForTransactionReceiptTimeoutError") return null;
        throw e;
      }
    },
  };
}
