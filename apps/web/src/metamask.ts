// The MetaMask-specific part: the ERC-7715 permission request and on-chain revocation.
//
// Why MetaMask's library? According to research (docs/research/wallet-support.md) viem's experimental
// ERC-7715 function still sends the old method name; MetaMask's current method is
// `wallet_requestExecutionPermissions`. wagmi/Reown/OnchainKit have no ERC-7715 support.

import { createWalletClient, custom, encodeFunctionData, getAddress, parseUnits, type Address, type EIP1193Provider, type Hex } from "viem";
import { baseSepolia } from "viem/chains";
import { erc7715ProviderActions } from "@metamask/smart-accounts-kit/actions";
import type { Delegation } from "@metamask/smart-accounts-kit";
import { USDC } from "@allotrxyz/shared";

// Known MetaMask bug (13.55 – 13.58): returns 4100 after pressing "Grant" in the permission window.
// The cause is inside MetaMask (the preinstalled permissions snap lacks account permission for this network);
// the site's code can't fix it. See github.com/MetaMask/metamask-extension/issues/47707
export function isKnownMetaMask4100(e: unknown): boolean {
  const err = e as { code?: number; cause?: { code?: number } };
  return err.code === 4100 || err.cause?.code === 4100;
}

export type GrantRequest = { agent: Address; dailyUsdc: string; days: number; justification: string };

export async function requestPeriodicPermission(provider: EIP1193Provider, account: Address, req: GrantRequest) {
  const client = createWalletClient({ account, chain: baseSepolia, transport: custom(provider) }).extend(erc7715ProviderActions());
  const now = Math.floor(Date.now() / 1000);
  const [granted] = await client.requestExecutionPermissions([
    {
      chainId: baseSepolia.id,
      from: getAddress(account), // the granting account; stating it explicitly is a good habit

      to: req.agent, // the grantee: the agent or orchestrator key
      expiry: now + req.days * 86400,
      permission: {
        type: "erc20-token-periodic",
        isAdjustmentAllowed: false, // MetaMask must not change the values; exactly what we asked for
        data: {
          tokenAddress: USDC.address,
          periodAmount: parseUnits(req.dailyUsdc, USDC.decimals),
          periodDuration: 86400, // daily
          justification: req.justification,
        },
      },
    },
  ]);
  return granted; // { context, delegationManager, ... }
}

// Revocation: the user's account calls DelegationManager.disableDelegation(root delegation).
// Only the delegating account can revoke (onlyDeleGator); it's permanent on-chain.
const disableAbi = [
  {
    type: "function",
    name: "disableDelegation",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "_delegation",
        type: "tuple",
        components: [
          { name: "delegate", type: "address" },
          { name: "delegator", type: "address" },
          { name: "authority", type: "bytes32" },
          {
            name: "caveats",
            type: "tuple[]",
            components: [
              { name: "enforcer", type: "address" },
              { name: "terms", type: "bytes" },
              { name: "args", type: "bytes" },
            ],
          },
          { name: "salt", type: "uint256" },
          { name: "signature", type: "bytes" },
        ],
      },
    ],
    outputs: [],
  },
] as const;

export function encodeDisable(d: Delegation): Hex {
  return encodeFunctionData({
    abi: disableAbi,
    functionName: "disableDelegation",
    args: [
      {
        delegate: d.delegate as Address,
        delegator: d.delegator as Address,
        authority: d.authority as Hex,
        caveats: d.caveats.map((c) => ({ enforcer: c.enforcer as Address, terms: c.terms as Hex, args: c.args as Hex })),
        salt: BigInt(d.salt),
        signature: d.signature as Hex,
      },
    ],
  });
}
