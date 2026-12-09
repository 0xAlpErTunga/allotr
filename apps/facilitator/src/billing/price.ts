// ETH/USD price source (to convert the gas cost to USDC).
//
// Decision (2026-11-27): the Chainlink ETH/USD feed on Base mainnet; if unreadable or stale, a fixed fallback
// (FACILITATOR_ETH_USD). The real mainnet price is read on the test network too, so the mechanism matches mainnet.
// Reading is eth_call only (no key, signature or transaction).
//
// Feed address verified on-chain (2026-11-27): description() = "ETH / USD", decimals() = 8.

import { parseAbi, type Address, type PublicClient } from "viem";

export const CHAINLINK_ETH_USD_BASE: Address = "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70";

const aggregatorAbi = parseAbi([
  "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);

/** The price is always an integer with 8 decimals. */
export type EthUsd = { price: bigint; source: "chainlink" | "fixed"; updatedAt: number };
export type RoundData = { answer: bigint; decimals: number; updatedAt: number };

export function chainlinkReader(client: Pick<PublicClient, "readContract">, address: Address = CHAINLINK_ETH_USD_BASE) {
  let decimals: number | undefined;
  return async (): Promise<RoundData> => {
    decimals ??= await client.readContract({ address, abi: aggregatorAbi, functionName: "decimals" });
    const [, answer, , updatedAt] = await client.readContract({ address, abi: aggregatorAbi, functionName: "latestRoundData" });
    return { answer, decimals, updatedAt: Number(updatedAt) };
  };
}

/** "1668.10" → 166810000000n (8 decimals). Throws if invalid. */
export function parseUsd(s: string): bigint {
  const m = /^([0-9]{1,7})(?:\.([0-9]{1,8}))?$/.exec(s.trim());
  if (!m) throw new Error(`invalid USD price: ${s}`);
  const price = BigInt(m[1]!) * 10n ** 8n + BigInt((m[2] ?? "").padEnd(8, "0"));
  if (price <= 0n) throw new Error("USD price must be greater than zero");
  return price;
}

export function formatUsd(price: bigint): string {
  return `${price / 10n ** 8n}.${(price % 10n ** 8n).toString().padStart(8, "0").slice(0, 2)}`;
}

/**
 * Cached price source. If the Chainlink answer is older than `maxAgeSeconds` (feed stopped) or the read fails, it falls
 * back to the fixed price; if neither exists it throws (the fee calculation is retried later, the settlement isn't affected).
 */
export function ethUsdSource(o: {
  read?: () => Promise<RoundData>;
  fixed?: bigint;
  maxAgeSeconds?: number; // default 1 hour (the Base ETH/USD feed updates much more often)
  cacheMs?: number; // default 60 s
  now?: () => number; // ms
  onFallback?: (reason: string) => void;
}) {
  const now = o.now ?? Date.now;
  const maxAge = o.maxAgeSeconds ?? 3600;
  const cacheMs = o.cacheMs ?? 60_000;
  let cached: { value: EthUsd; at: number } | undefined;
  let reading: Promise<EthUsd> | undefined;

  const fixed = (reason: string): EthUsd => {
    if (o.fixed === undefined) throw new Error(`couldn't get the ETH/USD price (${reason}) and there's no fallback price (FACILITATOR_ETH_USD)`);
    o.onFallback?.(reason);
    return { price: o.fixed, source: "fixed", updatedAt: Math.floor(now() / 1000) };
  };

  async function fresh(): Promise<EthUsd> {
    if (!o.read) return fixed("Chainlink disabled");
    let r: RoundData;
    try {
      r = await o.read();
    } catch (e) {
      return fixed(`couldn't read Chainlink: ${(e as Error).message.split("\n")[0]}`);
    }
    if (r.answer <= 0n) return fixed("invalid Chainlink price");
    if (now() / 1000 - r.updatedAt > maxAge) return fixed(`stale Chainlink price (${new Date(r.updatedAt * 1000).toISOString()})`);
    const price = r.decimals >= 8 ? r.answer / 10n ** BigInt(r.decimals - 8) : r.answer * 10n ** BigInt(8 - r.decimals);
    return { price, source: "chainlink", updatedAt: r.updatedAt };
  }

  return {
    async get(): Promise<EthUsd> {
      if (cached && now() - cached.at < cacheMs) return cached.value;
      // Settlements finishing together when the cache runs out share one read (not one mainnet RPC call each).
      reading ??= fresh()
        .then((value) => ((cached = { value, at: now() }), value))
        .finally(() => (reading = undefined));
      return reading;
    },
  };
}

export type EthUsdSource = ReturnType<typeof ethUsdSource>;
