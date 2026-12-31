// Shared chain settings: which network, which token, how we connect.
// The facilitator, the server and the agent all read from here, so addresses live in one place.

import { createNonceManager, createPublicClient, fallback, http, type Hex, type PublicClient, type Transport } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { jsonRpc } from "viem/nonce";
import { activeNetwork, activeSvmNetwork, readEnv } from "./networks.ts";

export * from "./networks.ts";

/** The network this process runs on (ALLOTR_NETWORK, default Base Sepolia): see networks.ts. */
export const network = activeNetwork();
export const chain = network.chain;
/** The Solana network beside it (ALLOTR_SVM_NETWORK), null when off. Read here so that a wrong name or a mix of test and real
 * networks stops every service at startup, not at the first payment. */
export const svmNetwork = activeSvmNetwork(network);

// x402 v2 writes networks in CAIP-2 format: "<ecosystem>:<chain id>" (v1 used names like "base-sepolia" instead).
export const NETWORK = network.caip2;

// RPC URLs: the network's env variable (BASE_SEPOLIA_RPC_URL, BASE_MAINNET_RPC_URL) can hold one or more comma-separated
// URLs (e.g. Alchemy, QuickNode). The network's public URL is always appended last as a fallback (rate-limited, no key).
export const PUBLIC_RPC = network.publicRpc;
export function rpcUrlsFrom(value: string | undefined, publicRpc: string = PUBLIC_RPC): string[] {
  const list = (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return [...new Set([...list, publicRpc])];
}
export const rpcUrls = rpcUrlsFrom(readEnv(network.rpcEnv));
/**
 * Text safe to show outside the server (HTTP responses, messages to the AI client): viem error messages may carry the RPC URL,
 * and configured RPC URLs carry the provider's API key. Removes viem's "URL:" / "Request body:" detail lines and any configured
 * RPC URL (or its origin) left in the text.
 */
export function redactRpc(text: string, urls: string[] = rpcUrls): string {
  let out = text.split("\n").filter((l) => !/^\s*(URL|Request body|Raw Call Arguments):/.test(l)).join("\n");
  for (const u of urls) {
    if (u === PUBLIC_RPC) continue;
    out = out.split(u).join("<rpc>");
    try {
      // Anything on the provider's host, whatever follows it: the key is usually in the path (/v2/KEY), the text may spell the
      // URL a little differently (trailing slash, case, query), and user:password@ may sit before the host.
      const url = new URL(u);
      const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const host = esc(url.host);
      out = out.replace(new RegExp(`${esc(url.protocol)}//([^\\s/@"'<>]*@)?${host}[^\\s"'<>]*`, "gi"), "<rpc>");
    } catch {
      // not a URL: nothing more to hide
    }
  }
  return out.trim();
}

/**
 * Did sending a transaction fail BEFORE it could reach the network? viem estimates gas (a simulation) before signing and
 * broadcasting: a revert, missing ETH for gas or a bad call is known not to be on-chain. Anything else (a timeout, a dropped
 * connection, a 5xx from the RPC) may have happened after the node accepted the transaction: treat that as unknown, never as
 * failed, or the same money gets pulled twice on retry.
 */
export function failedBeforeBroadcast(e: unknown): boolean {
  const sure = new Set(["ContractFunctionRevertedError", "EstimateGasExecutionError", "ExecutionRevertedError", "InsufficientFundsError", "ContractFunctionZeroDataError", "IntrinsicGasTooLowError", "AbiEncodingLengthMismatchError"]);
  for (let cur = e as { name?: string; message?: string; cause?: unknown } | undefined, depth = 0; cur && depth < 10; cur = cur.cause as typeof cur, depth++) {
    if (cur.name && sure.has(cur.name)) return true;
    if (/execution reverted|insufficient funds|exceeds the balance of the account/i.test(cur.message ?? "")) return true;
  }
  return false;
}

/**
 * Was a transaction refused because the SENDING wallet has no ETH for its gas? (Nodes say "insufficient funds for gas * price +
 * value".) Not to be confused with a token transfer reverting because the payer's token balance is too low ("transfer amount
 * exceeds balance").
 */
export function outOfGasFunds(e: unknown): boolean {
  for (let cur = e as { name?: string; message?: string; cause?: unknown } | undefined, depth = 0; cur && depth < 10; cur = cur.cause as typeof cur, depth++) {
    if (cur.name === "InsufficientFundsError") return true;
    if (/insufficient funds for (gas|intrinsic|transfer)|exceeds the balance of the account|gas required exceeds allowance/i.test(cur.message ?? "")) return true;
  }
  return false;
}

/** The first (preferred) URL, for places that take a single URL (e.g. the Coinbase SDK). */
export const rpcUrl = rpcUrls[0];

/**
 * Fallback transport: URLs are tried in order; if one errors or doesn't answer within 10 s, the next is used.
 * Note: URLs may contain the provider's API key, so they are never printed anywhere.
 * `fetchFn`: what makes the requests; the services that ask a lot pass `keptFetch` (kept-http.ts), which costs half the processor time.
 */
export function rpcTransport(urls: string[] = rpcUrls, fetchFn?: typeof fetch): Transport {
  const transports = urls.map((u) => http(u, { timeout: 10_000, retryCount: 1, ...(fetchFn && { fetchFn }) }));
  return transports.length === 1 ? transports[0] : fallback(transports);
}

// Read-only client: balance queries, contract reads, transaction tracking.
// Writing (sending signed transactions) uses a separate "wallet client".
export const publicClient: PublicClient<Transport, typeof chain> = createPublicClient({
  chain,
  transport: rpcTransport(),
});

// The network's USDC (Circle, FiatTokenV2_2). 6 decimals: 1 USDC = 1_000_000 units.
export const USDC = network.usdc;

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
