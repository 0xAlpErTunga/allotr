// Top-ups with Coinbase / Base Account "Spend Permissions".
//
// The Coinbase counterpart of MetaMask's ERC-7710 delegation: in a Coinbase window the user signs the permission
// "this address (spender) may draw at most X USDC per day". The limit is enforced on-chain in the
// SpendPermissionManager contract. The money always goes to the spender (= a top-up in the hybrid model).
//
// Constraint: ONLY the spender's own account can call `spend()`. Two senders:
//   coinbaseTopUpper      → the agent sends the transaction itself (holds ETH for gas)
//   coinbaseRelayTopUpper → the agent holds NO ETH: the agent's address is upgraded via 7702 to MetaMask's smart
//                           wallet code; the agent signs the relay a single-use delegation for ONLY that one
//                           `spend()` call. When the relay redeems the delegation, the call is made from the agent's
//                           OWN account (Coinbase's "spender only" rule is satisfied) and the money goes to the agent.
//                           The relay can't touch the money: the delegation is pinned to the exact call and amount.
//
// Same interface as the MetaMask side (TopUpper): the spending wallet plugin doesn't know the permission source.

import { prepareSpendCallData } from "@base-org/account/spend-permission/node";
import { createDelegation, Implementation, ScopeType, toMetaMaskSmartAccount } from "@metamask/smart-accounts-kit";
import { encodeDelegations } from "@metamask/smart-accounts-kit/utils";
import {
  getAddress, toFunctionSelector, type Account, type Address, type Chain, type Hex, type LocalAccount, type PublicClient,
  type Transport, type WalletClient,
} from "viem";
import { environment, STATELESS_7702_IMPL, delegatedImplementation } from "./env.ts";
import { spendPermissionManagerAbi, SPEND_PERMISSION_MANAGER } from "./coinbase-abi.ts";
import type { TopUpper } from "./topup.ts";

const RELAY_TIMEOUT_MS = 60_000; // a relay call (send + confirm) that hangs longer is given up, not waited on forever

export { SPEND_PERMISSION_MANAGER, spendPermissionManagerAbi } from "./coinbase-abi.ts";

// The permission object returned by the Coinbase SDK (output of requestSpendPermission); stored as JSON.
export type CoinbaseSpendPermission = Parameters<typeof prepareSpendCallData>[0];

function assertSpender(permission: CoinbaseSpendPermission, agent: Address) {
  const spender = getAddress(permission.permission.spender);
  if (spender !== getAddress(agent)) throw new Error(`this permission was given to ${spender}; agent is ${agent}`);
}

// 1) The agent sends it itself (needs ETH). No dependency on a service.
export function coinbaseTopUpper(opts: {
  permission: CoinbaseSpendPermission;
  wallet: WalletClient<Transport, Chain, Account>;
  publicClient: PublicClient<Transport, Chain>;
  rpcUrl?: string;
}): TopUpper {
  assertSpender(opts.permission, opts.wallet.account.address);
  return async (amount) => {
    // If the permission isn't registered on-chain yet, the SDK prepares approveWithSignature first, then the spend call.
    const calls = await prepareSpendCallData(opts.permission, amount, undefined, opts.rpcUrl ? { rpcUrl: opts.rpcUrl } : undefined);
    let txHash: Hex = "0x";
    for (const call of calls) {
      txHash = await opts.wallet.sendTransaction({ chain: opts.wallet.chain, account: opts.wallet.account, to: call.to, data: call.data, value: call.value });
      const receipt = await opts.publicClient.waitForTransactionReceipt({ hash: txHash });
      if (receipt.status !== "success") throw new Error(`Coinbase spend permission call failed: ${txHash}`);
    }
    return { txHash, amount, via: "coinbase (agent itself)" };
  };
}

const ALLOWED_SELECTORS = spendPermissionManagerAbi.map((f) => toFunctionSelector(f));

// 2) The relay sends it, the agent holds no ETH. Relay API: GET /info → { relayer }, POST /upgrade, POST /coinbase/redeem.
export function coinbaseRelayTopUpper(opts: {
  url: string;
  permission: CoinbaseSpendPermission;
  agent: LocalAccount; // the agent's key (signs locally; sends nothing to the chain)
  publicClient: PublicClient<Transport, Chain>;
  rpcUrl?: string;
  validForSeconds?: number;
  fetch?: typeof fetch;
}): TopUpper {
  assertSpender(opts.permission, opts.agent.address);
  const http = opts.fetch ?? fetch;
  const base = opts.url.replace(/\/$/, "");
  let relayer: Address | undefined;

  async function post(path: string, body: unknown) {
    const res = await http(`${base}${path}`, { signal: AbortSignal.timeout(RELAY_TIMEOUT_MS), method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const json = (await res.json()) as { txHash?: Hex; error?: string };
    if (!res.ok) throw new Error(`relay ${path} rejected: ${json.error ?? `HTTP ${res.status}`}`);
    return json;
  }

  // If the agent's address isn't a smart wallet yet: the agent signs the authorization, the relay sends the transaction (no ETH needed for the agent).
  async function ensureUpgraded() {
    const impl = delegatedImplementation(await opts.publicClient.getCode({ address: opts.agent.address }));
    if (impl?.toLowerCase() === STATELESS_7702_IMPL.toLowerCase()) return;
    const nonce = await opts.publicClient.getTransactionCount({ address: opts.agent.address });
    const auth = await opts.agent.signAuthorization!({ chainId: opts.publicClient.chain.id, address: STATELESS_7702_IMPL, nonce });
    await post("/upgrade", {
      authorization: { address: auth.address, chainId: auth.chainId, nonce: auth.nonce, r: auth.r, s: auth.s, yParity: auth.yParity, v: auth.v?.toString() },
    });
  }

  return async (amount) => {
    relayer ??= ((await (await http(`${base}/info`, { signal: AbortSignal.timeout(RELAY_TIMEOUT_MS) })).json()) as { relayer: Address }).relayer;
    await ensureUpgraded();

    const smartAccount = await toMetaMaskSmartAccount({
      client: opts.publicClient,
      implementation: Implementation.Stateless7702,
      address: opts.agent.address,
      signer: { account: opts.agent },
    });

    const calls = await prepareSpendCallData(opts.permission, amount, undefined, opts.rpcUrl ? { rpcUrl: opts.rpcUrl } : undefined);
    let txHash: Hex = "0x";
    for (const call of calls) {
      // A separate, single-use delegation pinned to the EXACT call for every call: agent → relay.
      const delegation = createDelegation({
        environment,
        from: opts.agent.address,
        to: relayer,
        scope: {
          type: ScopeType.FunctionCall as const,
          targets: [SPEND_PERMISSION_MANAGER],
          selectors: ALLOWED_SELECTORS,
          exactCalldata: { calldata: call.data },
          valueLte: { maxValue: 0n },
        },
        caveats: [
          { type: "limitedCalls", limit: 1 },
          { type: "timestamp", afterThreshold: 0, beforeThreshold: Math.floor(Date.now() / 1000) + (opts.validForSeconds ?? 120) },
        ],
      });
      const signature = await smartAccount.signDelegation({ delegation });
      const r = await post("/coinbase/redeem", { permissionContext: encodeDelegations([{ ...delegation, signature }]), to: call.to, data: call.data });
      txHash = r.txHash!;
    }
    return { txHash, amount, via: `coinbase (relay ${base})` };
  };
}
