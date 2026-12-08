// Coinbase / Base Account: its own "Spend Permissions" system (no ERC-7715).
// The user signs in the Coinbase window; the limit is enforced on-chain in SpendPermissionManager.
// The permission is given directly to the agent's address (spender); the agent pulls the money into its own spending wallet.

import { prepareRevokeCallData, requestSpendPermission } from "@base-org/account/spend-permission/browser";
import { parseUnits, type Address } from "viem";
import { baseSepolia } from "viem/chains";
import { USDC, chain, network } from "@allotrxyz/shared";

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
    chainId: chain.id,
    allowance: parseUnits(req.dailyUsdc, USDC.decimals), // at most per period
    periodInDays: 1, // daily
    end: new Date(Date.now() + req.days * 86400 * 1000),
    provider,
  });
}

// Revocation: the user's account calls SpendPermissionManager.revoke(permission) (on-chain).
export const revokeCall = (p: CoinbasePermission) => prepareRevokeCallData(p);
