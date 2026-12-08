// EIP-3009: "transfer by signature". The heart of x402 on EVM.
//
// In a normal ERC-20 transfer, the sender submits the transaction to the chain themselves (and pays gas).
// With EIP-3009 the owner only signs a MESSAGE: "from → to, this much, within this time window, with this nonce".
// Anyone (in our case: the facilitator) can take that signature to the contract and trigger the transfer.
// The contract checks the signature; if even one field has changed, the signature recovers to a different address and the call reverts.
//
// The signed message follows the EIP-712 ("typed data") standard:
//   - domain: WHICH contract and WHICH chain the message is valid for. That way a signature made on Base Sepolia
//     can't be reused on Arbitrum or on another token contract.
//   - types: the message's fields and their types.
//   - message: the field values.

import { toHex, type Address, type Hex, type TypedDataDomain } from "viem";
import { network } from "./chain.ts";
import type { NetworkInfo } from "./networks.ts";

// The USDC contract's own EIP-712 identity, per network (read from the chain: Base Sepolia "USDC", Base mainnet "USD Coin").
// One wrong letter makes the signature invalid.
export function usdcDomainFor(n: NetworkInfo): TypedDataDomain {
  return { name: n.usdc.eip712.name, version: n.usdc.eip712.version, chainId: n.chain.id, verifyingContract: n.usdc.address };
}
export const usdcDomain: TypedDataDomain = usdcDomainFor(network);

export const authorizationTypes = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

// The "check" the agent signs.
export type TransferAuthorization = {
  from: Address; // payer (the agent)
  to: Address; // payee (the seller)
  value: bigint; // in the smallest unit: 10000n = 0.01 USDC
  validAfter: bigint; // unix seconds: can't be used BEFORE this time
  validBefore: bigint; // unix seconds: can't be used AFTER this time
  nonce: Hex; // 32 random bytes: a single-use serial number
};

// A random nonce instead of a sequential counter: the agent can sign many payments at once
// without waiting for each other (this is the difference from ERC-20 permit's sequential nonce).
export function randomNonce(): Hex {
  return toHex(crypto.getRandomValues(new Uint8Array(32)));
}

export const eip3009Abi = [
  {
    // For a normal 65-byte (EOA) signature: split into r, s, v.
    type: "function",
    name: "transferWithAuthorization",
    stateMutability: "nonpayable",
    inputs: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" },
      { name: "validBefore", type: "uint256" },
      { name: "nonce", type: "bytes32" },
      { name: "v", type: "uint8" },
      { name: "r", type: "bytes32" },
      { name: "s", type: "bytes32" },
    ],
    outputs: [],
  },
  {
    // ERC-20 Transfer event: after settlement we check the receipt for "did the money actually move?"
    type: "event",
    name: "Transfer",
    inputs: [
      { name: "from", type: "address", indexed: true },
      { name: "to", type: "address", indexed: true },
      { name: "value", type: "uint256", indexed: false },
    ],
  },
  {
    // EIP-3009: emitted when a check is cashed. The definitive answer to "did this transaction use this check?"
    type: "event",
    name: "AuthorizationUsed",
    inputs: [
      { name: "authorizer", type: "address", indexed: true },
      { name: "nonce", type: "bytes32", indexed: true },
    ],
  },
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    // Has this nonce been used for this address? (replay protection)
    type: "function",
    name: "authorizationState",
    stateMutability: "view",
    inputs: [
      { name: "authorizer", type: "address" },
      { name: "nonce", type: "bytes32" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;
