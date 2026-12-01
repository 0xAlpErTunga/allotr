// Shared chain settings: which network, which token, how we connect.
// The facilitator, the server and the agent all read from here, so addresses live in one place.

import { createNonceManager, createPublicClient, fallback, http, type Address, type Hex, type Transport } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { jsonRpc } from "viem/nonce";
import { baseSepolia } from "viem/chains";

export const chain = baseSepolia; // chainId 84532

// x402 v2 writes networks in CAIP-2 format: "<ecosystem>:<chain id>".
// (v1 used names like "base-sepolia" instead.)
export const NETWORK = `eip155:${baseSepolia.id}` as const; // "eip155:84532"

// RPC URLs: BASE_SEPOLIA_RPC_URL can hold one or more comma-separated URLs (e.g. Alchemy, QuickNode).
// The public URL is always appended last as a fallback (rate-limited, but needs no key).
// There's no `process` in the browser (the web page uses this package too); safe access.
export const PUBLIC_RPC = "https://sepolia.base.org";
const envRpc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.BASE_SEPOLIA_RPC_URL;
export function rpcUrlsFrom(env: string | undefined): string[] {
  const list = (env ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return [...new Set([...list, PUBLIC_RPC])];
}
export const rpcUrls = rpcUrlsFrom(envRpc);
/** The first (preferred) URL, for places that take a single URL (e.g. the Coinbase SDK). */
export const rpcUrl = rpcUrls[0];

/**
 * Fallback transport: URLs are tried in order; if one errors or doesn't answer within 10 s, the next is used.
 * Note: URLs may contain the provider's API key, so they are never printed anywhere.
 */
export function rpcTransport(urls: string[] = rpcUrls): Transport {
  const transports = urls.map((u) => http(u, { timeout: 10_000, retryCount: 1 }));
  return transports.length === 1 ? transports[0] : fallback(transports);
}

// Read-only client: balance queries, contract reads, transaction tracking.
// Writing (sending signed transactions) uses a separate "wallet client".
export const publicClient = createPublicClient({
  chain,
  transport: rpcTransport(),
});

// Circle's test USDC contract on Base Sepolia.
// USDC has 6 decimals: 1 USDC = 1_000_000 units.
export const USDC = {
  address: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as Address,
  decimals: 6,
} as const;

// The part of ERC-20 needed to read balances.
// The EIP-3009 functions (transferWithAuthorization etc.) live in eip3009.ts.
export const erc20Abi = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "name",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "string" }],
  },
] as const;

/**
 * A service wallet that sends transactions (facilitator, relay): an account with a nonce manager.
 *
 * The manager takes the first nonce from the chain ('pending') and then increments it locally. Benefits:
 *   - Concurrent sends don't get the same nonce (the relay has no send queue: two top-ups/refunds can happen at once).
 *   - With a fallback RPC (rpcTransport), a stale "pending transaction count" caused by lag between nodes doesn't
 *     lead to nonce reuse (the facilitator queued its sends, but each send read the count from the RPC).
 * If a send fails, viem resets the cache; the next transaction reads the value from the chain again (no stuck gap).
 * Single-process assumption: no second process may send transactions with the same key. There must be ONE account
 * object per service (the counter is tied to the account object).
 */
export function serviceAccount(privateKey: Hex) {
  return privateKeyToAccount(privateKey, { nonceManager: createNonceManager({ source: jsonRpc() }) });
}
