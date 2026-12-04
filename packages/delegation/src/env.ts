// The MetaMask Delegation Framework (v1.3.0) contracts on Base Sepolia and shared constants.
// The addresses are the same on every chain via CREATE2; the library provides them by chainId.

import { getSmartAccountsEnvironment } from "@metamask/smart-accounts-kit";
import type { Address, Hex } from "viem";
import { chain } from "@allotrxyz/shared";

export const environment = getSmartAccountsEnvironment(chain.id);

// The smart wallet code the user's account is "upgraded" to via 7702 (the same one MetaMask uses).
export const STATELESS_7702_IMPL = environment.implementations.EIP7702StatelessDeleGatorImpl as Address;
export const DELEGATION_MANAGER = environment.DelegationManager as Address;

// ERC-7710: DelegationManager.redeemDelegations. The facilitator writes the payment to the chain with this.
export const delegationManagerAbi = [
  {
    type: "function",
    name: "redeemDelegations",
    stateMutability: "nonpayable",
    inputs: [
      { name: "_permissionContexts", type: "bytes[]" },
      { name: "_modes", type: "bytes32[]" },
      { name: "_executionCallDatas", type: "bytes[]" },
    ],
    outputs: [],
  },
] as const;

// ERC-7579 "single call, default execution" mode.
export const SINGLE_DEFAULT_MODE: Hex = "0x0000000000000000000000000000000000000000000000000000000000000000";

// The code of an account upgraded with 7702 is exactly 23 bytes: 0xef0100 + the implementation address.
export function delegatedImplementation(code: Hex | undefined): Address | undefined {
  if (!code || code.length !== 2 + 23 * 2 || !code.toLowerCase().startsWith("0xef0100")) return undefined;
  return `0x${code.slice(8)}` as Address;
}
