// Delegation chain: user → orchestrator → sub-agent → (on every payment) facilitator.
//
// A delegation = an EIP-712-signed document saying "I (the delegator) authorize this address (the delegate) to act on
// my behalf within these rules (caveats)". Each link in the chain is bound to the previous one's hash (authority) and
// can ONLY NARROW: at payment time the DelegationManager runs the rules of ALL links in the chain, and the narrowest
// one wins.
//
// The chain is always kept ordered "leaf to root": [newest link, ..., the root the user gave].

import {
  createDelegation,
  Implementation,
  ScopeType,
  signDelegation,
  toMetaMaskSmartAccount,
  type Delegation,
} from "@metamask/smart-accounts-kit";
import type { Address, Chain, Hex, LocalAccount, PublicClient, Transport } from "viem";
import { USDC, chain } from "@allotrxyz/shared";
import { DELEGATION_MANAGER, environment } from "./env.ts";

export type Chain7710 = Delegation[]; // leaf to root

export type PeriodicLimit = {
  periodAmount: bigint; // maximum per period (smallest USDC unit)
  periodDuration: number; // seconds (86400 = daily)
  expiresAt: number; // unix s; the permission is invalid after this time
  startDate?: number; // default: now
};

const nowSec = () => Math.floor(Date.now() / 1000);

function periodicCaveats(limit: PeriodicLimit) {
  return {
    scope: {
      type: ScopeType.Erc20PeriodTransfer as const,
      tokenAddress: USDC.address,
      periodAmount: limit.periodAmount,
      periodDuration: limit.periodDuration,
      startDate: limit.startDate ?? nowSec(),
    },
    // The periodic rule has no end date; we add the duration with a timestamp rule.
    caveats: [{ type: "timestamp" as const, afterThreshold: 0, beforeThreshold: limit.expiresAt }],
  };
}

// ROOT: the permission the user (a 7702 account) gives the orchestrator. In MetaMask this comes from the ERC-7715 window.
export async function grantFromUser(opts: {
  user: LocalAccount; // the test user's key (in reality MetaMask signs)
  publicClient: PublicClient<Transport, Chain>;
  to: Address; // orchestrator
  limit: PeriodicLimit;
}): Promise<Chain7710> {
  const delegation = createDelegation({ environment, from: opts.user.address, to: opts.to, ...periodicCaveats(opts.limit) });
  // The user's account is now a smart wallet; its signature is verified in the DelegationManager via EIP-1271.
  const smartAccount = await toMetaMaskSmartAccount({
    client: opts.publicClient,
    implementation: Implementation.Stateless7702,
    address: opts.user.address,
    signer: { account: opts.user },
  });
  const signature = await smartAccount.signDelegation({ delegation });
  return [{ ...delegation, signature }];
}

// SUB-DELEGATION: the delegate at the end of the chain (e.g. the orchestrator) hands part of its permission to another key.
export async function redelegate(opts: {
  chain: Chain7710; // the chain held by the delegating party
  delegatePrivateKey: Hex; // the delegating party's key (the delegate at the end of the chain)
  delegateAddress: Address;
  to: Address;
  limit: PeriodicLimit;
}): Promise<Chain7710> {
  const [parent] = opts.chain;
  if (parent.delegate.toLowerCase() !== opts.delegateAddress.toLowerCase())
    throw new Error("only the delegate at the end of the chain can sub-delegate");
  const delegation = createDelegation({
    environment,
    from: opts.delegateAddress,
    to: opts.to,
    parentDelegation: parent,
    ...periodicCaveats(opts.limit),
  });
  const signature = await signDelegation({
    privateKey: opts.delegatePrivateKey,
    delegation,
    delegationManager: DELEGATION_MANAGER,
    chainId: chain.id,
  });
  return [{ ...delegation, signature }, ...opts.chain];
}

export const rootDelegator = (c: Chain7710): Address => c[c.length - 1].delegator as Address;
