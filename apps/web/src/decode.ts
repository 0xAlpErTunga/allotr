// MetaMask'ın verdiği izni çözüp okunur hâle getirir.
// Araştırmadaki belirsizliklerden biri: MetaMask "günlük izin" verirken TAM OLARAK hangi kuralları ekliyor?
// Bunu tahmin etmek yerine gelen izni çözüp kullanıcıya gösteriyoruz.

import { decodeDelegations } from "@metamask/smart-accounts-kit/utils";
import type { Delegation } from "@metamask/smart-accounts-kit";
import { formatUnits, getAddress, hexToBigInt, slice, type Hex } from "viem";
import { environment } from "@allotr/delegation";
import { USDC } from "@allotr/shared";

const enforcerNames = new Map(Object.entries(environment.caveatEnforcers).map(([name, addr]) => [getAddress(addr), name]));

export type DecodedCaveat = { name: string; summary: string };

function describe(name: string, terms: Hex): string {
  try {
    if (name === "ERC20PeriodTransferEnforcer") {
      // token(20) ‖ periodAmount(32) ‖ periodDuration(32) ‖ startDate(32)
      const token = getAddress(slice(terms, 0, 20));
      const amount = hexToBigInt(slice(terms, 20, 52));
      const period = Number(hexToBigInt(slice(terms, 52, 84)));
      const start = Number(hexToBigInt(slice(terms, 84, 116)));
      const tokenName = token === getAddress(USDC.address) ? "USDC" : token;
      return `her ${period === 86400 ? "gün" : `${period} sn`} en fazla ${formatUnits(amount, 6)} ${tokenName} (başlangıç ${new Date(start * 1000).toLocaleString("tr")})`;
    }
    if (name === "TimestampEnforcer") {
      // uint128 afterThreshold ‖ uint128 beforeThreshold (0 = o taraf kapalı)
      const after = Number(hexToBigInt(slice(terms, 0, 16)));
      const before = Number(hexToBigInt(slice(terms, 16, 32)));
      const parts = [];
      if (after) parts.push(`${new Date(after * 1000).toLocaleString("tr")} sonrası`);
      if (before) parts.push(`${new Date(before * 1000).toLocaleString("tr")} öncesi`);
      return parts.join(", ") || "süre sınırı yok";
    }
    if (name === "RedeemerEnforcer") return `sadece şu adresler kullanabilir: ${terms}`;
    if (name === "ValueLteEnforcer") return `ETH değeri en fazla ${hexToBigInt(terms)}`;
  } catch {
    // çözülemezse ham veriyi göster
  }
  return `ham kural verisi: ${terms.length > 74 ? `${terms.slice(0, 74)}…` : terms}`;
}

export function decodeGrant(context: Hex): { chain: Delegation[]; caveats: DecodedCaveat[] } {
  const chain = decodeDelegations(context);
  const root = chain[chain.length - 1];
  const caveats = root.caveats.map((c) => {
    const name = enforcerNames.get(getAddress(c.enforcer)) ?? `bilinmeyen kural (${c.enforcer})`;
    return { name, summary: describe(name, c.terms as Hex) };
  });
  return { chain, caveats };
}
