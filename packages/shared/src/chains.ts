// Base and Base Sepolia for viem, the same as viem's own (test/chains.test.ts compares them). Not taken from "viem/chains": that loads the
// definitions of several hundred chains, about 40 MB in every process that does it, and a deployment runs six or seven processes.

import { defineChain } from "viem";
import { chainConfig } from "viem/op-stack";
import type { base as viemBase, baseSepolia as viemBaseSepolia } from "viem/chains"; // only the types: nothing is loaded

const MAINNET = 1, SEPOLIA = 11_155_111;
const ETHER = { symbol: "ETH", decimals: 18 } as const;
const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";

export const base: typeof viemBase = /*#__PURE__*/ defineChain({
  ...chainConfig,
  id: 8453,
  name: "Base",
  blockTime: 200,
  nativeCurrency: { name: "Ether", ...ETHER },
  rpcUrls: { default: { http: ["https://mainnet.base.org"] } },
  blockExplorers: { default: { name: "Basescan", url: "https://basescan.org", apiUrl: "https://api.basescan.org/api" } },
  contracts: {
    ...chainConfig.contracts,
    disputeGameFactory: { [MAINNET]: { address: "0x43edB88C4B80fDD2AdFF2412A7BebF9dF42cB40e" } },
    l2OutputOracle: { [MAINNET]: { address: "0x56315b90c40730925ec5485cf004d835058518A0" } },
    multicall3: { address: MULTICALL3, blockCreated: 5022 },
    portal: { [MAINNET]: { address: "0x49048044D57e1C92A77f79988d21Fa8fAF74E97e", blockCreated: 17482143 } },
    l1StandardBridge: { [MAINNET]: { address: "0x3154Cf16ccdb4C6d922629664174b904d80F2C35", blockCreated: 17482143 } },
  },
  sourceId: MAINNET,
});

export const baseSepolia: typeof viemBaseSepolia = /*#__PURE__*/ defineChain({
  ...chainConfig,
  id: 84532,
  network: "base-sepolia",
  name: "Base Sepolia",
  blockTime: 200,
  nativeCurrency: { name: "Sepolia Ether", ...ETHER },
  rpcUrls: { default: { http: ["https://sepolia.base.org"] } },
  blockExplorers: { default: { name: "Basescan", url: "https://sepolia.basescan.org", apiUrl: "https://api-sepolia.basescan.org/api" } },
  contracts: {
    ...chainConfig.contracts,
    disputeGameFactory: { [SEPOLIA]: { address: "0xd6E6dBf4F7EA0ac412fD8b65ED297e64BB7a06E1" } },
    l2OutputOracle: { [SEPOLIA]: { address: "0x84457ca9D0163FbC4bbfe4Dfbb20ba46e48DF254" } },
    portal: { [SEPOLIA]: { address: "0x49f53e41452c74589e85ca1677426ba426459e85", blockCreated: 4446677 } },
    l1StandardBridge: { [SEPOLIA]: { address: "0xfd0Bf71F60660E2f608ed56e1659C450eB113120", blockCreated: 4446677 } },
    multicall3: { address: MULTICALL3, blockCreated: 1059647 },
  },
  testnet: true,
  sourceId: SEPOLIA,
});
