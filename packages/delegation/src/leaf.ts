// Ödeme yaprağı: agent her ödemede facilitator'a TEK SEFERLİK bir delegasyon verir.
//
//   delegate      = facilitator'ın relayer adresi (başkası bozduramaz)
//   ExactExecution = SADECE "USDC.transfer(payTo, amount)" çağrısı; tutar ve alıcı birebir sabit
//   LimitedCalls(1) = yaprak yalnızca bir kez kullanılabilir (replay yok)
//   Timestamp      = kısa süre sonra geçersiz
//
// MetaMask'ın hazır x402 yardımcısı tutarı ve tek kullanımı sabitlemiyor; bu iki kuralı biz ekliyoruz.
// x402 erc7710 yükü: { delegationManager, permissionContext: encode([yaprak, ...zincir]), delegator: kök }.

import { createDelegation, createExecution, signDelegation } from "@metamask/smart-accounts-kit";
import { encodeDelegations } from "@metamask/smart-accounts-kit/utils";
import { encodeFunctionData, erc20Abi, type Address, type Hex } from "viem";
import { chain } from "@allotr/shared";
import { DELEGATION_MANAGER, environment } from "./env.ts";
import { rootDelegator, type Chain7710 } from "./grants.ts";

export type Erc7710Payload = { delegationManager: Address; permissionContext: Hex; delegator: Address };

export async function createPaymentLeaf(opts: {
  chain: Chain7710; // agent'ın elindeki zincir (ucunda agent var)
  agentPrivateKey: Hex;
  agentAddress: Address;
  facilitator: Address;
  asset: Address;
  payTo: Address;
  amount: bigint;
  validForSeconds: number;
}): Promise<Erc7710Payload> {
  const [parent] = opts.chain;
  if (parent.delegate.toLowerCase() !== opts.agentAddress.toLowerCase()) throw new Error("zincirin ucunda bu agent yok");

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
