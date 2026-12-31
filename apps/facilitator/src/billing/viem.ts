// viem adapters for the fee layer: gas cost from the receipt and the mainnet price client.

import {
  BaseError, ContractFunctionRevertedError, createPublicClient, getAddress, parseAbi, parseEventLogs,
  TransactionReceiptNotFoundError, type Account, type Address, type Chain, type Hex, type PublicClient, type Transport, type WalletClient,
} from "viem";
import { base } from "viem/chains";
import { rpcTransport, rpcUrlsFrom } from "@allotrxyz/shared";
import { SPEND_CONTROLLER, availableToTopUp, readGrant, spendControllerAbi } from "@allotrxyz/spend-controller";
import type { GasReceipt } from "./fee.ts";
import type { FeeGrantChain } from "./credit.ts";
import type { CollectorChain } from "./collector.ts";

/**
 * Transaction receipt → real gas cost. On OP Stack (Base) receipts viem adds `l1Fee` (L1 data fee, wei);
 * it isn't in the generic `Chain` type, so the field is read by hand. Null if there's no receipt yet.
 */
export function gasReceiptReader(client: Pick<PublicClient, "getTransactionReceipt">) {
  return async (hash: Hex): Promise<GasReceipt | null> => {
    try {
      const r = await client.getTransactionReceipt({ hash });
      const l1Fee = (r as { l1Fee?: bigint | null }).l1Fee ?? 0n;
      return { status: r.status, gasUsed: r.gasUsed, effectiveGasPrice: r.effectiveGasPrice, l1Fee };
    } catch (e) {
      if (e instanceof TransactionReceiptNotFoundError) return null;
      throw e;
    }
  };
}

/**
 * Base MAINNET client for reading the Chainlink price (read-only; no key/money).
 * `BASE_MAINNET_RPC_URL` holds one or more comma-separated URLs, tried in order (they may contain a key: never printed);
 * the public RPC is always the last fallback.
 */
export function baseMainnetClient(urls = process.env.BASE_MAINNET_RPC_URL) {
  return createPublicClient({ chain: base, transport: rpcTransport(rpcUrlsFrom(urls, "https://mainnet.base.org")) });
}

// ── Fee grant and batch collection (SpendController) ─────────────────────

const tokenAbi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

/**
 * Adapter that READS fee grants (no key needed): the panel (MCP service) knows only the collector's address for
 * capacity and grant validation.
 */
export function spendFeeReader(o: { publicClient: PublicClient<Transport, Chain>; collector: Address; controller?: Address; usdc: Address }): FeeGrantChain {
  const controller = o.controller ?? SPEND_CONTROLLER;
  return {
    collector: getAddress(o.collector),
    usdc: o.usdc,
    async grant(id) {
      try {
        const g = await readGrant(o.publicClient, id, controller);
        return { owner: g.owner, agent: g.agent, token: g.token, revoked: g.revoked, expiry: g.expiry, spent: g.spent, periodLimit: g.periodLimit, totalLimit: g.totalLimit };
      } catch (e) {
        // The contract reverts for a non-existent grant (_existing): invalid grant. Other errors (RPC) propagate.
        if (e instanceof BaseError && e.walk((x) => x instanceof ContractFunctionRevertedError)) return null;
        throw e;
      }
    },
    available: (id) => availableToTopUp(o.publicClient, id, controller),
    balance: (owner) => o.publicClient.readContract({ address: o.usdc, abi: tokenAbi, functionName: "balanceOf", args: [owner] }),
    allowance: (owner) => o.publicClient.readContract({ address: o.usdc, abi: tokenAbi, functionName: "allowance", args: [owner, controller] }),
  };
}

/**
 * Adapter that reads + sends collections from the collector wallet (`CollectorChain`). `wallet` = the fee collector
 * (the grants' agent). Reads go through the facilitator's RPC.
 */
export function spendFeeChain(o: {
  publicClient: PublicClient<Transport, Chain>;
  wallet: WalletClient<Transport, Chain, Account>;
  controller?: Address;
  usdc: Address;
}): FeeGrantChain & CollectorChain {
  const controller = o.controller ?? SPEND_CONTROLLER;
  const collector = o.wallet.account.address;
  return {
    ...spendFeeReader({ publicClient: o.publicClient, collector, controller, usdc: o.usdc }),
    topUp: (grantId, amount) =>
      o.wallet.writeContract({
        chain: o.wallet.chain, account: o.wallet.account, address: controller,
        abi: spendControllerAbi, functionName: "topUp", args: [grantId, amount],
      }),
    async confirm(txHash, from, amount) {
      let r;
      try {
        // The receipt of a freshly sent transaction takes a few seconds: wait up to 20 s, otherwise next round.
        // Only this transaction's own: by default viem answers with the receipt of whatever else used the wallet's nonce.
        r = await o.publicClient.waitForTransactionReceipt({ hash: txHash, timeout: 20_000, checkReplacement: false });
      } catch (e) {
        if (e instanceof TransactionReceiptNotFoundError || (e instanceof BaseError && e.name === "WaitForTransactionReceiptTimeoutError")) return null;
        throw e;
      }
      if (r.status !== "success") return false;
      const logs = parseEventLogs({ abi: tokenAbi, eventName: "Transfer", logs: r.logs.filter((l) => getAddress(l.address) === getAddress(o.usdc)) });
      return logs.some((l) => getAddress(l.args.from) === getAddress(from) && getAddress(l.args.to) === getAddress(collector) && l.args.value === amount);
    },
  };
}
