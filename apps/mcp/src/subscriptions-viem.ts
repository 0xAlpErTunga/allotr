// viem adapter for the Pro subscription: reads grants (with their periodic limit) and sends/confirms the collector's topUp.
// Sending and confirming reuse the facilitator fee collector's adapter (same contract call, same exact-transfer check).

import { BaseError, ContractFunctionRevertedError, type Account, type Address, type Chain, type PublicClient, type Transport, type WalletClient } from "viem";
import { SPEND_CONTROLLER, readGrant } from "@allotrxyz/spend-controller";
import { spendFeeChain } from "@allotrxyz/facilitator-app/billing/viem";
import type { SubscriptionChain } from "./subscriptions.ts";

export function subscriptionChain(o: {
  publicClient: PublicClient<Transport, Chain>;
  wallet: WalletClient<Transport, Chain, Account>;
  usdc: Address;
  controller?: Address;
}): SubscriptionChain {
  const controller = o.controller ?? SPEND_CONTROLLER;
  const base = spendFeeChain({ publicClient: o.publicClient, wallet: o.wallet, usdc: o.usdc, controller });
  return {
    collector: o.wallet.account.address,
    usdc: o.usdc,
    async grant(id) {
      try {
        const g = await readGrant(o.publicClient, id, controller);
        return { owner: g.owner, agent: g.agent, token: g.token, revoked: g.revoked, expiry: g.expiry, periodLimit: g.periodLimit, period: g.period, canDelegate: g.canDelegate };
      } catch (e) {
        // The contract reverts for a grant that doesn't exist; RPC errors propagate.
        if (e instanceof BaseError && e.walk((x) => x instanceof ContractFunctionRevertedError)) return null;
        throw e;
      }
    },
    available: (id) => base.available(id),
    balance: (owner) => base.balance(owner),
    topUp: (id, amount) => base.topUp(id, amount),
    confirm: (tx, from, amount) => base.confirm(tx, from, amount),
  };
}
