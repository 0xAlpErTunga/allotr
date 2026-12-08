// Top-up: the agent pulling money into its spending wallet (its own address) from the user's wallet via delegation.
//
// The on-chain daily limits are enforced here: whatever the agent does, it can't pull more from the user's wallet than
// allowed. Payments to sellers are made from the spending wallet with standard EIP-3009 (cheap).
//
// WHO submits the top-up to the chain? Pluggable; none is required:
//   selfTopUpper  → the agent submits it itself (authorized as the delegate at the end of the chain). Needs a little ETH.
//   relayTopUpper → the agent signs a one-time leaf to the relay's address; the relay submits it and pays the gas.
//                   (The optional Allotr budget service or any relay offering the same interface.)

import { encodeDelegations } from "@metamask/smart-accounts-kit/utils";
import {
  encodeFunctionData, encodePacked, erc20Abi,
  type Account, type Address, type Chain, type Hex, type PublicClient, type Transport, type WalletClient,
} from "viem";
import { USDC, authorizationTypes, randomNonce, usdcDomain } from "@allotrxyz/shared";
import { DELEGATION_MANAGER, SINGLE_DEFAULT_MODE, delegationManagerAbi } from "./env.ts";
import { createPaymentLeaf, type Erc7710Payload } from "./leaf.ts";
import type { Chain7710 } from "./grants.ts";

const RELAY_TIMEOUT_MS = 60_000; // a relay call (send + confirm) that hangs longer is given up, not waited on forever

export type TopUpResult = { txHash: Hex; amount: bigint; via: string };
export type TopUpper = (amount: bigint) => Promise<TopUpResult>;

// The top-up's on-chain call: the user's smart wallet does USDC.transfer(agent, amount).
export function topUpExecution(agent: Address, amount: bigint, asset: Address = USDC.address): Hex {
  const transfer = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [agent, amount] });
  return encodePacked(["address", "uint256", "bytes"], [asset, 0n, transfer]);
}

// 1) Send it yourself: depends on no service.
export function selfTopUpper(opts: {
  chain: Chain7710; // a chain with this agent at its end
  wallet: WalletClient<Transport, Chain, Account>; // the agent's own wallet (a little ETH for gas)
  publicClient: PublicClient<Transport, Chain>;
  gasLimit?: bigint;
}): TopUpper {
  const agent = opts.wallet.account.address;
  if (opts.chain[0].delegate.toLowerCase() !== agent.toLowerCase()) throw new Error("this agent isn't at the end of the chain");
  return async (amount) => {
    const args = [[encodeDelegations(opts.chain)], [SINGLE_DEFAULT_MODE], [topUpExecution(agent, amount)]] as const;
    const { request } = await opts.publicClient.simulateContract({
      account: opts.wallet.account, address: DELEGATION_MANAGER, abi: delegationManagerAbi, functionName: "redeemDelegations", args,
    });
    const txHash = await opts.wallet.writeContract({ ...request, gas: opts.gasLimit ?? 900_000n });
    const receipt = await opts.publicClient.waitForTransactionReceipt({ hash: txHash });
    if (receipt.status !== "success") throw new Error(`top-up transaction failed: ${txHash}`);
    return { txHash, amount, via: "self" };
  };
}

// 2) Relay: the agent needs no ETH. Relay HTTP API: GET /info → { relayer }, POST /topup → { txHash }.
export function relayTopUpper(opts: {
  url: string;
  chain: Chain7710;
  agentPrivateKey: Hex;
  agentAddress: Address;
  validForSeconds?: number;
  fetch?: typeof fetch;
}): TopUpper {
  const http = opts.fetch ?? fetch;
  const base = opts.url.replace(/\/$/, "");
  let relayer: Address | undefined;
  return async (amount) => {
    relayer ??= ((await (await http(`${base}/info`, { signal: AbortSignal.timeout(RELAY_TIMEOUT_MS) })).json()) as { relayer: Address }).relayer;
    // Leaf: ONLY "this much from the user to me", single use, short-lived. The relay can't do anything else.
    const payload: Erc7710Payload = await createPaymentLeaf({
      chain: opts.chain, agentPrivateKey: opts.agentPrivateKey, agentAddress: opts.agentAddress,
      facilitator: relayer, asset: USDC.address, payTo: opts.agentAddress, amount, validForSeconds: opts.validForSeconds ?? 120,
    });
    const res = await http(`${base}/topup`, {
      signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...payload, amount: amount.toString() }),
    });
    const body = (await res.json()) as { txHash?: Hex; error?: string };
    if (!res.ok || !body.txHash) throw new Error(`the relay rejected the top-up: ${body.error ?? `HTTP ${res.status}`}`);
    return { txHash: body.txHash, amount, via: `relay ${base}` };
  };
}

// Refund: sends the money left in the agent's spending wallet back to the user (the root of the chain).
// The agent holds no ETH: it signs an EIP-3009 authorization and the relay submits it. The relay can't redirect the money
// (the signature says "to = user", and the budget service only accepts refunds to the user at the root of the chain).
export type Refunder = (amount: bigint) => Promise<{ txHash: Hex; to: Address }>;

export function relayRefunder(opts: {
  url: string;
  chain: Chain7710; // the agent's permission chain (leaf to root); root = the user receiving the money back
  agent: Pick<Account, "address"> & { signTypedData: NonNullable<Account["signTypedData"]> };
  validForSeconds?: number;
  fetch?: typeof fetch;
  now?: () => number;
}): Refunder {
  const http = opts.fetch ?? fetch;
  const base = opts.url.replace(/\/$/, "");
  const owner = opts.chain[opts.chain.length - 1].delegator as Address;
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  return async (amount) => {
    const a = {
      from: opts.agent.address, to: owner, value: amount,
      validAfter: 0n, validBefore: BigInt(now() + (opts.validForSeconds ?? 600)), nonce: randomNonce(),
    };
    const signature = await opts.agent.signTypedData({ domain: usdcDomain, types: authorizationTypes, primaryType: "TransferWithAuthorization", message: a });
    const res = await http(`${base}/refund`, {
      signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        authorization: { ...a, value: a.value.toString(), validAfter: "0", validBefore: a.validBefore.toString() },
        signature,
        agentChain: encodeDelegations(opts.chain),
      }),
    });
    const body = (await res.json()) as { txHash?: Hex; error?: string };
    if (!res.ok || !body.txHash) throw new Error(`the relay rejected the refund: ${body.error ?? `HTTP ${res.status}`}`);
    return { txHash: body.txHash, to: owner };
  };
}
