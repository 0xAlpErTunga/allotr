// MetaMask delegasyon çerçevesinin (v1.3.0) Base Sepolia'daki kontratları ve ortak sabitler.
// Adresler CREATE2 ile her zincirde aynı; kütüphane bunları chainId'ye göre verir.

import { getSmartAccountsEnvironment } from "@metamask/smart-accounts-kit";
import type { Address, Hex } from "viem";
import { chain } from "@allotr/shared";

export const environment = getSmartAccountsEnvironment(chain.id);

// Kullanıcı hesabının 7702 ile "yükseltildiği" akıllı cüzdan kodu (MetaMask'ın kullandığıyla aynı).
export const STATELESS_7702_IMPL = environment.implementations.EIP7702StatelessDeleGatorImpl as Address;
export const DELEGATION_MANAGER = environment.DelegationManager as Address;

// ERC-7710: DelegationManager.redeemDelegations. Facilitator, ödemeyi zincire bununla yazar.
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

// ERC-7579 "tek çağrı, varsayılan yürütme" modu.
export const SINGLE_DEFAULT_MODE: Hex = "0x0000000000000000000000000000000000000000000000000000000000000000";

// 7702 ile yükseltilmiş bir hesabın kodu tam 23 bayttır: 0xef0100 + uygulama adresi.
export function delegatedImplementation(code: Hex | undefined): Address | undefined {
  if (!code || code.length !== 2 + 23 * 2 || !code.toLowerCase().startsWith("0xef0100")) return undefined;
  return `0x${code.slice(8)}` as Address;
}
