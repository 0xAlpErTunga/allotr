// Network registry: everything that differs between networks lives here, in one entry per network.
//
// A deployment runs on ONE network, picked with ALLOTR_NETWORK (default "base-sepolia"). Code that needs network data
// takes a `NetworkInfo` (libraries) or reads the active one (`activeNetwork`, services); nothing else hard-codes a chain,
// token address, EIP-712 domain, contract address or explorer URL. Running several networks in one deployment later means
// one set of services (relay, ledgers, buffers) per entry, not a rewrite.
//
// Token values are read from the chain, never written from memory: `npm run network:check` compares every entry with what
// the contracts return (name/version/decimals/symbol, chain id, contract code). Base mainnet USDC's EIP-712 name is
// "USD Coin" while Base Sepolia's is "USDC": one wrong letter makes every signature invalid.

import type { Address, Chain } from "viem";
import { base, baseSepolia } from "viem/chains";

export type TokenInfo = {
  symbol: string;
  address: Address;
  decimals: number;
  /** The token contract's own EIP-712 domain (name + version), used for EIP-3009 and permit signatures. */
  eip712: { name: string; version: string };
};

export type SpendControllerDeployment = {
  address: Address;
  /** Block of the deployment: event scans (GrantCreated) start here. */
  deployBlock: bigint;
};

/** Circle Gateway on this network (gas-free tiny payments, see gateway.ts). Addresses as Circle's API /v1/info returns them. */
export type GatewayDeployment = {
  /** GatewayWallet: holds the deposits; the EIP-712 `verifyingContract` of a Gateway payment. */
  wallet: Address;
  /** GatewayMinter: pays withdrawals out. */
  minter: Address;
  /** Circle's own number for the chain (not the chain id). */
  domain: number;
  api: string;
};

/** Where USDC can be swapped for ETH: Uniswap v3's SwapRouter02 and the fee of the pool to use (hundredths of a basis point). */
export type SwapPool = { router: Address; weth: Address; fee: number };

export type NetworkInfo = {
  key: NetworkKey;
  /** Human-readable name shown in the panel and on wallet prompts. */
  name: string;
  chain: Chain;
  /** CAIP-2 id as x402 v2 writes it, e.g. "eip155:84532". */
  caip2: `eip155:${number}`;
  testnet: boolean;
  /** Public RPC, always the last fallback (rate-limited, needs no key). */
  publicRpc: string;
  /** Environment variable holding the preferred RPC URL(s), comma-separated (may contain an API key: never printed). */
  rpcEnv: string;
  /** Seconds per block, as last measured. Where it matters it's measured again while running (fee-ledger.ts, `blockPace`). */
  blockSeconds: number;
  /** Takes transactions with conditions (base_sendRawTransactionValidity); missing where they aren't included in blocks. */
  conditionalRpc?: string;
  explorer: string;
  /** The payment token (USDC). Other tokens will be added as a list once they are supported end to end. */
  usdc: TokenInfo;
  /** The shared SpendController deployment; missing until it is deployed on that network. */
  spendController?: SpendControllerDeployment;
  /** Missing where Circle Gateway isn't available. */
  gateway?: GatewayDeployment;
  /** Chainalysis's on-chain list of sanctioned addresses (sanctions.ts); missing where there is none. */
  sanctionsList?: Address;
  /** Turning collected fees into gas (apps/facilitator, gas-refill.ts); missing where it isn't offered. */
  swap?: SwapPool;
};

export const NETWORK_KEYS = ["base-sepolia", "base"] as const;
export type NetworkKey = (typeof NETWORK_KEYS)[number];

export const NETWORKS: Record<NetworkKey, NetworkInfo> = {
  "base-sepolia": {
    key: "base-sepolia",
    name: "Base Sepolia",
    chain: baseSepolia,
    caip2: `eip155:${baseSepolia.id}`,
    testnet: true,
    blockSeconds: 0.2,
    publicRpc: "https://sepolia.base.org",
    rpcEnv: "BASE_SEPOLIA_RPC_URL",
    conditionalRpc: "https://sepolia-sequencer.base.org",
    explorer: "https://sepolia.basescan.org",
    // Circle's test USDC (FiatTokenV2_2, supports EIP-3009).
    usdc: { symbol: "USDC", address: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", decimals: 6, eip712: { name: "USDC", version: "2" } },
    // 2026-12-09 deployment (permit nonce bound in createGrantWithPermit).
    spendController: { address: "0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F", deployBlock: 69_518_198n },
    // Read from https://gateway-api-testnet.circle.com/v1/info on 2026-12-26 (checked by `npm run network:check`).
    gateway: { wallet: "0x0077777d7EBA4688BDeF3E311b846F25870A19B9", minter: "0x0022222ABE238Cc2C7Bb1f21003F0a260052475B", domain: 6, api: "https://gateway-api-testnet.circle.com" },
  },
  base: {
    key: "base",
    name: "Base",
    chain: base,
    caip2: `eip155:${base.id}`,
    testnet: false,
    blockSeconds: 0.2, // 2026-12-30, over 18,000 blocks
    publicRpc: "https://mainnet.base.org",
    rpcEnv: "BASE_MAINNET_RPC_URL",
    // No conditionalRpc: mainnet-sequencer.base.org accepts such transactions, but none was included (0 of 35 on 2026-12-28; scripts/tills-tip.ts).
    explorer: "https://basescan.org",
    // Circle's native USDC on Base (FiatTokenV2_2). Read from the chain on 2026-12-08: name "USD Coin", version "2", 6 decimals.
    usdc: { symbol: "USDC", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6, eip712: { name: "USD Coin", version: "2" } },
    // 2026-12-11 deployment via CREATE2 from the treasury Safe (tx 0x224b6fc3…): runtime bytecode matches the source except for
    // the EIP-712 immutables; domain separator read from the chain matches chain 8453 + this address.
    spendController: { address: "0x87e38D6913BbC0597726bc9761687249EB857d7f", deployBlock: 69_143_299n },
    // Read from https://gateway-api.circle.com/v1/info on 2026-12-26.
    gateway: { wallet: "0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE", minter: "0x2222222d7164433c4C09B0b0D809a9b52C04C205", domain: 6, api: "https://gateway-api.circle.com" },
    // Its name() is "Chainalysis sanctions oracle"; known listed addresses answer true (read on 2026-12-26, `npm run network:check`).
    sanctionsList: "0x3A91A31cB3dC49b4db9Ce721F50a9D076c8D739B",
    // Uniswap's list of deployments on Base (developers.uniswap.org, read on 2026-12-29); the 0.05% pool.
    swap: { router: "0x2626664c2603336E57B271c5C0b26F421741e481", weth: "0x4200000000000000000000000000000000000006", fee: 500 },
  },
};

export function isNetworkKey(v: unknown): v is NetworkKey {
  return typeof v === "string" && (NETWORK_KEYS as readonly string[]).includes(v);
}

export function networkByKey(key: string): NetworkInfo {
  if (!isNetworkKey(key)) throw new Error(`unknown network "${key}" (expected one of: ${NETWORK_KEYS.join(", ")})`);
  return NETWORKS[key];
}

export function networkByCaip2(caip2: string): NetworkInfo | undefined {
  return Object.values(NETWORKS).find((n) => n.caip2 === caip2);
}

// There's no `process` in the browser (the panel uses this package too): safe access. The panel learns the network from
// the server (/api/config) and sets globalThis.__ALLOTR_NETWORK__ before loading any module that reads it.
const g = globalThis as { process?: { env?: Record<string, string | undefined> }; __ALLOTR_NETWORK__?: string };
export const readEnv = (name: string): string | undefined => g.process?.env?.[name];

/** The network this process runs on: ALLOTR_NETWORK (server) / __ALLOTR_NETWORK__ (browser), default Base Sepolia. */
export function activeNetwork(): NetworkInfo {
  return networkByKey(readEnv("ALLOTR_NETWORK")?.trim() || g.__ALLOTR_NETWORK__ || "base-sepolia");
}

// ── Solana ───────────────────────────────────────────────────────────────
// A second, separate registry: a deployment may also settle on ONE Solana network, picked with ALLOTR_SVM_NETWORK. Unset =
// off, and nothing else changes. `NetworkInfo` above stays EVM-only on purpose (viem chain, 0x addresses, EIP-712 domain).

declare const solAddressBrand: unique symbol;
/**
 * A Solana address: base58 of 32 bytes. CASE-SENSITIVE: changing the case of one letter gives another address or none at all,
 * and EVM addresses are lowercased all over this code base. So it's a type of its own that no viem `Address` fits into, and
 * calling a case-changing method on it doesn't compile. Checked values come from `solAddress()` in @allotrxyz/svm.
 */
export type SolAddress = string & {
  readonly [solAddressBrand]: true;
  toLowerCase: never;
  toUpperCase: never;
  toLocaleLowerCase: never;
  toLocaleUpperCase: never;
};

export type SvmNetworkInfo = {
  kind: "svm";
  key: SvmNetworkKey;
  name: string;
  /** CAIP-2: "solana:" + the first 32 characters of the genesis hash. */
  caip2: `solana:${string}`;
  genesisHash: string;
  testnet: boolean;
  /** Public RPC, always the last fallback ("not intended for production", 100 requests / 10 s). */
  publicRpc: string;
  /** Environment variable holding the preferred RPC URL(s), comma-separated (may contain an API key: never printed). */
  rpcEnv: string;
  explorer: string;
  /** Goes after an explorer link (the explorer shows mainnet without it). */
  explorerQuery: string;
  /** USDC: a mint of the classic token program (not Token-2022). */
  usdc: { symbol: string; mint: SolAddress; decimals: number };
};

export const SVM_NETWORK_KEYS = ["solana-devnet", "solana"] as const;
export type SvmNetworkKey = (typeof SVM_NETWORK_KEYS)[number];

// Read from the chains on 2026-12-27 (`npm run network:check`): genesis hashes, and both mints owned by the classic token
// program with 6 decimals.
export const SVM_NETWORKS: Record<SvmNetworkKey, SvmNetworkInfo> = {
  "solana-devnet": {
    kind: "svm",
    key: "solana-devnet",
    name: "Solana Devnet",
    caip2: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
    genesisHash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
    testnet: true,
    publicRpc: "https://api.devnet.solana.com",
    rpcEnv: "SOLANA_DEVNET_RPC_URL",
    explorer: "https://explorer.solana.com",
    explorerQuery: "?cluster=devnet",
    usdc: { symbol: "USDC", mint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU" as SolAddress, decimals: 6 },
  },
  solana: {
    kind: "svm",
    key: "solana",
    name: "Solana",
    caip2: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    genesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
    testnet: false,
    publicRpc: "https://api.mainnet-beta.solana.com",
    rpcEnv: "SOLANA_RPC_URL",
    explorer: "https://explorer.solana.com",
    explorerQuery: "",
    usdc: { symbol: "USDC", mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" as SolAddress, decimals: 6 },
  },
};

export function svmNetworkByKey(key: string): SvmNetworkInfo {
  if (!(SVM_NETWORK_KEYS as readonly string[]).includes(key)) throw new Error(`unknown Solana network "${key}" (expected one of: ${SVM_NETWORK_KEYS.join(", ")})`);
  return SVM_NETWORKS[key as SvmNetworkKey];
}

/**
 * The Solana network this deployment also runs on (ALLOTR_SVM_NETWORK), or null when it's unset. One kind of money per
 * deployment: test and real networks never run together, so a mix (e.g. Base + Solana devnet) throws.
 */
export function activeSvmNetwork(evm: Pick<NetworkInfo, "key" | "testnet"> = activeNetwork(), key: string | undefined = readEnv("ALLOTR_SVM_NETWORK")): SvmNetworkInfo | null {
  if (!key?.trim()) return null;
  const n = svmNetworkByKey(key.trim());
  if (n.testnet !== evm.testnet)
    throw new Error(`ALLOTR_SVM_NETWORK "${n.key}" can't run with ALLOTR_NETWORK "${evm.key}": a deployment never mixes test and real money`);
  return n;
}

/**
 * Ties a database to the network it was created on: a database written on one network must never be opened on another
 * (grant ids, balances, settlements and fee debts are chain-specific). `stored` is the database's record; a database with
 * data but no record predates the registry and belongs to Base Sepolia, the only network used before it. Throws on a
 * mismatch; otherwise saves the record if it was missing.
 */
export function bindDatabaseNetwork(o: { stored: string | undefined; hasData: boolean; current: NetworkInfo; what: string; save: (key: NetworkKey) => void }): void {
  const stored = o.stored ?? (o.hasData ? "base-sepolia" : undefined);
  if (stored && stored !== o.current.key)
    throw new Error(
      `${o.what} belongs to the "${stored}" network but this process runs on "${o.current.key}" (ALLOTR_NETWORK). ` +
        "A database is never shared between networks: point this network at its own database file.",
    );
  if (o.stored !== o.current.key) o.save(o.current.key);
}
