// Coinbase / Base Account: kendi "Spend Permissions" sistemi (ERC-7715 yok).
// Kullanıcı Coinbase penceresinde imzalar; limit zincirde SpendPermissionManager'da uygulanır.
// İzin doğrudan agent'ın adresine (spender) verilir; agent parayı kendi harcama cüzdanına kendisi çeker.

import { prepareRevokeCallData, requestSpendPermission } from "@base-org/account/spend-permission/browser";
import { parseUnits, type Address } from "viem";
import { baseSepolia } from "viem/chains";
import { USDC } from "@allotr/shared";

export type CoinbasePermission = Awaited<ReturnType<typeof requestSpendPermission>>;

export async function requestCoinbasePermission(
  provider: Parameters<typeof requestSpendPermission>[0]["provider"],
  account: Address,
  req: { agent: Address; dailyUsdc: string; days: number },
): Promise<CoinbasePermission> {
  return requestSpendPermission({
    account,
    spender: req.agent,
    token: USDC.address,
    chainId: baseSepolia.id,
    allowance: parseUnits(req.dailyUsdc, USDC.decimals), // dönem başına en fazla
    periodInDays: 1, // günlük
    end: new Date(Date.now() + req.days * 86400 * 1000),
    provider,
  });
}

// İptal: kullanıcının hesabı SpendPermissionManager.revoke(izin) çağırır (zincirde).
export const revokeCall = (p: CoinbasePermission) => prepareRevokeCallData(p);
