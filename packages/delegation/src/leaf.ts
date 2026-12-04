// Payment leaf: on every payment the agent gives the facilitator a ONE-TIME delegation.
//
//   delegate      = the facilitator's relayer address (no one else can cash it)
//   ExactExecution = ONLY the "USDC.transfer(payTo, amount)" call; amount and recipient pinned exactly
//   LimitedCalls(1) = the leaf can be used only once (no replay)
//   Timestamp      = invalid shortly afterwards
//
// MetaMask's ready-made x402 helper doesn't pin the amount or single use; we add those two rules.
// x402 erc7710 payload: { delegationManager, permissionContext: encode([leaf, ...chain]), delegator: root }.

import { createDelegation, createExecution, signDelegation } from "@metamask/smart-accounts-kit";
import { encodeDelegations } from "@metamask/smart-accounts-kit/utils";
import { encodeFunctionData, erc20Abi, type Address, type Hex } from "viem";
import { chain } from "@allotrxyz/shared";
import { DELEGATION_MANAGER, environment } from "./env.ts";
import { rootDelegator, type Chain7710 } from "./grants.ts";

export type Erc7710Payload = { delegationManager: Address; permissionContext: Hex; delegator: Address };

export async function createPaymentLeaf(opts: {
  chain: Chain7710; // the chain the agent holds (the agent is at its end)
  agentPrivateKey: Hex;
  agentAddress: Address;
  facilitator: Address;
  asset: Address;
  payTo: Address;
  amount: bigint;
  validForSeconds: number;
}): Promise<Erc7710Payload> {
  const [parent] = opts.chain;
  if (parent.delegate.toLowerCase() !== opts.agentAddress.toLowerCase()) throw new Error("this agent isn't at the end of the chain");

  const execution = createExecution({
    target: opts.asset,
    value: 0n,
    callData: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [opts.payTo, opts.amount] }),
  });
  const leaf = createDelegation({
    environment,
    from: opts.agentAddress,
    to: opts.facilitator,
    parentDelegation: parent,
    caveats: [
      { type: "exactExecution", execution },
      { type: "limitedCalls", limit: 1 },
      { type: "timestamp", afterThreshold: 0, beforeThreshold: Math.floor(Date.now() / 1000) + opts.validForSeconds },
    ],
  });
  const signature = await signDelegation({
    privateKey: opts.agentPrivateKey,
    delegation: leaf,
    delegationManager: DELEGATION_MANAGER,
    chainId: chain.id,
  });
  return {
    delegationManager: DELEGATION_MANAGER,
    permissionContext: encodeDelegations([{ ...leaf, signature }, ...opts.chain]),
    delegator: rootDelegator(opts.chain),
  };
}
