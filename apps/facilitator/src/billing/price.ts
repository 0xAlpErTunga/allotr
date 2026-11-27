// ETH/USD fiyat kaynağı (gas maliyetini USDC'ye çevirmek için).
//
// Karar (2026-11-27): Base ana ağındaki Chainlink ETH/USD beslemesi; okunamaz ya da bayatsa sabit yedek
// (FACILITATOR_ETH_USD). Test ağında da ana ağın gerçek fiyatı okunur: mekanizma ana ağdakiyle aynı kalsın.
// Okuma sadece eth_call'dır (anahtar, imza, işlem yok).
//
// Besleme adresi zincirden doğrulandı (2026-11-27): description() = "ETH / USD", decimals() = 8.

import { parseAbi, type Address, type PublicClient } from "viem";

export const CHAINLINK_ETH_USD_BASE: Address = "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70";

const aggregatorAbi = parseAbi([
  "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);

/** Fiyat her zaman 8 ondalıklı tam sayı. */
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

/** "1668.10" → 166810000000n (8 ondalık). Geçersizse hata. */
export function parseUsd(s: string): bigint {
  const m = /^([0-9]{1,7})(?:\.([0-9]{1,8}))?$/.exec(s.trim());
  if (!m) throw new Error(`geçersiz USD fiyatı: ${s}`);
  const price = BigInt(m[1]!) * 10n ** 8n + BigInt((m[2] ?? "").padEnd(8, "0"));
  if (price <= 0n) throw new Error("USD fiyatı sıfırdan büyük olmalı");
  return price;
}

export function formatUsd(price: bigint): string {
  return `${price / 10n ** 8n}.${(price % 10n ** 8n).toString().padStart(8, "0").slice(0, 2)}`;
}

/**
 * Önbellekli fiyat kaynağı. Chainlink cevabı `maxAgeSeconds`'tan eskiyse (besleme durmuş) ya da okuma başarısızsa
 * sabit yedeğe düşer; ikisi de yoksa hata (ücret hesabı sonra yeniden denenir, tahsilat etkilenmez).
 */
export function ethUsdSource(o: {
  read?: () => Promise<RoundData>;
  fixed?: bigint;
  maxAgeSeconds?: number; // varsayılan 1 saat (Base ETH/USD beslemesi çok daha sık güncellenir)
  cacheMs?: number; // varsayılan 60 sn
  now?: () => number; // ms
  onFallback?: (reason: string) => void;
}) {
  const now = o.now ?? Date.now;
  const maxAge = o.maxAgeSeconds ?? 3600;
  const cacheMs = o.cacheMs ?? 60_000;
  let cached: { value: EthUsd; at: number } | undefined;

  const fixed = (reason: string): EthUsd => {
    if (o.fixed === undefined) throw new Error(`ETH/USD fiyatı alınamadı (${reason}) ve yedek fiyat (FACILITATOR_ETH_USD) yok`);
    o.onFallback?.(reason);
    return { price: o.fixed, source: "fixed", updatedAt: Math.floor(now() / 1000) };
  };

  async function fresh(): Promise<EthUsd> {
    if (!o.read) return fixed("Chainlink kapalı");
    let r: RoundData;
    try {
      r = await o.read();
    } catch (e) {
      return fixed(`Chainlink okunamadı: ${(e as Error).message.split("\n")[0]}`);
    }
    if (r.answer <= 0n) return fixed("Chainlink fiyatı geçersiz");
    if (now() / 1000 - r.updatedAt > maxAge) return fixed(`Chainlink fiyatı bayat (${new Date(r.updatedAt * 1000).toISOString()})`);
    const price = r.decimals >= 8 ? r.answer / 10n ** BigInt(r.decimals - 8) : r.answer * 10n ** BigInt(8 - r.decimals);
    return { price, source: "chainlink", updatedAt: r.updatedAt };
  }

  return {
    async get(): Promise<EthUsd> {
      if (cached && now() - cached.at < cacheMs) return cached.value;
      const value = await fresh();
      cached = { value, at: now() };
      return value;
    },
  };
}

export type EthUsdSource = ReturnType<typeof ethUsdSource>;
